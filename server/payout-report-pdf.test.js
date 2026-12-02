'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path=require('node:path');
const {Writable}=require('node:stream');
const { buildReport } = require('./payout-reports');
const { payoutPdfPages, wrap, renderPayoutPdf, withPayoutPdfFile } = require('./payout-report-pdf');

function sample(count) {
  return { ...buildReport('partner', {full_name:'Анна Петрова',code:'GR-TEST',point_name:'БаркЛай'},
    Array.from({length:count},(_,i)=>({order_code:'TG-TEST-'+String(i).padStart(3,'0'),created_at:'2026-10-01 10:00:00',total:250,commission_rate:0.15,commission_amount:38,already_paid:i%2 === 0,products:[{name:'Тестовый товар '+String(i).padStart(3,'0'),qty:1}]})),
    {start:'2026-10-01',end:'2026-10-15'}), id:12 };
}
test('Compact PDF paginates every product and shows page numbers without clipping body text', () => {
  const pages = payoutPdfPages(sample(80), '/test/font.ttf');
  assert.ok(pages.length > 2);
  const joined = pages.join('\n');
  for (let i=0;i<80;i++) assert.ok(joined.includes('Тестовый товар '+String(i).padStart(3,'0')));
  assert.ok(joined.includes('250 ₽'));
  assert.ok(joined.includes('15%'));
  assert.ok(joined.includes('38 ₽'));
  for (let i=0;i<pages.length;i++) {
    assert.ok(pages[i].includes((i+1)+' / '+pages.length));
    for (const line of pages[i].split('\n')) {
      const match=line.match(/text (\d+),(\d+(?:\.\d+)?) '/);
      if (match && Number(match[2]) !== 1715) assert.ok(Number(match[2]) < 1631, line);
    }
  }
});
test('unknown historic rates remain explicit and no orders still produces a useful report', () => {
  const r=sample(0);
  assert.ok(payoutPdfPages(r,'/test/font.ttf').join('\n').includes('Продаж нет'));
  r.items=[{order_code:'OLD',base:null,rate:null,amount:12}];
  const historic=payoutPdfPages(r,'/test/font.ttf').join('\n');
  assert.ok(historic.includes('Нет данных'));
  assert.ok(historic.includes("'—'"));
  assert.ok(historic.includes('12 ₽'));
  assert.deepEqual(wrap('A'.repeat(80),20),Array(4).fill('A'.repeat(20)));
});
test('PDF download uses the saved snapshot endpoint and an actual PDF filename', async () => {
  const elements = new Map();
  const element = id => { if (!elements.has(id)) elements.set(id,{textContent:'',disabled:false}); return elements.get(id); };
  const calls=[], downloads=[];
  const ctx=vm.createContext({
    document:{getElementById:element,createElement:()=>({click(){downloads.push(this.download);}})},
    authFetch:async url=>{calls.push(url);return {ok:true,blob:async()=>({type:'application/pdf'})};},
    URL:{createObjectURL:()=> 'blob:test-pdf',revokeObjectURL(){}},setTimeout() {},console,
  });
  vm.runInContext(fs.readFileSync(require.resolve('../public/payout-reports.js'),'utf8'),ctx);
  vm.runInContext('payoutReportData={id:12};',ctx);
  await ctx.downloadPayoutPdf();
  assert.deepEqual(calls,['/api/payout-reports/12/pdf']);
  assert.deepEqual(downloads,['HvostMarket_report_12.pdf']);
});
test('PDF endpoint requires admin, validates ids, and exports only stored financial data', async () => {
  const handlers=new Map();let allowed=false, queried=false, rendered,renderedFile,cancelled=false,cancelOnRender=false,disconnectOnRender=null;
  const r=sample(1);
  const db={prepare(sql){
    queried=true;
    if(sql.includes('FROM payout_cancelled_reports'))return {get:()=>cancelled?{id:1}:undefined};
    if(sql.includes('FROM payout_reports'))return {get:()=>({id:12,snapshot_json:JSON.stringify(r)})};
    // enrichReportOrders prepares both historical lookup statements even when
    // the stored snapshot already contains a date and product lines.
    // Preparation is allowed; reading live data for a complete snapshot is not.
    if(sql.includes('FROM orders')||sql.includes('FROM order_items')){
      const unexpected=()=>{throw Error('unexpected live lookup for complete snapshot');};
      return {get:unexpected,all:unexpected};
    }
    throw Error('unexpected query: '+sql);
  }};
  const mod={exports:{}};
  const localRequire=name=>name==='./db'?db:name==='./routes-auth'?{requireAuth:()=>()=>allowed?{id:1}:null}:
    name==='./payout-report-pdf'?{withPayoutPdfFile:(report,consume,options)=>withPayoutPdfFile(report,consume,{
      ...options,renderFile:async(data,file)=>{
        rendered=data;renderedFile=file;
        await fs.promises.writeFile(file,'%PDF-1.4\nTEST');
        if(cancelOnRender)cancelled=true;
        if(disconnectOnRender)disconnectOnRender();
      }
    })}:
    name==='./http-utils'?{sendJson(res,status,data){res.status=status;res.data=data;}}:require(name);
  vm.runInNewContext(fs.readFileSync(require.resolve('./routes-payout-reports'),'utf8'),{require:localRequire,module:mod,exports:mod.exports,console});
  mod.exports.registerPayoutReportRoutes({get(p,fn){handlers.set(p,fn);},post(){}});
  const fn=handlers.get('/api/payout-reports/:id/pdf');
  const response=()=>{
    const chunks=[];
    const res=new Writable({write(chunk,encoding,done){chunks.push(Buffer.from(chunk));done();}});
    res.setHeader=()=>{};
    res.writeHead=(status,headers)=>{res.status=status;res.headers=headers;res.headersSent=true;};
    Object.defineProperty(res,'buffer',{get:()=>Buffer.concat(chunks)});
    return res;
  };
  await fn({},response(),{params:{id:12}});assert.equal(queried,false);
  allowed=true;
  let res=response();await fn({},res,{params:{id:'../../etc'}});assert.equal(res.status,400);assert.equal(queried,false);
  res=response();await fn({},res,{params:{id:12},body:{total:999999}});
  assert.equal(res.status,200);assert.equal(res.headers['Content-Type'],'application/pdf');
  assert.ok(res.buffer.toString().startsWith('%PDF-'));assert.equal(rendered.accrued,38);
  assert.equal(res.headers['Content-Length'],res.buffer.length);
  assert.equal(res.headers['Content-Disposition'],'attachment; filename="HvostMarket_report_12.pdf"');
  assert.equal(fs.existsSync(renderedFile),false);
  cancelOnRender=true;
  res=response();await fn({},res,{params:{id:12}});
  assert.equal(res.status,409);assert.equal(res.buffer.length,0);
  assert.equal(fs.existsSync(renderedFile),false);
  cancelOnRender=false;cancelled=false;
  res=response();disconnectOnRender=()=>res.destroy();
  await fn({},res,{params:{id:12}});
  assert.equal(res.headersSent,undefined);assert.equal(fs.existsSync(renderedFile),false);
  disconnectOnRender=null;
  cancelled=true; rendered=undefined;
  res=response();await fn({},res,{params:{id:12}});
  assert.equal(res.status,409);assert.equal(rendered,undefined);assert.match(res.data.error,/аннулирован/);
});
test('owner and manager PDFs use their correct titles and include commission and bonus totals', () => {
  for(const [role,title] of [['owner','Владелец салона'],['manager','Менеджер']]) {
    const r=buildReport(role,{id:1,full_name:'Тестовый получатель',code:'QA'},[
      {order_code:'QA-1',created_at:'2026-10-08 07:08:13',total:250,commission_rate:role==='owner'?0.05:0.07,commission_amount:role==='owner'?13:18,point_id:'qa-salon',point_name:'Тестовая точка'},
    ],{start:'2026-10-01',end:'2026-10-15',bonuses:[{point_name:'Новая точка',amount:1000,accrued_at:'2026-10-09 00:00:00'}]});
    const pages=payoutPdfPages(r,'/test/font.ttf').join('\n').replace(/\u00a0|\u202f/g,' ');
    assert.ok(pages.includes(title+': Тестовый получатель'));
    assert.ok(pages.includes('Расчёт вознаграждения'));
    assert.ok(pages.includes('1 000 ₽'));
    assert.ok(pages.includes(role==='owner'?'13 ₽':'18 ₽'));
    if(role==='manager') assert.ok(pages.includes('Тестовая точка'));
  }
});

test('real payout PDF can be consumed from a private file without loading the complete PDF',async t=>{
  const name='HvostMarket_report_12.pdf';
  let output;
  const oldReadFile=fs.promises.readFile;
  t.mock.method(fs.promises,'readFile',function(file,...args){
    assert.notEqual(path.basename(String(file)),name,'final PDF must not be read into a full Buffer');
    return oldReadFile.call(this,file,...args);
  });
  await withPayoutPdfFile(sample(1),async file=>{
    output=file;
    assert.equal(path.basename(file),name);
    assert.equal((await fs.promises.stat(path.dirname(file))).mode&0o777,0o700);
    const stat=await fs.promises.stat(file);
    assert.ok(stat.size>1000);
    const handle=await fs.promises.open(file,'r');
    try{
      const head=Buffer.alloc(8);
      await handle.read(head,0,8,0);
      assert.equal(head.toString(),'%PDF-1.4');
      const tail=Buffer.alloc(6);
      await handle.read(tail,0,6,stat.size-6);
      assert.equal(tail.toString(),'%%EOF\n');
    }finally{await handle.close();}
  },{filename:name});
  assert.equal(fs.existsSync(path.dirname(output)),false);
});
test('existing Buffer-based PDF consumers retain their original contract',async()=>{
  const result=await renderPayoutPdf(sample(1));
  assert.ok(Buffer.isBuffer(result));
  assert.equal(result.subarray(0,8).toString(),'%PDF-1.4');
  assert.equal(result.subarray(-6).toString(),'%%EOF\n');
});
test('private payout file is cleaned on partial render or consumer failure',async()=>{
  for(const stage of ['render','consume']){
    let output,consumed=false;
    await assert.rejects(withPayoutPdfFile(sample(1),async file=>{
      consumed=true;
      assert.equal(file,output);
      throw new Error('consume failure');
    },{renderFile:async(_report,file)=>{
      output=file;
      await fs.promises.writeFile(file,'partial');
      if(stage==='render')throw new Error('render failure');
    }}),new RegExp(stage+' failure'));
    assert.equal(consumed,stage==='consume');
    assert.equal(fs.existsSync(path.dirname(output)),false);
  }
});
test('row shading alternates in rendered order without searching for every item index',()=>{
  const report=sample(4);
  const pages=payoutPdfPages(report,'/test/font.ttf').join('\n');
  const fills=[...pages.matchAll(/fill '(#F5F7F5|#FFFFFF)' rectangle 58,[^\n]+/g)].map(m=>m[1]);
  assert.deepEqual(fills.slice(0,4),['#FFFFFF','#F5F7F5','#FFFFFF','#F5F7F5']);
});

module.exports = { sample };
