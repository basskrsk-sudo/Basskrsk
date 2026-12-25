'use strict';

// Shared by both stock-movement API registrations. These writes MUST remain
// atomic because stock is reserved while customers create payment orders.
// No external calls, notifications or async work is allowed inside a SQLite
// transaction. Replaces read/REPLACE/read/REPLACE per item with two writes.
class StockTransactionError extends Error {
  constructor(message, status, code, details={}) {
    super(message);
    this.name='StockTransactionError';
    this.status=status;
    this.code=code;
    this.details=details;
  }
}

function transaction(database,operation) {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result=operation();
    database.exec('COMMIT');
    return result;
  } catch(error) {
    try {database.exec('ROLLBACK');} catch (_) {}
    throw error;
  }
}

function applyStockMovement(database,movementId,reviewedBy) {
      // The state check is INSIDE the transaction so two attempts cannot
      // approve the same movement or add inventory twice.
      const movement=database.prepare(
        'SELECT id,status,point_id,city_id FROM stock_movements WHERE id=?'
      ).get(movementId);
      if(!movement)
        throw new StockTransactionError('Отчёт не найден',404,'NOT_FOUND');
      if(movement.status!=='pending')
        throw new StockTransactionError('Отчёт уже обработан',400,'ALREADY_PROCESSED');

      // Manager reports can contain the same variant several times. Group
      // before checking availability: an individual item check is not enough
      // to prevent a duplicated SKU from over-withdrawing warehouse stock.
      const items=database.prepare(
        'SELECT variant_id,SUM(qty) AS qty FROM stock_movement_items '+
        'WHERE movement_id=? GROUP BY variant_id'
      ).all(movement.id);
      if(!items.length)
        throw new StockTransactionError('В отчёте нет товаров',400,'EMPTY_MOVEMENT');

      const decrement=database.prepare(
        'UPDATE warehouse_stock SET qty=qty-? '+
        'WHERE city_id=? AND variant_id=? AND qty>=?'
      );
      const increment=database.prepare(
        'INSERT INTO stock(variant_id,point_id,qty) VALUES(?,?,?) '+
        'ON CONFLICT(variant_id,point_id) DO UPDATE SET qty=stock.qty+excluded.qty'
      );
      let moved=0;
      for(const item of items) {
        const quantity=Number(item.qty);
        if(!Number.isSafeInteger(quantity) || quantity<=0)
          throw new StockTransactionError(
            'Некорректное количество товара в отчёте',400,'INVALID_QUANTITY',
            {variantId:item.variant_id,quantity}
          );
        const updated=decrement.run(quantity,movement.city_id,item.variant_id,quantity);
        if(updated.changes!==1) {
          const available=database.prepare(
            'SELECT qty FROM warehouse_stock WHERE city_id=? AND variant_id=?'
          ).get(movement.city_id,item.variant_id)?.qty||0;
          throw new StockTransactionError(
            'Недостаточно товара на складе',400,'STOCK_UNAVAILABLE',
            {variantId:item.variant_id,required:quantity,available}
          );
        }
        increment.run(item.variant_id,movement.point_id,quantity);
        moved+=quantity;
      }
      const approved=database.prepare(
        "UPDATE stock_movements SET status='approved',reviewed_at=datetime('now'),reviewed_by=? "+
        "WHERE id=? AND status='pending'"
      ).run(reviewedBy||null,movement.id);
      if(approved.changes!==1)
        throw new Error('Approval status changed during inventory transaction');
      return {ok:true,lines:items.length,quantity:moved};
}

function stockTransaction(database,operation) {
  try {
    return transaction(database,operation);
  } catch(error) {
    if(error instanceof StockTransactionError)
      return {ok:false,status:error.status,code:error.code,message:error.message,...error.details};
    throw error;
  }
}

// Historical pending movements can still be resolved by an administrator.
function approveStockMovement(database,movementId,reviewedBy) {
  return stockTransaction(database,()=>applyStockMovement(database,movementId,reviewedBy));
}

// New manager movements are created, applied and audited in ONE transaction.
// If even the audit write fails, no movement or inventory changes survive.
function createStockMovement(database,{managerId,pointId,items,comment}) {
  if(typeof pointId!=='string'||!pointId.trim()||!Array.isArray(items)||!items.length)
    return {ok:false,status:400,code:'INVALID_MOVEMENT',message:'Укажите точку и хотя бы один товар'};
  if(comment!=null&&typeof comment!=='string')
    return {ok:false,status:400,code:'INVALID_COMMENT',message:'Некорректный комментарий'};
  const grouped=new Map();
  for(const item of items) {
    if(!item||!Number.isSafeInteger(item.variant_id)||item.variant_id<=0||
       !Number.isSafeInteger(item.qty)||item.qty<=0)
      return {ok:false,status:400,code:'INVALID_QUANTITY',message:'У каждой позиции должны быть корректный товар и целое количество больше нуля'};
    const quantity=(grouped.get(item.variant_id)||0)+item.qty;
    if(!Number.isSafeInteger(quantity))
      return {ok:false,status:400,code:'INVALID_QUANTITY',message:'Некорректное количество товара'};
    grouped.set(item.variant_id,quantity);
  }
  const note=(comment||'').trim()||null;
  return stockTransaction(database,()=>{
    const manager=database.prepare('SELECT id,full_name,login FROM managers WHERE id=? AND active=1').get(managerId);
    if(!manager)
      throw new StockTransactionError('Менеджер не найден или неактивен',403,'MANAGER_UNAVAILABLE');
    const point=database.prepare('SELECT id,name,city_id FROM points WHERE id=? AND manager_id=?').get(pointId,managerId);
    if(!point)
      throw new StockTransactionError('Точка не найдена или не закреплена за вами',400,'POINT_UNAVAILABLE');
    if(!point.city_id)
      throw new StockTransactionError('У точки не указан город',400,'CITY_UNAVAILABLE');
    const movementId=database.prepare(
      'INSERT INTO stock_movements(manager_id,point_id,city_id,comment) VALUES(?,?,?,?)'
    ).run(managerId,point.id,point.city_id,note).lastInsertRowid;
    const insertItem=database.prepare('INSERT INTO stock_movement_items(movement_id,variant_id,qty) VALUES(?,?,?)');
    const findVariant=database.prepare('SELECT p.name,v.weight FROM product_variants v JOIN products p ON p.id=v.product_id WHERE v.id=?');
    const descriptions=[];
    for(const [variantId,quantity] of grouped) {
      const variant=findVariant.get(variantId);
      if(!variant)
        throw new StockTransactionError('Товар не найден',400,'VARIANT_UNAVAILABLE',{variantId});
      insertItem.run(movementId,variantId,quantity);
      descriptions.push(variant.name+' ('+variant.weight+') — '+quantity+' шт. [#'+variantId+']');
    }
    const result=applyStockMovement(database,movementId,manager.login);
    // Unlike best-effort audit logging elsewhere, this write is mandatory.
    database.prepare(
      'INSERT INTO manager_action_log(manager_id,manager_name,manager_login,action,target_type,target_id,target_name,details) VALUES(?,?,?,?,?,?,?,?)'
    ).run(manager.id,manager.full_name,manager.login,'Перемещение товара на точку',
      'stock_movement',String(movementId),point.name,
      result.lines+' поз. · '+result.quantity+' шт. · склад '+point.city_id+' · '+descriptions.join('; ')+(note?' · '+note:''));
    return {...result,movement_id:Number(movementId),status:'approved'};
  });
}

// A supplier receipt must never survive without its corresponding warehouse
// increase. The UPSERT returns the authoritative new quantity in the SAME
// transaction, avoiding a preliminary stock SELECT and destructive REPLACE.
function receiveWarehouseStock(database,{variantId,quantity,supplierNote,keeperId,cityId}) {
  if(!Number.isSafeInteger(quantity)||quantity<=0)
    throw new RangeError('Expected positive integer quantity');
  return transaction(database,()=>{
    database.prepare(
      'INSERT INTO warehouse_receipts(variant_id,qty,supplier_note,keeper_id,city_id) '+
      'VALUES(?,?,?,?,?)'
    ).run(variantId,quantity,supplierNote||null,keeperId||null,cityId);
    const row=database.prepare(
      'INSERT INTO warehouse_stock(city_id,variant_id,qty) VALUES(?,?,?) '+
      'ON CONFLICT(city_id,variant_id) DO UPDATE SET qty=warehouse_stock.qty+excluded.qty '+
      'RETURNING qty'
    ).get(cityId,variantId,quantity);
    return {new_qty:row.qty};
  });
}

// A direct receipt is NEW physically delivered stock not previously booked
// at a warehouse or point. The legacy warehouse transfer keeps its own
// endpoint and semantics, including pending approvals.
const MAX_RECEIPT_QTY=100000;
const MAX_POINT_QTY=1000000000;
function createPointReceipt(database,{managerId,pointId,items,comment,receiptKey,confirmed}={}) {
  if(typeof pointId!=='string'||!pointId.trim()||pointId.length>200||
     typeof receiptKey!=='string'||!/^[a-f0-9]{32}$/.test(receiptKey)||
     confirmed!==true||!Array.isArray(items)||items.length<1||items.length>200)
    return {ok:false,status:400,code:'INVALID_RECEIPT',message:'Выберите точку, товары и подтвердите фактическое новое поступление.'};
  if(comment!=null&&(typeof comment!=='string'||comment.length>500))
    return {ok:false,status:400,code:'INVALID_COMMENT',message:'Комментарий не должен превышать 500 символов.'};
  const grouped=new Map();
  for(const item of items){
    if(!item||!Number.isSafeInteger(item.variant_id)||item.variant_id<=0||
       !Number.isSafeInteger(item.qty)||item.qty<1||item.qty>MAX_RECEIPT_QTY)
      return {ok:false,status:400,code:'INVALID_QUANTITY',message:'Количество каждой позиции должно быть целым числом от 1 до 100 000.'};
    const qty=(grouped.get(item.variant_id)||0)+item.qty;
    if(qty>MAX_RECEIPT_QTY)return {ok:false,status:400,code:'INVALID_QUANTITY',message:'Суммарное количество позиции превышает 100 000.'};
    grouped.set(item.variant_id,qty);
  }
  const lines=[...grouped].sort((a,b)=>a[0]-b[0]),note=(comment||'').trim()||null;
  const digest=require('node:crypto').createHash('sha256').update(JSON.stringify([pointId,lines,note])).digest('hex');
  return stockTransaction(database,()=>{
    const manager=database.prepare('SELECT id,full_name,login FROM managers WHERE id=? AND active=1 AND archived_at IS NULL').get(managerId);
    if(!manager)throw new StockTransactionError('Менеджер отключён',403,'MANAGER_UNAVAILABLE');
    const old=database.prepare('SELECT id,status,source_type,receipt_hash FROM stock_movements WHERE manager_id=? AND receipt_key=?').get(managerId,receiptKey);
    if(old){
      if(old.source_type!=='direct_receipt'||old.status!=='approved'||old.receipt_hash!==digest)
        throw new StockTransactionError('Ключ поступления уже использован для другого отчёта. Проверьте историю.',409,'RECEIPT_CONFLICT');
      return {ok:true,movement_id:Number(old.id),status:'approved',source_type:'direct_receipt',replayed:true};
    }
    const point=database.prepare('SELECT id,name,city_id FROM points WHERE id=? AND manager_id=? AND active=1 AND COALESCE(is_hub,0)=0').get(pointId,managerId);
    if(!point||!point.city_id)throw new StockTransactionError('Выберите действующую точку, закреплённую за вами.',403,'POINT_UNAVAILABLE');
    const find=database.prepare('SELECT p.name,v.weight FROM product_variants v JOIN products p ON p.id=v.product_id WHERE v.id=? AND p.active=1 AND p.archived_at IS NULL AND v.active=1');
    const descriptions=[];
    for(const [id,qty] of lines){
      const v=find.get(id);
      if(!v)throw new StockTransactionError('Товар или фасовка больше не доступны в каталоге.',400,'VARIANT_UNAVAILABLE',{variantId:id});
      descriptions.push(v.name+' ('+v.weight+') — '+qty+' шт. [#'+id+']');
    }
    const movement=database.prepare("INSERT INTO stock_movements(manager_id,point_id,city_id,comment,status,source_type,receipt_key,receipt_hash,reviewed_at,reviewed_by) VALUES(?,?,?,?,'approved','direct_receipt',?,?,datetime('now'),?)")
      .run(manager.id,point.id,point.city_id,note,receiptKey,digest,manager.login);
    const insert=database.prepare('INSERT INTO stock_movement_items(movement_id,variant_id,qty) VALUES(?,?,?)');
    const increment=database.prepare('INSERT INTO stock(variant_id,point_id,qty) VALUES(?,?,?) ON CONFLICT(variant_id,point_id) DO UPDATE SET qty=stock.qty+excluded.qty WHERE stock.qty<=?');
    let quantity=0;
    for(const [id,qty] of lines){
      if(increment.run(id,point.id,qty,MAX_POINT_QTY-qty).changes!==1)
        throw new StockTransactionError('Слишком большой итоговый остаток.',409,'STOCK_LIMIT',{variantId:id});
      insert.run(movement.lastInsertRowid,id,qty);quantity+=qty;
    }
    database.prepare('INSERT INTO manager_action_log(manager_id,manager_name,manager_login,action,target_type,target_id,target_name,details) VALUES(?,?,?,?,?,?,?,?)')
      .run(manager.id,manager.full_name,manager.login,'Прямой приход товара на точку','stock_movement',String(movement.lastInsertRowid),point.name,
        lines.length+' поз. · '+quantity+' шт. · без склада · '+descriptions.join('; ')+(note?' · '+note:''));
    return {ok:true,movement_id:Number(movement.lastInsertRowid),status:'approved',source_type:'direct_receipt',replayed:false,lines:lines.length,quantity};
  });
}

module.exports={approveStockMovement,createStockMovement,receiveWarehouseStock,createPointReceipt};
