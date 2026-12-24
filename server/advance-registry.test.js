'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {registry}=require('./advance-registry');
test('registry rejects non-super administrators and supports owner schema without owner_code',()=>{
 const db=new DatabaseSync(':memory:');
 db.exec("CREATE TABLE admins(id INTEGER,active INTEGER,role TEXT); INSERT INTO admins VALUES(1,1,'super'),(2,1,'admin'); CREATE TABLE partners(id INTEGER,full_name TEXT,partner_code TEXT,point_id TEXT,point_name TEXT); CREATE TABLE salon_owners(id INTEGER,full_name TEXT,point_id TEXT); CREATE TABLE points(id TEXT,name TEXT);");
 assert.throws(()=>registry(db,{actor:2}),/forbidden/);
 assert.deepEqual(registry(db,{actor:1}),{page:1,total:0,rows:[],settlement_ready:false});
 assert.throws(()=>registry(db,{actor:1,page:0}),/invalid_filter/);
 db.close();
});
