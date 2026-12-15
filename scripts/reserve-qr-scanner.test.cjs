'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {parseCode,planScan,visibleRows,mount}=require('./reserve-qr-scanner.cjs');
const {createHandler,makeSnapshot}=require('./build-emergency-payment.cjs');
const points=[{id:'salon'},{id:'other'}];
const variants=[{id:'10',productId:'1',slug:'lung',name:'Лёгкое 50 г'},{id:'20',productId:'2',slug:'heart',name:'Сердце 30 г'},{id:'21',productId:'2',slug:'heart',name:'Сердце 50 г'}];
const empty=()=>Array.from({length:5},()=>({id:'',qty:1}));
const main='https://хвостмаркет.рф';
test('parse old and new printed product links without following their URLs',()=>{
 for(const url of [
  main+'/p/salon/lung',main+'/?ref=salon&product=lung',
  'https://тайга-корм.рф/p/salon/lung','https://taiga-feed.ru/p/salon/lung',
  'https://qr.хвостмаркет.рф/q/p/salon/lung','https://qr.хвостмаркет.рф/q?ref=salon&product=lung',
  'https://pay.хвостмаркет.рф/p/salon/lung',
  main+'/p/salon/lung?utm_source=qr&utm_medium=print'
 ])assert.deepEqual(parseCode(url),{point:'salon',product:'lung'},url);
 assert.deepEqual(parseCode(main+'/p/salon/'+encodeURIComponent('лёгкое')),{point:'salon',product:'лёгкое'});
 for(const url of [
  'https://evil.test/p/salon/lung','https://хвостмаркет.рф.evil.test/p/salon/lung',
  'https://user@хвостмаркет.рф/p/salon/lung','https://хвостмаркет.рф:444/p/salon/lung',
  'javascript:alert(1)',main+'/p/salon/%2Fother',main+'/p/salon/%ZZ',
  main+'/?ref=salon&ref=other&product=lung',main+'/?ref=salon&product=lung&price=1',
  main+'/p/salon/lung?utm_source=qr&utm_source=dup',main+'/p/salon/lung?ref=other&product=heart',
  main+'/p/salon/lung#other',main+'/p/salon/__sample__',main+'/api/sample-qr/scan?point=salon',
  main+'/point/salon','https://pay.хвостмаркет.рф/',main+'/?ref=salon'
 ])assert.equal(parseCode(url),null,url);
});
test('scanner picks product and point, repeats quantity, checks other point and never guesses weight',()=>{
 const rows=empty(),scan=(product,selectedPoint='',point='salon',variantId)=>planScan({code:{point,product},points,variants,selectedPoint,rows,variantId});
 assert.deepEqual(scan('lung'),{ok:true,point:'salon',row:0,id:'10',qty:1});
 assert.deepEqual(scan('1'),{ok:true,point:'salon',row:0,id:'10',qty:1});
 rows[0]={id:'10',qty:1};
 assert.deepEqual(scan('lung','salon'),{ok:true,point:'salon',row:0,id:'10',qty:2});
 assert.equal(scan('lung','salon','other').ok,false);
 assert.equal(scan('lung','salon','unknown').ok,false);
 assert.equal(scan('unknown','salon').ok,false);
 assert.deepEqual(scan('heart','salon').choices,[{id:'20',name:'Сердце 30 г'},{id:'21',name:'Сердце 50 г'}]);
 assert.equal(scan('heart','salon','salon','10').ok,false);
 assert.deepEqual(scan('heart','salon','salon','21'),{ok:true,point:'salon',row:1,id:'21',qty:1});
 rows[0].qty=20;assert.equal(scan('lung','salon').ok,false);
 for(let i=0;i<5;i++)rows[i]={id:String(100+i),qty:1};
 assert.equal(scan('lung','salon').ok,false);
});
test('vendored decoder reads an actual product QR image; same parser rejects foreign content',()=>{
 const jsQR=require('../public/vendor/jsQR-1.4.0.js');
 const matrix=
'00000000000000000000000000000000000000000\n'+
'00000000000000000000000000000000000000000\n'+
'00000000000000000000000000000000000000000\n'+
'00000000000000000000000000000000000000000\n'+
'00001111111011000110111110011011111110000\n'+
'00001000001010011100001010110010000010000\n'+
'00001011101001010001010110111010111010000\n'+
'00001011101011101010100000111010111010000\n'+
'00001011101000101110000011001010111010000\n'+
'00001000001001000100000110001010000010000\n'+
'00001111111010101010101010101011111110000\n'+
'00000000000011011010011100110000000000000\n'+
'00001011011101000010111111100010010110000\n'+
'00000001000010111000001110010011011110000\n'+
'00000110001111011010010001110011110110000\n'+
'00001110110111011110101000000001010000000\n'+
'00001111111011110000001100111000110110000\n'+
'00000101100000110000101101001001010100000\n'+
'00000011001011111101101100001011000000000\n'+
'00001000110110110000101111111110101000000\n'+
'00001011001110100011101111011110101000000\n'+
'00001011010110011101011011011010110110000\n'+
'00000100111010011111010000101111101000000\n'+
'00000101110100110111100000001100100110000\n'+
'00000101001110000110001101111000011010000\n'+
'00001010110100110011001110010111001010000\n'+
'00000010111100011000110000011011000110000\n'+
'00000101110001100010101110111000010100000\n'+
'00001000001111001111010000011111100100000\n'+
'00000000000011000111110101111000110000000\n'+
'00001111111011111110100111011010100100000\n'+
'00001000001011001000000001101000111010000\n'+
'00001011101000000111010001111111101100000\n'+
'00001011101011110100001010101001000010000\n'+
'00001011101010101000010001001111011000000\n'+
'00001000001000010001110000011011100010000\n'+
'00001111111011110111111001000100101000000\n'+
'00000000000000000000000000000000000000000\n'+
'00000000000000000000000000000000000000000\n'+
'00000000000000000000000000000000000000000\n'+
'00000000000000000000000000000000000000000';
 const rows=matrix.split('\n'),scale=6,w=rows.length*scale,rgba=new Uint8ClampedArray(w*w*4);
 assert.ok(rows.every(row=>row.length===rows.length));
 for(let y=0;y<w;y++)for(let x=0;x<w;x++){
  const n=(y*w+x)*4,v=rows[Math.floor(y/scale)][Math.floor(x/scale)]==='1'?0:255;
  rgba[n]=rgba[n+1]=rgba[n+2]=v;rgba[n+3]=255;
 }
 const result=jsQR(rgba,w,w,{inversionAttempts:'attemptBoth'});
 assert.ok(result);
 assert.equal(result.data,'https://qr.xn--80adktilqfjfx.xn--p1ai/q/p/salon/lung');
 assert.deepEqual(parseCode(result.data),{point:'salon',product:'lung'});
});
test('scanner assets and UI are opt-in, same origin, and cannot touch catalog, journal or payment',async()=>{
 const cat=makeSnapshot([{id:'salon',name:'Salon',active:1}],[{id:1,slug:'lung',name:'Treat',variants:[{id:10,weight:'50g',price:250}]}],new Date().toISOString());
 cat.points[0].partners=[{id:'7',name:'Groomer'}];cat.points[0].defaultPartner='7';cat.points[0].defaultSource='auto_single';
 let calls=0,loads=0,opens=0;
 const c={origin:'https://pay.хвостмаркет.рф',key:'a'.repeat(64),enabled:true,test:true,qrScannerEnabled:true};
 const handler=createHandler(async()=>{opens++;return null;},{loadConfig:()=>c,loadCatalog:async()=>{loads++;return cat;},callProvider:async()=>{calls++;throw Error('must not call provider');}});
 const get=(path='/',query)=>handler({httpMethod:'GET',path,queryStringParameters:query},{});
 for(const name of ['qr-scanner-v1','qr-scanner-v2','qr-decoder-v1']){
  const result=await get('/',{hm_asset:name});
  assert.equal(result.statusCode,200);assert.match(result.headers['Content-Type'],/javascript/);
  new vm.Script(result.body);
 }
 assert.equal((await get('/',{hm_asset:'../catalog.json'})).statusCode,404);
 assert.equal((await get('/',{hm_asset:'qr-scanner-v1',other:'1'})).statusCode,404);
 assert.equal((await handler({httpMethod:'GET',path:'/',queryStringParameters:{hm_asset:'qr-scanner-v1'},multiValueQueryStringParameters:{hm_asset:['qr-scanner-v1','qr-scanner-v2','qr-decoder-v1']}})).statusCode,404);
 assert.equal(calls+loads+opens,0);
 const page=await get('/p/salon/lung');
 assert.equal(page.statusCode,200);assert.match(page.body,/Сканировать QR на упаковке/);
 assert.match(page.body,/src="\/\?hm_asset=qr-scanner-v2"/);
 assert.match(page.body,/value="salon" selected data-default="7"/);
 assert.match(page.body,/value="10" selected data-product="1" data-slug="lung" data-cents="25000"/);
 assert.match(page.headers['Content-Security-Policy'],/script-src 'self'/);
 assert.match(page.headers['Permissions-Policy'],/camera=\(self\)/);
 assert.equal(calls,0);
 c.qrScannerEnabled=false;
 const fallback=await get('/');
 assert.equal(fallback.statusCode,200);assert.doesNotMatch(fallback.body,/reserve-qr-open|hm_asset=/);
 assert.match(fallback.body,/name="point"/);
 assert.equal((await get('/',{hm_asset:'qr-scanner-v1'})).statusCode,404);
 assert.equal(calls,0);
});
test('camera only opens on request and scan loop always stops when leaving or submitting',()=>{
 const source=fs.readFileSync(require.resolve('./reserve-qr-scanner.cjs'),'utf8');
 new vm.Script(source);
 assert.match(source,/open\.addEventListener\('click',start\)/);
 assert.match(source,/getUserMedia\(\{audio:false/);
 assert.match(source,/facingMode:\{ideal:'environment'\}/);
 assert.match(source,/for\(const track of stream\.getTracks\(\)\)track\.stop\(\)/);
 assert.match(source,/visibilitychange/);
 assert.match(source,/form\.addEventListener\('submit'/);
 assert.doesNotMatch(source,/\bfetch\s*\(|XMLHttpRequest|location\.href\s*=/);
});

test('phone preview uses the actual catalog but no usable payment attempt or contact fields',async()=>{
 const cat=makeSnapshot([{id:'salon',name:'Salon',active:1}],[{id:1,slug:'lung',name:'Treat',variants:[{id:10,weight:'50g',price:250}]}],new Date().toISOString());
 let calls=0;
 const c={origin:'https://pay.хвостмаркет.рф',key:'a'.repeat(64),enabled:true,test:false,qrScannerEnabled:true,qrScannerPreview:true};
 const handler=createHandler(async()=>null,{loadConfig:()=>c,loadCatalog:async()=>cat,callProvider:async()=>{calls++;throw Error('must not call provider');}});
 const get=(q,multi)=>handler({httpMethod:'GET',path:'/',queryStringParameters:q,multiValueQueryStringParameters:multi},{});
 const normal=await get();
 assert.equal(normal.statusCode,200);assert.doesNotMatch(normal.body,/reserve-qr-open|scanner-preview|Проверка сканера/);assert.match(normal.body,/name="email"[^>]*required/);
 const preview=await get({scanner:'1'});
 assert.equal(preview.statusCode,200);assert.match(preview.body,/reserve-qr-open/);assert.match(preview.body,/name="a" value="scanner-preview"/);
 assert.match(preview.body,/Проверка сканера — оплата недоступна/);assert.match(preview.body,/type="button" disabled>Тестирование без оплаты/);
 assert.doesNotMatch(preview.body,/name="email"|name="phone"|Перейти к оплате через ЮKassa/);
 const invalid=await get({scanner:'1',other:'1'});assert.doesNotMatch(invalid.body,/reserve-qr-open/);
 const duplicate=await get({scanner:'1'},{scanner:['1','1']});assert.doesNotMatch(duplicate.body,/reserve-qr-open/);
 const post=await handler({httpMethod:'POST',path:'/pay',headers:{origin:c.origin,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({a:'scanner-preview',point:'salon',item:'10',qty:'1',amount:'',advisor:'auto',email:'reserve-test@example.com'}).toString()},{});
 assert.equal(post.statusCode,400);assert.equal(calls,0);
 c.qrScannerPreview=false;
 const enabled=await get();assert.match(enabled.body,/reserve-qr-open/);assert.doesNotMatch(enabled.body,/scanner-preview/);assert.match(enabled.body,/name="email"[^>]*required/);
});

test('only purchased rows or a deliberately opened manual row are visible',()=>{
 const rows=empty();
 assert.deepEqual(visibleRows(rows),[true,false,false,false,false]);
 rows[0]={id:'10',qty:1};
 assert.deepEqual(visibleRows(rows),[true,false,false,false,false]);
 assert.deepEqual(visibleRows(rows,1),[true,true,false,false,false]);
 rows[1]={id:'20',qty:1};rows[3]={id:'21',qty:2};
 assert.deepEqual(visibleRows(rows),[true,true,false,true,false]);
 rows[0]={id:'',qty:1};
 assert.deepEqual(visibleRows(rows),[false,true,false,true,false]);
});
test('compact controller mounts and keeps manual, scan, remove, repeat and totals in sync',()=>{
 function element(value='',opts=[]){
   return {value,options:opts,hidden:false,textContent:'',dataset:{},disabled:false,
     listeners:{},addEventListener(k,f){this.listeners[k]=f;},fire(k){this.listeners[k]?.({});},
     get selectedIndex(){return Math.max(0,this.options.findIndex(o=>o.value===this.value));},
     appendChild(o){this.options.push(o);},replaceChildren(...a){this.options=a;},prepend(o){this.options.unshift(o);},focus(){this.focused=true;}};
 }
 const opt=(value,textContent,dataset={})=>({value,textContent,dataset});
 const point=element('',[opt('','Выберите салон'),opt('salon','Salon',{default:'7',partners:'[{"id":"7","name":"Groomer"}]'})]);
 const advisor=element('auto',[opt('auto','Автоматически')]);
 const items=Array.from({length:5},()=>element('',[opt('','Выберите товар'),opt('10','Лёгкое 50 г',{product:'1',slug:'lung',cents:'25000'}),opt('20','Сердце 50 г',{product:'2',slug:'heart',cents:'36000'})]));
 const qty=Array.from({length:5},()=>element('1'));
 const fields=Array.from({length:5},()=>element()),remove=Array.from({length:5},()=>element());
 const ids={};for(const id of ['reserve-qr-panel','reserve-qr-open','reserve-qr-close','reserve-qr-camera','reserve-qr-video','reserve-qr-status','reserve-qr-link','reserve-qr-paste','reserve-qr-choices','reserve-qr-choice','reserve-qr-add-choice','reserve-qr-total','reserve-cart-add'])ids[id]=element();
 const form=element();form.elements={point,advisor};form.querySelectorAll=q=>({'select[name="item"]':items,'input[name="qty"]':qty,'[data-reserve-cart-row]':fields,'[data-reserve-cart-remove]':remove})[q]||[];
 ids['reserve-checkout-form']=form;
 const doc={getElementById:id=>ids[id],createElement:()=>element(),addEventListener(){}};
 mount({document:doc,clearTimeout(){},addEventListener(){}});
 const scan=product=>{ids['reserve-qr-link'].value=main+'/p/salon/'+product;ids['reserve-qr-paste'].fire('click');};
 const shown=()=>fields.map(f=>!f.hidden);
 assert.deepEqual(shown(),[true,false,false,false,false]);
 assert.equal(ids['reserve-cart-add'].hidden,true);
 scan('lung');
 assert.equal(point.value,'salon');assert.equal(advisor.value,'7');
 assert.deepEqual(shown(),[true,false,false,false,false]);
 assert.equal(ids['reserve-qr-total'].textContent,'Итого: 250 ₽');
 assert.equal(ids['reserve-cart-add'].hidden,false);
 ids['reserve-cart-add'].fire('click');
 assert.deepEqual(shown(),[true,true,false,false,false]);
 scan('lung');
 assert.equal(qty[0].value,'2');assert.deepEqual(shown(),[true,false,false,false,false]);
 assert.equal(ids['reserve-qr-total'].textContent,'Итого: 500 ₽');
 scan('heart');assert.deepEqual(shown(),[true,true,false,false,false]);
 assert.equal(ids['reserve-qr-total'].textContent,'Итого: 860 ₽');
 remove[0].fire('click');assert.deepEqual(shown(),[false,true,false,false,false]);assert.equal(qty[0].value,'1');
 assert.equal(ids['reserve-qr-total'].textContent,'Итого: 360 ₽');
 ids['reserve-cart-add'].fire('click');assert.deepEqual(shown(),[true,true,false,false,false]);
 items[0].value='10';items[0].fire('change');qty[0].value='2';qty[0].fire('input');
 assert.equal(ids['reserve-qr-total'].textContent,'Итого: 860 ₽');
 remove[0].fire('click');remove[1].fire('click');assert.deepEqual(shown(),[true,false,false,false,false]);
 assert.equal(ids['reserve-qr-total'].textContent,'Итого: 0 ₽');
});

test('compact nonpayable preview displays the optional email checkbox without sending contacts',async()=>{
 const cat=makeSnapshot([{id:'salon',name:'Salon',active:1}],[{id:1,slug:'lung',name:'Treat',variants:[{id:10,weight:'50g',price:250}]}],new Date().toISOString());
 let calls=0;
 const c={origin:'https://pay.хвостмаркет.рф',key:'a'.repeat(64),enabled:true,test:false,qrScannerEnabled:true,compactReceiptPreview:true};
 const handler=createHandler(async()=>null,{loadConfig:()=>c,loadCatalog:async()=>cat,callProvider:async()=>{calls++;throw Error('must not call provider');}});
 const get=query=>handler({httpMethod:'GET',path:'/',queryStringParameters:query},{});
 const normal=await get();
 assert.equal(normal.statusCode,200);assert.match(normal.body,/name="email"[^>]*required/);
 assert.doesNotMatch(normal.body,/name="send_receipt_email"/);assert.match(normal.body,/id="reserve-cart-add"/);
 const p=await get({scanner:'1'});assert.equal(p.statusCode,200);
 assert.match(p.body,/name="a" value="scanner-preview"/);
 assert.match(p.body,/name="send_receipt_email" type="checkbox" value="1"/);
 assert.match(p.body,/Отправить чек на почту/);
 assert.match(p.body,/Предпросмотр: данные не отправляются/);
 assert.doesNotMatch(p.body,/name="email"|name="phone"|Перейти к оплате через ЮKassa/);
 const post=await handler({httpMethod:'POST',path:'/pay',headers:{origin:c.origin,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({a:'scanner-preview',point:'salon',item:'10',qty:'1',amount:'',advisor:'auto',email:'reserve-test@example.com',send_receipt_email:'1'}).toString()},{});
 assert.equal(post.statusCode,400);assert.equal(calls,0);
});
