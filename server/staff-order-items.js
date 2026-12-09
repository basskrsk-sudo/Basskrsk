'use strict';
// Accept only IDs selected by the authenticated caller's existing order query.
// Keep parameter lists bounded, preserve item ordering and response fields.
const ITEM_BATCH_SIZE=500;
function readStaffOrderItems(db,orders,{catalogOnly=false}={}){
  const ids=[...new Set(orders.map(order=>Number(order.id)))];
  if(ids.some(id=>!Number.isSafeInteger(id)||id<=0))throw Error('Invalid order IDs');
  const result=new Map(ids.map(id=>[id,[]]));
  const fields=catalogOnly?'name,weight,qty,price':'variant_id,name,weight,price,qty,is_custom';
  for(let offset=0;offset<ids.length;offset+=ITEM_BATCH_SIZE){
    const batch=ids.slice(offset,offset+ITEM_BATCH_SIZE);
    const rows=db.prepare('SELECT order_id,'+fields+' FROM order_items WHERE order_id IN ('+
      batch.map(()=>'?').join(',')+')'+(catalogOnly?' AND is_custom=0':'')+' ORDER BY order_id,id').all(...batch);
    for(const {order_id,...item} of rows)result.get(Number(order_id)).push(item);
  }
  return result;
}
module.exports={readStaffOrderItems,ITEM_BATCH_SIZE};
