'use strict';
// Name only: preserve the stable point ID, address, QR links, orders,
// stock, historical manager/referral ledgers and payout snapshots.
const fail=(message,statusCode=409)=>Object.assign(Error(message),{statusCode,publicMessage:true});
function execute(db,body,adminId){
 const admin=db.prepare("SELECT id,login FROM admins WHERE id=? AND active=1 AND role='super'").get(adminId);
 if(!admin)throw fail('Требуется суперадминистратор',403);
 if(body.action==='point_names')return {points:db.prepare('SELECT id,name,addr,active FROM points WHERE COALESCE(is_hub,0)=0 ORDER BY name,id').all()};
 if(body.action!=='rename_point'||body.confirmed!==true||typeof body.point!=='string'||!body.point||body.point.length>160||typeof body.expected_name!=='string'||typeof body.name!=='string'||/[<>\x00-\x1f\x7f]/.test(body.name))throw fail('Укажите новое название и подтвердите изменение.',400);
 const name=body.name.trim().replace(/\s+/g,' ');
 if(!name||name.length>120)throw fail('Название должно содержать 1–120 символов.',400);
 db.exec("CREATE TABLE IF NOT EXISTS point_name_changes(id INTEGER PRIMARY KEY AUTOINCREMENT,point_id TEXT NOT NULL,old_name TEXT NOT NULL,new_name TEXT NOT NULL,admin_id INTEGER NOT NULL,admin_login TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);");
 db.exec('BEGIN IMMEDIATE');
 try{
  const p=db.prepare('SELECT id,name FROM points WHERE id=? AND COALESCE(is_hub,0)=0').get(body.point);
  if(!p)throw fail('Точка не найдена.',404);
  if(p.name===name){db.exec('COMMIT');return {ok:true,changed:false,id:p.id,name};}
  if(p.name!==body.expected_name)throw fail('Название уже изменилось. Обновите список точек.');
  db.prepare('UPDATE points SET name=? WHERE id=?').run(name,p.id);
  // Current denormalized profile name; never change historical orders or
  // manager_points, which is an accrual/referral registry, not live catalog.
  db.prepare('UPDATE partners SET point_name=? WHERE point_id=?').run(name,p.id);
  db.prepare('INSERT INTO point_name_changes(point_id,old_name,new_name,admin_id,admin_login) VALUES(?,?,?,?,?)').run(p.id,p.name,name,admin.id,admin.login);
  db.exec('COMMIT');return {ok:true,changed:true,id:p.id,name};
 }catch(e){db.exec('ROLLBACK');throw e;}
}
module.exports={execute};
