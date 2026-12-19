'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {period,collectPartnerReport,formatPartnerReport}=require('./partner-ten-day-report');
test('two adjacent 240-hour windows including today in Krasnoyarsk',()=>{
  const p=period(new Date('2026-12-20T11:00:00Z'));
  assert.deepEqual(p,{start:'2026-12-10 11:00:00',end:'2026-12-20 11:00:00',prev:'2026-11-30 11:00:00',firstDay:'2026-12-10 18:00:00',lastDay:'2026-12-20 18:00:00',previousFirstDay:'2026-11-30 18:00:00',previousLastDay:'2026-12-10 18:00:00'});
  assert.equal(period(new Date('2027-01-01T00:00Z')).firstDay,'2026-12-22 07:00:00');
  const later=period(new Date('2026-12-20T11:42:15Z'));
  assert.equal(later.lastDay,'2026-12-20 18:42:15');
  assert.equal(later.firstDay,'2026-12-10 18:42:15');
  assert.throws(()=>period(new Date('invalid')),RangeError);
});
test('read-only report counts current day, excludes future orders and handles refunds',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec("CREATE TABLE points(id TEXT,name TEXT,active INT); CREATE TABLE orders(id INT,point_id TEXT,pickup_point TEXT,total REAL,refunded_amount REAL,refund_status TEXT,status TEXT,created_at TEXT); CREATE TABLE order_items(order_id INT,name TEXT,weight TEXT,qty INT); INSERT INTO points VALUES ('a','Точка А',1),('b','Точка Б',1);");
  db.exec("INSERT INTO orders VALUES (1,'a','А',500,100,'partial','paid','2026-12-10 11:00:00'),(2,'b','Б',300,300,'refunded','paid','2026-12-11 10:00:00'),(3,'a','А',100,0,'none','paid','2026-12-10 10:59:59'),(4,'b','Б',999,0,'none','paid','2026-12-20 11:00:00'),(5,'a','А',500,0,'none','pending','2026-12-12 10:00:00'),(6,'a','А',200,0,'none','paid','2026-12-20 10:59:59'); INSERT INTO order_items VALUES (1,'Лёгкое','50 г',2),(2,'Сердце','50 г',10),(4,'Хвост','50 г',10),(6,'Лёгкое','50 г',1); PRAGMA query_only=ON;");
  const r=collectPartnerReport(new Date('2026-12-20T11:00Z'),db);
  assert.equal(r.current.revenue,600);assert.equal(r.current.sales,2);
  assert.equal(r.previous.revenue,100);assert.equal(r.network,2);
  assert.equal(r.points[0].name,'Точка А');assert.equal(r.products[0].units,3);
  assert.match(formatPartnerReport(r),/600/);assert.match(formatPartnerReport(r),/2026-12-20 18:00:00/);assert.match(formatPartnerReport(r),/240 часов/);assert.match(formatPartnerReport(r),/\/clubpost/);
  db.close();
});
