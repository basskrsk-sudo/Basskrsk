'use strict';
// Read only; an unopened MAX workspace does not create tables or write data.
function readManagerHours(db,id=null){
 const zero={pending:0,paid:0,pending_minutes:0,paid_minutes:0};
 if(!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='manager_hour_entries'").get())return zero;
 const filter=id===null?'':' WHERE manager_id=?';
 const row=db.prepare("SELECT COALESCE(SUM(CASE WHEN payout_id IS NULL THEN amount ELSE 0 END),0) pending,COALESCE(SUM(CASE WHEN payout_id IS NOT NULL THEN amount ELSE 0 END),0) paid,COALESCE(SUM(CASE WHEN payout_id IS NULL THEN minutes ELSE 0 END),0) pending_minutes,COALESCE(SUM(CASE WHEN payout_id IS NOT NULL THEN minutes ELSE 0 END),0) paid_minutes FROM manager_hour_entries"+filter).get(...(id===null?[]:[id]));
 return {...zero,...row};
}
module.exports={readManagerHours};
