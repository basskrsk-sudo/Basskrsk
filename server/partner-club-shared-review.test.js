'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-club-shared-'));
process.env.DATA_DIR=dir;
process.env.TG_TOKEN='synthetic';
process.env.MAX_BOT_TOKEN='synthetic';
const db=require('./db');
const club=require('./routes-partner-club');
const max=require('./max-bot');
const tg=require('./telegram');
const photos=require('./partner-club-photo-posts');
const T='70101',M='70201',TG='-70102',MG='-70202';
const admin=Number(db.prepare("INSERT INTO admins(login,password_hash,full_name,telegram_chat_id,max_chat_id,role,active) VALUES(?,?,?,?,?,'super',1)").run('shared-club-test','hash','Moderator',T,M).lastInsertRowid);
const settings={enabled:true,chat_id:TG,reviewer_admin_id:admin,club_started_at:'2026-01-01 00:00:00'};
db.prepare('INSERT INTO partner_club_settings(id,config_json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET config_json=excluded.config_json').run(JSON.stringify(settings));
const old={tg:tg.sendToChat,max:max.postClubMaxMessage,review:max.sendClubMaxReview,chat:max.getClubMaxChat,fetch:global.fetch};
let calls=[],tgMode='sent',maxMode='sent',tgPreviewMode='sent';
tg.sendToChat=async(chat,html,options={})=>{
 calls.push({type:'tg',chat:String(chat),html,options});
 if(String(chat)===T){
   if(tgPreviewMode==='failed')return {ok:false,status:403,data:{ok:false}};
   if(tgPreviewMode==='uncertain')return {ok:false,error:'timeout'};
 }
 if(String(chat)===TG){
   if(tgMode==='failed')return {ok:false,status:403,data:{ok:false}};
   if(tgMode==='uncertain')return {ok:false,error:'timeout'};
 }
 return {ok:true,data:{ok:true}};
};
max.postClubMaxMessage=async(chat,html)=>{
 calls.push({type:'max',chat:String(chat),html});
 return maxMode==='sent'?{state:'sent',mid:'synthetic-mid'}:{state:maxMode};
};
max.sendClubMaxReview=async(chat,html,attachments)=>{
 calls.push({type:'review',chat:String(chat),html,attachments});
 return {ok:true};
};
max.getClubMaxChat=async chat=>({type:'chat',status:'active',chat_id:chat,title:'Synthetic club'});
global.fetch=async()=>{throw Error('real network prohibited in test');};
const row=id=>db.prepare('SELECT state,edited_message FROM partner_club_reviews WHERE event_id=?').get(id);
const latest=()=>db.prepare('SELECT MAX(id) AS id FROM partner_club_events').get().id;
const status=(provider,id)=>db.prepare('SELECT state FROM partner_club_'+provider+'_delivery WHERE event_id=?').get(id)?.state;
const groupCalls=()=>calls.filter(c=>c.chat===TG||c.chat===MG);
function button(action,channel='max'){
 const c=calls.filter(c=>channel==='max'?c.type==='review':c.type==='tg'&&c.chat===T).at(-1);
 const buttons=channel==='max'?c?.attachments?.[0]?.payload?.buttons?.flat():c?.options?.reply_markup?.inline_keyboard?.flat();
 const b=buttons?.find(x=>(x.payload||x.callback_data||'').startsWith('club:'+action+':'));
 assert.ok(b,'missing '+action+' button');
 return b.payload||b.callback_data;
}
async function draft(mid,body='Test announcement'){
 calls=[];tgMode=maxMode='sent';
 assert.equal((await club.createMaxClubPost(M,body,mid)).ok,true);
 const id=latest();
 assert.equal(row(id).state,'pending');
 assert.equal(groupCalls().length,0);
 return id;
}
test('binding is read-only and uses only the configured moderator',async()=>{
 assert.equal((await club.controlClubMax('999','/clubmax '+MG,'max')).ok,false);
 assert.equal((await club.controlClubMax(M,'/clubmax '+MG,'max')).ok,true);
 assert.equal(groupCalls().length,0);
 assert.equal(db.prepare('SELECT chat_id FROM partner_club_max_config WHERE id=1').get().chat_id,MG);
});
test('one draft, same versioned approval in both messengers, replay and concurrent approval are safe',async()=>{
 const id=await draft('mid-1');
 const send=button('send');
 assert.equal(send,button('send','tg'));
 assert.equal((await club.createMaxClubPost(M,'Duplicate webhook','mid-1')).ok,true);
 assert.equal(latest(),id);
 assert.equal((await club.handleMaxClubCallback('999',send)).ok,false);
 assert.equal(groupCalls().length,0);
 const results=await Promise.all([club.handleMaxClubCallback(M,send),club.handleClubCallback(T,send)]);
 assert.equal(results.filter(x=>x.ok).length,1);
 assert.equal(row(id).state,'sent');
 assert.equal(status('tg',id),'sent');
 assert.equal(status('max',id),'sent');
 assert.equal(groupCalls().length,2);
 assert.equal(groupCalls().find(x=>x.chat===TG).options.noRetry,true);
});
test('editing invalidates the old Telegram and MAX buttons; rejection publishes nothing',async()=>{
 const id=await draft('mid-2','Original');
 const before=button('send');
 assert.equal((await club.handleMaxClubCallback(M,button('edit'))).ok,true);
 assert.equal((await club.handleMaxClubEdit(M,'/clubtext '+id+' Updated')).ok,true);
 assert.equal(row(id).edited_message,'Updated');
 assert.notEqual(button('send'),before);
 assert.equal((await club.handleClubCallback(T,before)).ok,false);
 assert.equal((await club.handleMaxClubCallback(M,before)).ok,false);
 assert.equal((await club.handleMaxClubCallback(M,button('reject'))).ok,true);
 assert.equal(row(id).state,'rejected');
 assert.equal(groupCalls().length,0);
});
test('MAX succeeds despite Telegram rejection; only the failed channel may be retried',async()=>{
 const id=await draft('mid-3');
 tgMode='failed';
 assert.equal((await club.handleMaxClubCallback(M,button('send'))).ok,true);
 assert.equal(status('tg',id),'failed');assert.equal(status('max',id),'sent');
 tgMode='sent';
 assert.equal((await club.retryClubTelegram(M,'/clubtg retry '+id,'max')).ok,true);
 assert.equal(status('tg',id),'sent');
 assert.equal(groupCalls().filter(x=>x.chat===MG).length,1);
 assert.equal(groupCalls().filter(x=>x.chat===TG).length,2);
});
test('ambiguous delivery is never resent; changing the group invalidates old approval',async()=>{
 const id=await draft('mid-4');
 tgMode='uncertain';maxMode='failed';
 assert.equal((await club.handleMaxClubCallback(M,button('send'))).ok,false);
 assert.equal(row(id).state,'approved');assert.equal(status('tg',id),'uncertain');
 assert.equal((await club.retryClubTelegram(M,'/clubtg retry '+id,'max')).ok,false);
 assert.equal(groupCalls().filter(x=>x.chat===TG).length,1);
 maxMode='sent';
 assert.equal((await club.controlClubMax(M,'/clubmax retry '+id,'max')).ok,true);
 assert.equal(row(id).state,'sent');
 const id2=await draft('mid-5');
 const oldButton=button('send');
 db.prepare('UPDATE partner_club_max_config SET chat_id=? WHERE id=1').run('-70203');
 assert.equal((await club.handleClubCallback(T,oldButton)).ok,false);
 assert.equal(row(id2).state,'pending');
 assert.equal(groupCalls().length,0);
 db.prepare('UPDATE partner_club_max_config SET chat_id=? WHERE id=1').run(MG);
});
test('MAX webhook ignores group and foreign-user approval callbacks',async()=>{
 await draft('mid-6');
 const send=button('send');
 const callback={payload:send,callback_id:'synthetic',user:{user_id:71,is_bot:false}};
 for(const recipient of [{chat_type:'chat',chat_id:M,user_id:71},{chat_type:'dialog',chat_id:M,user_id:72}]){
   await max.processUpdate({update_type:'message_callback',callback,message:{recipient}});
 }
 assert.equal(groupCalls().length,0);
 assert.equal(row(latest()).state,'pending');
});
test('automatic shared sale retries rejected Telegram preview only, then parks; uncertain preview is recoverable manually',async()=>{
 const oldSet=global.setTimeout,oldClear=global.clearTimeout,oldNow=Date.now;
 const timers=new Map();let seq=0,clock=oldNow();
 global.setTimeout=(fn,delay)=>{const h={id:++seq,fn,delay,unref(){}};timers.set(h.id,h);return h;};
 global.clearTimeout=h=>{if(h)timers.delete(h.id);};
 Date.now=()=>clock;
 async function tick(){
   const timer=[...timers.values()].sort((a,b)=>a.delay-b.delay)[0];
   assert.ok(timer);timers.delete(timer.id);clock+=timer.delay;timer.fn();
   await new Promise(resolve=>setImmediate(resolve));await new Promise(resolve=>setImmediate(resolve));
   return timer.delay;
 }
 function sale(id){
   assert.equal(club.recordPaidOrder({id,status:'paid',point_id:null,pickup_point:'Synthetic salon',total:250,refund_status:'none'},[{name:'Treat',qty:1}]),true);
   return latest();
 }
 const state=id=>db.prepare('SELECT state,attempts FROM partner_club_tg_preview_jobs WHERE event_id=?').get(id);
 try{
   db.prepare('UPDATE partner_club_settings SET config_json=? WHERE id=1').run(JSON.stringify({...settings,record_day:false,first_sale:false,record_check:false,sales:true}));
   calls=[];tgPreviewMode='failed';
   const id=sale(990001);
   club.startPartnerClubWorker();await tick();
   assert.deepEqual({...state(id)},{state:'retry',attempts:1});
   assert.equal(calls.filter(x=>x.type==='review').length,1);
   assert.equal(groupCalls().length,0);
   assert.equal(timers.size,1);
   tgPreviewMode='sent';
   assert.equal(await tick(),30000);
   assert.deepEqual({...state(id)},{state:'sent',attempts:2});
   assert.equal(calls.filter(x=>x.type==='review').length,1,'no repeat MAX preview');
   assert.equal(timers.size,0);
   calls=[];tgPreviewMode='uncertain';
   const second=sale(990002);await tick();
   assert.deepEqual({...state(second)},{state:'uncertain',attempts:1});
   assert.equal(timers.size,0,'ambiguous sends do not retry');
   tgPreviewMode='sent';
   const result=await club.showClubDrafts(T,'telegram',String(second));
   assert.match(result.message,/Показано/);
   assert.deepEqual({...state(second)},{state:'sent',attempts:1});
   assert.equal(groupCalls().length,0);
   // A definite failure is bounded and retains the draft for the moderator.
   calls=[];tgPreviewMode='failed';
   const third=sale(990003);await tick();await tick();await tick();
   assert.deepEqual({...state(third)},{state:'failed',attempts:3});
   assert.equal(timers.size,0);
   assert.equal(calls.filter(x=>x.type==='review').length,1);
   assert.equal(row(third).state,'pending');
   assert.match((await club.retryClubTelegram(T,'/clubtg status')).message,new RegExp('#'+third+' failed'));
   assert.equal(groupCalls().length,0);
 }finally{
   club.stopPartnerClubWorker();tgPreviewMode='sent';global.setTimeout=oldSet;global.clearTimeout=oldClear;Date.now=oldNow;
 }
});
test('published MAX editor: real private command, same message PUT, one-use approval, immutable Telegram receipt',async()=>{
 const initial='Исходная публикация',changed='Исправленный текст';
 const id=800001,mid='mid.published-test',actor='71';
 db.prepare("INSERT OR REPLACE INTO partner_club_max_config(id,chat_id,title) VALUES(1,?,?)").run(MG,'Test');
 db.prepare("INSERT INTO partner_club_max_delivery(event_id,chat_id,message_html,state,mid) VALUES(?,?,?,'sent',?)").run(id,MG,initial,mid);
 const original=global.fetch,requests=[];let current=initial;
 const timestamp=Date.now()-10000;
 const message={sender:{user_id:999,is_bot:true},recipient:{chat_type:'chat',chat_id:MG},timestamp,body:{mid,text:initial}};
 global.fetch=async(url,opt={})=>{
  const u=new URL(String(url)),method=opt.method||'GET',body=opt.body?JSON.parse(opt.body):null;
  requests.push({path:u.pathname,method,query:u.search,body});
  assert.equal(u.origin,'https://platform-api2.max.ru');
  if(method==='GET'&&u.pathname==='/me')return {ok:true,json:async()=>({user_id:999,is_bot:true})};
  if(method==='GET'&&u.pathname==='/messages/'+mid)return {ok:true,json:async()=>({...message,body:{mid,text:current}})};
  if(method==='PUT'){
   assert.equal(u.pathname,'/messages');assert.equal(u.searchParams.get('message_id'),mid);
   assert.deepEqual(body,{text:changed,notify:false});
   current=body.text;return {ok:true,json:async()=>({success:true})};
  }
  if(method==='POST'&&u.pathname==='/messages'){assert.equal(u.searchParams.get('chat_id'),M);return {ok:true,json:async()=>({message:{body:{mid:'private-preview'}}})};}
  if(method==='POST'&&u.pathname==='/answers')return {ok:true,json:async()=>({success:true})};
  assert.fail('Unexpected provider request: '+method+' '+u.pathname);
 };
 const command=(text,chat=M,type='dialog')=>max.processUpdate({update_type:'message_created',message:{sender:{user_id:actor,is_bot:false},recipient:{chat_type:type,chat_id:chat},body:{text,mid:'private-command'}}});
 const callback=(payload,chat=M,recipientActor=actor)=>max.processUpdate({update_type:'message_callback',callback:{payload,callback_id:'private-callback',user:{user_id:actor,is_bot:false}},message:{recipient:{chat_type:'dialog',chat_id:chat,user_id:recipientActor}}});
 try{
  await command('/clubhistory',MG,'chat');await command('/clubhistory','999');
  assert.equal(requests.length,0);
  await command('/clubhistory');
  const history=requests.find(x=>x.body?.text?.includes('Опубликовано в партнёрской'));
  assert.ok(history);assert.ok(history.body.attachments[0].payload.buttons.flat().some(b=>b.payload==='clubedit:open:'+id));
  await callback('clubedit:open:'+id);
  assert.ok(requests.some(x=>x.body?.text?.includes(initial)&&x.body.text.includes('/clubedit '+id)));
  await command('/clubedit '+id+' '+changed);
  const preview=requests.find(x=>x.body?.text?.includes('Новый текст публикации #'+id));
  const confirm=preview.body.attachments[0].payload.buttons[0][0].payload;
  assert.equal(requests.filter(x=>x.method==='PUT').length,0);
  await callback(confirm,M,'72');assert.equal(requests.filter(x=>x.method==='PUT').length,0);
  await Promise.all([callback(confirm),callback(confirm)]);
  assert.equal(requests.filter(x=>x.method==='PUT').length,1);assert.equal(current,changed);
  await callback(confirm);assert.equal(requests.filter(x=>x.method==='PUT').length,1);
  assert.deepEqual({...db.prepare('SELECT message_html,state,mid FROM partner_club_max_delivery WHERE event_id=?').get(id)},{message_html:initial,state:'sent',mid});
  assert.equal(db.prepare("SELECT state FROM partner_club_max_edits WHERE event_id=?").get(id).state,'applied');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM partner_club_tg_delivery WHERE event_id=?").get(id).n,0);
 }finally{global.fetch=original;}
});
test('published edit refuses expired, wrong-owner, changed-original, and uncertain replay',async()=>{
 const {DatabaseSync}=require('node:sqlite');
 const {createProvider,createPublishedEditor}=require('./partner-club-max-edit');
 const local=new DatabaseSync(':memory:');
 local.exec("CREATE TABLE partner_club_max_delivery(event_id INTEGER PRIMARY KEY,chat_id TEXT,mid TEXT,message_html TEXT,state TEXT,updated_at TEXT)");
 local.prepare("INSERT INTO partner_club_max_delivery VALUES(1,?,?,?,'sent',CURRENT_TIMESTAMP)").run(MG,'mid.unit','old');
 let at=Date.now(),clock=at,owner=999,group=MG,text='old',rev=0,mode='uncertain',edits=0,seq=0;
 const provider=createProvider(async(route,opt)=>{
  if(route==='/me')return {user_id:999,is_bot:true};
  if(route==='/messages/mid.unit')return {sender:{user_id:owner,is_bot:true},recipient:{chat_type:'chat',chat_id:group},timestamp:at,body:{mid:'mid.unit',text,markup:[{type:'strong',from:0,length:rev}]}};
  assert.equal(route,'/messages?message_id=mid.unit');assert.equal(opt.method,'PUT');edits++;
  if(mode==='uncertain')throw Error('timeout');text=JSON.parse(opt.body).text;return {success:true};
 });
 const editor=createPublishedEditor({db:local,isModerator:chat=>chat===M,currentGroup:()=>MG,provider,now:()=>clock,token:()=> (++seq).toString(16).padStart(32,'0')});
 const command=s=>editor.command(M,'71',s),choose=r=>r.attachments[0].payload.buttons[0][0].payload,apply=p=>editor.callback(M,'71',p);
 try{
  owner=123;assert.equal((await command('/clubedit 1 new')).ok,false);owner=999;
  group='-123';assert.equal((await command('/clubedit 1 new')).ok,false);group=MG;
  clock=at+7*86400000;assert.equal((await command('/clubedit 1 new')).ok,false);clock=at+1;
  const first=choose(await command('/clubedit 1 new'));rev++;
  assert.equal((await apply(first)).ok,false);assert.equal(edits,0);
  const second=choose(await command('/clubedit 1 new'));
  assert.equal((await editor.callback(M,'72',second)).ok,false);
  assert.equal((await apply(second)).ok,false);assert.equal(edits,1);
  assert.equal((await apply(second)).ok,false);assert.equal(edits,1);
  assert.equal((await command('/clubedit 1 another')).ok,false);
  assert.equal((await command('/clubeditcheck 1')).ok,false);assert.equal(edits,1);
  text='new';assert.equal((await command('/clubeditcheck 1')).ok,true);assert.equal(edits,1);
  clock+=2000;mode='applied';const third=choose(await command('/clubedit 1 final'));
  assert.equal((await apply(third)).ok,true);assert.equal(edits,2);assert.equal(text,'final');
 }finally{local.close();}
});
test.after(()=>{
 tg.sendToChat=old.tg;max.postClubMaxMessage=old.max;max.sendClubMaxReview=old.review;max.getClubMaxChat=old.chat;global.fetch=old.fetch;
 db.close();fs.rmSync(dir,{recursive:true,force:true});
});
