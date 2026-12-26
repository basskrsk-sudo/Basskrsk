'use strict';
const test=require('node:test'),a=require('node:assert/strict'),crypto=require('node:crypto');
const {project,validate,compactSale,compactAccrualView,salePoint}=require('./settlement-pdf-contract.cjs');
const {renderSettlementPdf,connection,SA,FUNCTION_ID,TAG}=require('./settlement-pdf-cloud.cjs');
const TEST_FUNCTION_ID='d4eokgprmong5004n9dt';
const {createSettlementPdfService}=require('./max-settlement-pdf.cjs');
const {sendPdfToPrivateMax}=require('./settlement-pdf-delivery.cjs');
const now=new Date('2026-12-25T05:00:00Z');
const fixture={recipient:{name:'Тестовый партнёр',role_label:'Грумер + владелец'},period:{start:'2026-11-25',end:'2026-12-24'},totals:{accrued:1400,commission:1400,deposit_settled:1400},current:{pending:0,cash:0,deposit_balance_kopecks:160000,deposit_advanced_kopecks:300000},sections:[{role_label:'Владелец',point:'Тестовая точка',totals:{accrued:400}}],accruals:[{date:'2026-12-24',kind:'manual_bonus',label:'Бонус компании',amount:500,status:'Закрыто выплатой',detail:'Позвонить +7 999 123 45 67'}],operations:[],notes:[],phone:'79991234567'};
const pdf=Buffer.concat([Buffer.from('%PDF-1.7\n'),Buffer.alloc(1200),Buffer.from('%%EOF')]);
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}});
test('projection preserves combined period amounts and current deposit, omits private free text and other fields',()=>{
 const d=project(fixture,now);a.equal(d.current.find(x=>x.label==='Остаток депозита').amount,1600);a.equal(d.totals[0].amount,1400);
 a.equal(d.accruals[0].detail,'');a.doesNotMatch(JSON.stringify(d),/79991234567|999 123/);
 a.throws(()=>validate({...d,phone:'79991234567'}));a.throws(()=>validate({...d,operations:Array(501).fill(d.accruals[0])}));
});
test('purchase display uses saved local time and shared safe numbers, keeps public codes and hides raw identifiers',()=>{
 const make=(label,order_time,kind='commission')=>({date:'2026-12-24',kind,label,order_time,amount:8,status:'Закрыто выплатой',role_label:'Владелец',point:'Тестовая точка',detail:'Реестр #15'});
 const d=project({...fixture,accruals:[make('Заказ TG-79991234567-a249a0fa11c610de','14:32'),make('Заказ TG-79991234567-a249a0fa11c610de','14:32'),make('Заказ ХМ-00207','18:07'),make('Заказ TG-other',undefined)],operations:[make('Возврат товара TG-79991234567-a249a0fa11c610de',undefined,'return')]},now);
 a.equal(d.accruals[0].date,'24.12.2026, 14:32');
 a.equal(d.accruals[0].label,'Покупка · №1 в отчёте');
 a.equal(d.accruals.length,3);
 a.equal(d.accruals[0].amount,16);
 a.equal(d.accruals[1].label,'Покупка ХМ-00207');
 a.equal(d.accruals[2].date,'24.12.2026');
 a.equal(d.operations[0].label,'Возврат товара · №1 в отчёте');
 a.match(d.accruals[0].detail,/Ставки не сохранены/);
 a.doesNotMatch(JSON.stringify(d),/TG-|a249a0fa11c610de|79991234567|\[скрыто\]/);
 a.equal(d.totals[0].amount,1400);
 a.equal(d.current.length,8); // wire format remains compatible with v1
});
test('existing cloud contract carries actual product names, weight and quantity for both roles, with explicit missing/overflow',()=>{
 const make=(products,label='Заказ TG-79991234567-fixture')=>({date:'2026-12-24',kind:'commission',label,order_time:'14:32',amount:8,status:'Закрыто выплатой',role_label:'Владелец',point:'Точка',detail:'Реестр #15 · ставка 5%',products});
 const products=[{name:'Сердце говяжье',weight:'50 г',qty:2,customer_phone:'79991234567'},{name:'Лёгкое говяжье',weight:'30 г',qty:1}];
 const d=project({...fixture,accruals:[make(products),{...make(products),role_label:'Грумер'},make([],'Заказ TG-unknown')]},now);
 a.equal(d.accruals[0].label,'Покупка · №1 в отчёте · Сердце говяжье (50 г) × 2 · Лёгкое говяжье (30 г) × 1');
 a.equal(d.accruals.length,2);
 a.equal(d.accruals[0].amount,16);
 a.match(d.accruals[0].detail,/Ставки не сохранены/);
 a.match(d.accruals[1].label,/Состав покупки не сохранён/);
 a.doesNotMatch(JSON.stringify(d),/79991234567|customer_phone|TG-/);
 const many=Array.from({length:20},(_,i)=>({name:'Длинное название товара '+(i+1)+' а'.repeat(30),weight:'50 г',qty:1}));
 for(const detail of ['Реестр #15','а'.repeat(220)]){
  const row=project({...fixture,accruals:[{...make(many),detail}]},now).accruals[0];
  a.ok(row.label.length<=180&&row.detail.length<=220);
  a.match(row.label+' '+row.detail,/ещё \d+ поз\. в MAX/);
  const found=(row.label+' '+row.detail).match(/Длинное название товара \d+/g)||[];
  const omitted=Number((row.label+' '+row.detail).match(/ещё (\d+) поз\. в MAX/)[1]);
  a.equal(found.length+omitted,many.length);
  if(detail.length===220)a.equal(row.detail,detail);
 }
 a.equal(d.totals[0].amount,1400);
});
test('one purchase sums exact role amounts, keeps rates, mixed settlement state and dated referral payments',()=>{
 const make=(role,rate,amount,status,base=306)=>({kind:'commission',label:'Заказ TG-grouped-one',date:'2026-11-27',order_time:'13:51',sale_rate:rate,sale_base:base,amount,status,role,role_label:role==='partner'?'Грумер':'Владелец',point:'Салон',products:[{name:'Трахея',weight:'100 г',qty:1}]});
 const r1=make('owner',.05,15,'Не закрыто'),r2=make('partner',.15,46,'Закрыто выплатой');
 const referral={kind:'referral_bonus',label:'Рекомендация',date:'2026-12-01',amount:1000,status:'Закрыто выплатой',bonus_paid_date:'2026-12-25',bonus_paid_time:'14:32',detail:'контакт +79991234567'};
 const d=project({...fixture,current:{cash:394,pending:394},accruals:[r1,r2,{...r1,label:'Заказ TG-other'},referral]},now);
 a.equal(d.accruals.length,3);
 const sale=d.accruals[0];
 a.equal(sale.amount,61);a.equal(sale.role,'');a.equal(sale.point,'Салон');
 a.match(sale.detail,/База 306 ₽ · Ставка 15% \+ 5%/);
 a.match(sale.status,/Закрыто выплатой: 46 ₽ · Не закрыто: 15 ₽/);
 a.equal(d.accruals.filter(x=>x.label.includes('Трахея')).length,2);
 a.equal(d.accruals[2].status,'Выплачено 25.12.2026, 14:32 (по учёту)');
 a.equal(d.current[1].amount,394);
 a.doesNotMatch(JSON.stringify(d),/79991234567|TG-/);
 const unknown=project({...fixture,accruals:[{...r1,sale_base:200,sale_rate:null},r2,{...referral,bonus_paid_date:null,bonus_paid_by_advance:true}]},now);
 a.match(unknown.accruals[0].detail,/Часть ставок не сохранена/);
 a.match(unknown.accruals[0].detail,/Базы начислений различаются/);
 a.equal(unknown.accruals[0].amount,61);
 a.equal(unknown.accruals[1].status,'Зачтено из аванса · дата выплаты не сохранена');
 const same=project({...fixture,accruals:[r1,{...r2,status:'Не закрыто'}]},now);
 a.equal(same.accruals[0].status,'Не закрыто');
 a.equal(same.accruals[0].amount,61);
});
test('referral category is displayed separately regardless of the owning payout ledger',()=>{
 const d=project({...fixture,recipient:{name:'Тестовый получатель',role_label:'Грумер + Владелец + Рекомендатель'},totals:{accrued:1351,commission:351,bonuses:1000,referral_bonuses:1000},current:{cash:394,pending:394},sections:[{role_label:'Грумер',point:'Салон',totals:{accrued:552,commission:252,bonuses:300,referral_bonuses:300}},{role_label:'Владелец',point:'Салон',totals:{accrued:799,commission:99,bonuses:700,referral_bonuses:700}}],accruals:[{kind:'referral_bonus',date:'2026-12-01',label:'Рекомендация',amount:700,role:'owner',role_label:'Владелец',point:'Свой салон',referral_point:'Новая точка',status:'Закрыто выплатой',bonus_paid_date:'2026-12-25',bonus_paid_time:'18:53'},{kind:'referral_bonus',date:'2026-12-02',label:'Рекомендация',amount:300,role:'partner',role_label:'Грумер',point:'Свой салон',status:'Не закрыто'}]},now);
 a.deepEqual(d.sections,[{label:'Грумер · Салон',amount:252},{label:'Владелец · Салон',amount:99},{label:'Рекомендатель · бонусы за рекомендации',amount:1000}]);
 a.equal(d.sections.reduce((n,s)=>n+s.amount,0),1351);
 a.equal(d.totals[0].amount,1351);a.equal(d.current[1].amount,394);
 a.equal(d.accruals[0].role,'Рекомендатель');a.equal(d.accruals[0].point,'Новая точка');
 a.equal(d.accruals[1].role,'Рекомендатель');a.equal(d.accruals[1].point,'');
 a.equal(d.accruals[0].status,'Выплачено 25.12.2026, 18:53 (по учёту)');
 a.equal(d.accruals[1].status,'Не закрыто');
});
test('compact sale fields use one reference, saved amounts, rates and non-repeated point',()=>{
 const make=(role,rate,amount,status)=>({kind:'commission',label:'Заказ TG-compact-secret',date:'2026-11-27',order_time:'13:51',sale_rate:rate,sale_base:306,amount,status,role,role_label:role==='partner'?'Грумер':'Владелец',point:'Салон',products:[{name:'Трахея говяжья (колечки)',weight:'100 г',qty:1}]});
 const r1=make('owner',.05,15,'Не закрыто'),r2=make('partner',.15,46,'Не закрыто');
 const raw={...fixture,accruals:[r1,r2,{...r1,label:'Заказ ХМ-00207',status:'Закрыто выплатой',detail:'Реестр #15 · ставка 5%'},{kind:'referral_bonus',date:'2026-12-01',label:'Рекомендация',amount:1000,status:'Закрыто выплатой',bonus_paid_date:'2026-12-25',bonus_paid_time:'18:53'}]};
 const projected=project(raw,now),view=compactAccrualView(raw);
 a.equal(view.sales.length,2);
 a.equal(view.point,'Салон');
 a.deepEqual(view.sales[0],{date:'27.11.2026, 13:51',ref:'№1',products:'Трахея говяжья (колечки) (100 г) × 1',base:'306',rate:'15% + 5%',amount:61,status:'',point:'Салон',extra:''});
 a.deepEqual(compactSale(projected.accruals[0]),view.sales[0]);
 a.equal(view.sales[1].ref,'ХМ-00207');a.equal(view.sales[1].status,'В');a.equal(view.sales[1].rate,'5%');
 a.equal(view.other[0].status,'Выплачено 25.12.2026, 18:53 (по учёту)');
 a.doesNotMatch(JSON.stringify(view.sales),/TG-|в отчёте|Не закрыто|Реестр/);
 a.equal(salePoint([{point:'А'},{point:'Б'}]),'');
 a.equal(salePoint([{point:'А'},{point:''}]),'');
 const mixed=compactAccrualView({...raw,accruals:[r1,{...r2,status:'Закрыто выплатой',sale_rate:null}]});
 a.equal(mixed.sales[0].status,'!');a.equal(mixed.sales[0].amount,61);
 a.match(mixed.sales[0].extra,/Часть ставок не сохранена/);
 a.match(mixed.sales[0].extra,/Закрыто выплатой: 46 ₽ · Не закрыто: 15 ₽/);
 const basket=Array.from({length:20},(_,i)=>({name:'Длинное название товара '+(i+1)+' а'.repeat(30),weight:'50 г',qty:1}));
 const full=compactAccrualView({...raw,accruals:[{...r1,products:basket,detail:'База 306 ₽ · ставка 5%'}]});
 a.equal(full.sales[0].products.match(/Длинное название товара \d+/g).length,20);
 a.doesNotMatch(full.sales[0].products,/поз\. в MAX/);
});
test('cloud renderer has no fallback, authenticates to fixed private tagged function and validates returned PDF',async()=>{
 const d=project(fixture,now);
 a.equal(FUNCTION_ID,TEST_FUNCTION_ID);
 a.equal(TAG,'settlement-pdf-v4');
 await a.rejects(()=>renderSettlementPdf(d,{env:{},fetchImpl:()=>a.fail('no call')}),/ключ/);
 for(const functionId of ['d4efheiubajqjon8ie24','https://evil.example/','a'.repeat(20)])await a.rejects(()=>renderSettlementPdf(d,{env:{HM_SETTLEMENT_PDF_FUNCTION_ID:functionId},fetchImpl:()=>a.fail('no call')}),/не совпадает/);
 const key=crypto.generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({format:'pem',type:'pkcs8'});
 const env={HM_OWNER_PDF_SA_KEY_B64:Buffer.from(JSON.stringify({id:'a'.repeat(20),service_account_id:SA,private_key:key})).toString('base64')};
 a.equal(connection(env).functionId,TEST_FUNCTION_ID);
 a.equal(connection({HM_SETTLEMENT_PDF_SA_KEY_B64:env.HM_OWNER_PDF_SA_KEY_B64}).functionId,TEST_FUNCTION_ID);
 a.throws(()=>connection({...env,HM_SETTLEMENT_PDF_FUNCTION_ID:'a'.repeat(20)}),/не совпадает/);
 const calls=[];let corrupt=false;
 const fetchImpl=async(url,opt)=>{
  calls.push(url);const body=JSON.parse(opt.body);a.equal(opt.redirect,'error');
  if(calls.length%2===1){a.ok(url.includes('/iam/v1/tokens'));a.match(body.jwt,/^[^.]+\.[^.]+\.[^.]+$/);return json({iamToken:'t'.repeat(32),expiresAt:'2026-12-25T07:00:00Z'});}
  a.equal(url,'https://functions.yandexcloud.net/'+TEST_FUNCTION_ID+'?tag='+TAG+'&integration=raw');a.equal(opt.headers.Authorization,'Bearer '+'t'.repeat(32));a.equal(body.action,'settlement-pdf-v1');a.deepEqual(body.report,d);
  return json({statusCode:200,body:JSON.stringify({ok:true,requestId:body.requestId,start:d.period.start,end:d.period.end,pages:1,bytes:pdf.length,sha256:corrupt?'0'.repeat(64):crypto.createHash('sha256').update(pdf).digest('hex'),pdfBase64:pdf.toString('base64')})});
 };
 a.deepEqual(await renderSettlementPdf(d,{env,now:()=>now.getTime(),fetchImpl}),pdf);
 corrupt=true;await a.rejects(()=>renderSettlementPdf(d,{env,now:()=>now.getTime(),fetchImpl}),/Локальная генерация отключена/);a.equal(calls.length,4);
 let callsToCloud=0;
 const rejectedIam=async()=>{callsToCloud++;return json({message:'private diagnostic'},401);};
 await a.rejects(()=>renderSettlementPdf(d,{env,now:()=>now.getTime(),fetchImpl:rejectedIam}),/отклонил авторизацию сервисного аккаунта/);
 a.equal(callsToCloud,1);
 for(const [status,pattern] of [[403,/functions.functionInvoker/],[404,/версия недоступна/]]){
  callsToCloud=0;
  const rejectedInvoke=async(url)=>{callsToCloud++;return url.includes('/iam/v1/tokens')?json({iamToken:'t'.repeat(32),expiresAt:'2026-12-25T07:00:00Z'}):json({message:'private diagnostic'},status);};
  await a.rejects(()=>renderSettlementPdf(d,{env,now:()=>now.getTime(),fetchImpl:rejectedInvoke}),pattern);
  a.equal(callsToCloud,2);
 }
});
test('only explicit superadmin person request generates once and sends to verified admin, including zero due',async()=>{
 let active=true;const db={prepare:()=>({get:()=>active?{id:1}:null})},events=[];
 const access={adminId:1,userId:123,token:'bot-test',authorize:()=>events.push('authorize')};
 const send=createSettlementPdfService({now:()=>now,build:async(_db,b)=>{events.push('read');a.equal(b.id,22);return fixture;},render:async(d,o)=>{o.authorize();events.push('render');a.equal(d.current[1].amount,0);return pdf;},deliver:async d=>{d.authorize();events.push('deliver');a.equal(d.userId,123);a.deepEqual(d.pdf,pdf);return {messageId:'test'};}});
 const body={action:'person_pdf',role:'owner',id:22,period:'cycle',person_key:'a'.repeat(16)};
 a.equal((await send(db,body,access)).delivery,'private_max');a.deepEqual(events.filter(x=>x!=='authorize'),['read','render','deliver']);
 await a.rejects(()=>send(db,{...body,user_id:999},access),/получателя/);
 active=false;await a.rejects(()=>send(db,body,access),/суперадминистратор/);
 a.equal(events.filter(x=>x==='render').length,1);
 active=true;const revoked=createSettlementPdfService({build:()=>fixture,render:async()=>{active=false;return pdf;},deliver:()=>a.fail('revoked')});
 await a.rejects(()=>revoked(db,body,access),/суперадминистратор/);
});
test('MAX uploads a private file with no bot credential at the signed URL; never retries an ambiguous send',async()=>{
 const calls=[];let failSend=false;
 const send=()=>sendPdfToPrivateMax({userId:123,token:'bot-test',pdf,filename:'report.pdf',caption:'test',authorize:()=>{}},{sleep:async()=>{},fetchImpl:async(url,opt)=>{
  calls.push(url);
  if(url.endsWith('/uploads?type=file'))return json({url:'https://fu.oneme.ru/api/upload.do?sig=fixture'});
  if(url.includes('fu.oneme.ru')){a.equal(opt.headers,undefined);a.equal(opt.body.get('data').type,'application/pdf');return json({token:'uploaded'});}
  a.match(url,/messages\?user_id=123$/);a.equal(JSON.parse(opt.body).attachments[0].payload.token,'uploaded');
  if(failSend)throw Error('timeout');return json({message:{body:{mid:'private',attachments:[{type:'file'}]}}});
 }});
 a.equal((await send()).messageId,'private');failSend=true;await a.rejects(send,/Проверьте личный чат/);a.equal(calls.length,6);
});
