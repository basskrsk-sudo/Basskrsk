'use strict';
const fs=require('node:fs'),assert=require('node:assert/strict');
const {project}=require('./contract.cjs'),{createHandler}=require('./index.js');
const crypto=require('node:crypto');
const report=project({recipient:{name:'Тестовый получатель',role_label:'Грумер + владелец'},period:{start:'2026-11-25',end:'2026-12-24'},totals:{accrued:1400,commission:1400,cash_paid:0,deposit_settled:1400},current:{pending:0,cash:0,deposit_balance_kopecks:160000,deposit_advanced_kopecks:300000,deposit_settled_kopecks:140000},sections:[{role_label:'Грумер',point:'Тестовая точка',totals:{accrued:1000}},{role_label:'Владелец',point:'Тестовая точка',totals:{accrued:400}}],accruals:Array.from({length:65},(_,i)=>({date:'2026-12-24',kind:'commission',label:'Заказ TG-79991234567-fixture-'+i,order_time:'18:07',amount:i===0?120:20,status:'Зачтено авансом',role_label:'Грумер',point:'Тестовая точка',detail:'База 7000 ₽ · ставка 20%'})),operations:[{date:'2026-12-24',kind:'deposit_offset',label:'Зачёт из аванса',amount:-1400,status:'Движение авансового остатка'}],notes:['Тестовые данные.']},new Date('2026-12-25T05:00:00Z'));
assert.equal(report.accruals[0].date,'24.12.2026, 18:07');assert.equal(report.accruals[64].label,'Покупка · №65 в отчёте');assert.doesNotMatch(JSON.stringify(report),/TG-|79991234567|\[скрыто\]/);
const payload={action:'settlement-pdf-v1',requestId:'00000000-0000-4000-8000-000000000001',report};
(async()=>{
 const disabled=await createHandler({enabled:()=>false})(payload);assert.equal(disabled.statusCode,503);
 const handler=createHandler({enabled:()=>true});
 assert.equal((await handler({...payload,extra:true})).statusCode,400);
 assert.equal((await handler({...payload,report:{...report,customer_phone:'79991234567'}})).statusCode,400);
 const result=await handler(payload);assert.equal(result.statusCode,200);
 const r=JSON.parse(result.body),pdf=Buffer.from(r.pdfBase64,'base64');
 assert.equal(r.requestId,payload.requestId);assert.ok(r.pages>=2&&r.pages<=45);assert.equal(r.sha256,crypto.createHash('sha256').update(pdf).digest('hex'));
 fs.writeFileSync(process.argv[2],pdf);fs.writeFileSync(process.argv[3],JSON.stringify(payload));
})().catch(e=>{console.error(e.message);process.exitCode=1;});
