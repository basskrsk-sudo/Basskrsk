#!/usr/bin/env node
"use strict";
/*
HVOSTMARKET: emergency checkout v2 (Yandex Cloud Functions, Node.js 22).
Supersedes static reusable invoice generator. No production server changes.
DEPLOYMENT (pilot only):
  1. node scripts/build-emergency-payment.cjs --self-test
  2. In a PRIVATE local folder, run --snapshot > catalog.json while main site is up.
     Review points/variants, packaging prices, and VAT/receipt settings. Refresh
     at every assortment/price change and at least every 14 days. No stock promise.
  3. Copy this script as index.js beside catalog.json, zip both files.
     Create PRIVATE Node.js 22 function, entrypoint index.handler, 256 MB,
     timeout 20s, no provisioned instances. Keep secrets in function environment
     (or Lockbox if its separate tariff is accepted), never in this public repo.
     Set YOOKASSA_SHOP_ID, YOOKASSA_SECRET_KEY, EMERGENCY_SIGNING_KEY
     (32+ random bytes encoded hex), EMERGENCY_BASE_URL=https://pay.хвостмаркет.рф
     (or pilot gateway HTTPS URL), EMERGENCY_EXPECT_TEST=1 for TEST shop,
     EMERGENCY_ENABLED=1 only for deliberate testing. Use 0 for disabled.
     No paid VPC/NAT/storage or separate server required. Test egress to API.
  4. --gateway FUNCTION_ID INVOKER_SERVICE_ACCOUNT_ID > gateway.json
     Create API Gateway from spec; service account must have functions.functionInvoker
     on the private function. Attach only pay subdomain using CNAME and TLS certificate.
     No main-domain DNS modification. Do not expose function publicly.
     Free quotas are not a hard cost cap; review billing/abuse controls before launch.
  5. Real controlled payment + receipt + refund + retry + QR + status tests.
     Only then use live store with EMERGENCY_EXPECT_TEST=0 and live credentials.
     Confirm receipt VAT=1, commodity/full_payment matches current store
     and applicable requirements. Check merchant settings/receipt delivery.
     The main store's webhook may respond 404 for these payments; source and
     emergency_order are deliberately separate from order_code. Do not switch
     or overwrite existing webhook configuration. Reconcile independently.
     Manual emergency QR /point/{pointId} on each stand; automatic failover
     for old QR codes is NOT implemented. /p/{pointId}/{productId} preselects
     product (variant must be checked). No discount, loyalty, stock reservation
     or automatic partner attribution; record physical pickup before handing out goods.
  6. After outage, disable new payments (EMERGENCY_ENABLED=0); leave status
     route working. --export START_ISO END_ISO uses merchant credentials in
     environment and lists paid emergency payments without customer PII.
     Verify refunds, receipts, and use payment_id as unique reconciliation key.
     No automatic stock deduction/reward accrual/import in this pilot.
     Retain old signing key through all in-flight payment checks.
Sources: https://yandex.cloud/ru/docs/api-gateway/concepts/extensions/cloud-functions
 https://yandex.cloud/ru/docs/functions/pricing
 https://yookassa.ru/developers/payment-acceptance/getting-started/payment-process
*/
function fail(message) { throw new Error(message); }

function money(value) {
  const s=String(value).trim().replace(",",".");
  if(!/^\d{1,5}(?:\.\d{1,2})?$/.test(s)) fail("Введите корректную сумму.");
  const parts=s.split(".");
  return Number(parts[0])*100+Number((parts[1]||"").padEnd(2,"0"));
}

function rub(cents){return (cents/100).toFixed(2);}

function makeSnapshot(points,products,createdAt){
  const validId=s=>/^[A-Za-z0-9_-]{1,80}$/.test(s);
  const title=s=>typeof s==="string"&&s.trim().length>0&&s.length<=128;
  if(!Array.isArray(points)||!Array.isArray(products)||!Number.isFinite(Date.parse(createdAt))) fail("Invalid catalog response");
  const pp=points.filter(p=>p.active!==false&&p.active!==0&&!p.is_hub).map(p=>({id:String(p.id),name:String(p.name||"").trim(),address:String(p.addr||"").slice(0,200)}));
  const vv=[];
  for(const p of products){
    if(p.active===false||p.active===0||p.archived_at)continue;
    for(const v of p.variants||[]){
      if(v.active===false||v.active===0)continue;
      const name=[p.name,v.weight].filter(Boolean).join(" ").trim();
      if(!Number.isSafeInteger(v.price)||v.price<=0||v.price>20000||!title(name))fail("Invalid price or receipt name");
      vv.push({id:String(v.id),productId:String(p.id),slug:String(p.slug||p.id),name,price:v.price*100});
    }
  }
  if(!pp.length||!vv.length||pp.length>10000||vv.length>1000||pp.some(p=>!validId(p.id)||!title(p.name))||vv.some(v=>!validId(v.id)||!validId(v.productId))||new Set(pp.map(p=>p.id)).size!==pp.length||new Set(vv.map(v=>v.id)).size!==vv.length)fail("Invalid or duplicate catalog IDs");
  return {createdAt,points:pp,variants:vv};
}

function attachAdvisors(point,preview){
  if(String(preview.point?.id)!==point.id||!Array.isArray(preview.partners))fail("Invalid advisor snapshot");
  point.partners=preview.partners.map(p=>({id:String(p.id),name:String(p.full_name||"").trim()}));
  if(point.partners.some(p=>!/^\d+$/.test(p.id)||!p.name||p.name.length>128)||new Set(point.partners.map(p=>p.id)).size!==point.partners.length)fail("Invalid advisors");
  point.defaultPartner=preview.default_partner_id==null?null:String(preview.default_partner_id);
  if(point.defaultPartner&&!point.partners.some(p=>p.id===point.defaultPartner))fail("Invalid default advisor");
  point.defaultSource=preview.default_source||null;
}
// CLI collection only. Reuse existing compact public APIs; do not collect
// stock for every point, sales/review aggregates or full QR product previews.
// Keep the advisor reads sequential so a larger network does not create a
// concurrent request burst against SQLite. No fallback to heavy endpoints.
// Fixed diagnostic labels; never include URL paths with point IDs, response
// bodies, headers, product names, partner names or arbitrary exception text.
class SnapshotCollectionError extends Error{
  constructor(stage,reason,message){
    super(message);this.stage=stage;this.reason=reason;
  }
}
function snapshotError(stage,reason,message){
  return new SnapshotCollectionError(stage,reason,message);
}
function transportReason(error){
  if(error?.name==="TimeoutError"||error?.name==="AbortError")return "timeout";
  return "transport";
}
function snapshotDiagnostic(error){
  const stages=["points","products","advisors","catalog","validation"];
  const reasons=/^(?:http_[1-5][0-9]{2}|timeout|transport|response_size|json|invalid_shape|invalid_values|unexpected)$/;
  return error instanceof SnapshotCollectionError&&stages.includes(error.stage)&&reasons.test(error.reason)?
    "Catalog diagnostic: "+error.stage+" "+error.reason:"Catalog diagnostic: catalog unexpected";
}
async function collectSnapshot({fetchImpl=fetch,now=Date.now}={}){
  const origin="https://хвостмаркет.рф";
  const get=async(stage,path)=>{
    let r;
    try{
      r=await fetchImpl(origin+path,{
        method:"GET",signal:AbortSignal.timeout(10000),redirect:"error",cache:"no-store",
        headers:{Accept:"application/json"}
      });
    }catch(error){throw snapshotError(stage,transportReason(error),"Catalog transport failed");}
    if(!r.ok){
      const code=Number.isInteger(r.status)&&r.status>=100&&r.status<=599?r.status:null;
      throw snapshotError(stage,code===null?"unexpected":"http_"+code,code===null?"Site HTTP error":"Site HTTP "+code);
    }
    if(!r.body||Number(r.headers.get("content-length")||0)>CATALOG_MAX_BYTES)throw snapshotError(stage,"response_size","Catalog response too large or missing");
    let size=0;const chunks=[];
    try{
      for await(const chunk of r.body){
        size+=chunk.byteLength;
        if(size>CATALOG_MAX_BYTES)throw snapshotError(stage,"response_size","Catalog response too large");
        chunks.push(Buffer.from(chunk));
      }
    }catch(error){
      if(error instanceof SnapshotCollectionError)throw error;
      throw snapshotError(stage,transportReason(error),"Catalog transport failed");
    }
    try{return JSON.parse(Buffer.concat(chunks).toString("utf8"));}
    catch{throw snapshotError(stage,"json","Invalid catalog JSON");}
  };
  // Only these two small requests can overlap; advisor requests are serial.
  const [p,v]=await Promise.all([
    get("points","/api/points?view=storefront"),get("products","/api/products/directory")
  ]);
  if(!Array.isArray(p?.points))throw snapshotError("points","invalid_shape","Invalid catalog response");
  if(!Array.isArray(v?.products))throw snapshotError("products","invalid_shape","Invalid catalog response");
  let out;
  try{out=makeSnapshot(p.points,v.products,new Date(now()).toISOString());}
  catch{throw snapshotError("catalog","invalid_values","Invalid catalog values");}
  for(const point of out.points){
    const choices=await get("advisors","/api/points/"+encodeURIComponent(point.id)+"/partners");
    if(!choices||typeof choices!=="object"||Array.isArray(choices)||
      !Object.hasOwn(choices,"default_partner_id")||!Object.hasOwn(choices,"default_source"))throw snapshotError("advisors","invalid_shape","Invalid advisor snapshot");
    // This is the same public choice/default implementation as QR preview.
    try{attachAdvisors(point,{...choices,point:{id:point.id}});}
    catch{throw snapshotError("advisors","invalid_values","Invalid advisor snapshot");}
  }
  out.createdAt=new Date(now()).toISOString();
  try{validateRemoteCatalog(out,now());}
  catch{throw snapshotError("validation","invalid_values","Invalid catalog snapshot");}
  if(Buffer.byteLength(JSON.stringify(out,null,2))+1>CATALOG_MAX_BYTES)throw snapshotError("validation","response_size","Snapshot too large");
  return out;
}

function resolveAdvisor(point,selection){
  if(selection==="self")return {id:null,source:"self"};
  if(selection&&selection!=="auto"){
    if(!(point.partners||[]).some(p=>p.id===selection))fail("Грумер не работает на этой точке.");
    return {id:selection,source:"selected"};
  }
  if(point.defaultPartner)return {id:point.defaultPartner,source:point.defaultSource||"auto"};
  if((point.partners||[]).length)fail("Выберите грумера или «Выбрал всё сам».");
  return {id:null,source:"none"};
}
const COMPANY_EMAIL="XBOCTMAPKET@yandex.ru";
function validReceiptEmail(email){
  return typeof email==="string"&&email.length<=254&&!/[\u0000-\u001f\u007f]/.test(email)&&/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email);
}
function priceCart(catalog,pointId,lines,amount,email,selection,phone){
  const point=catalog.points.find(p=>p.id===pointId);
  if(!point)fail("Выберите действующую точку.");
  if(!Array.isArray(lines)||lines.length<1||lines.length>5)fail("Выберите от одного до пяти разных товаров.");
  const items=[],seen=new Set();
  for(const line of lines){
    const v=catalog.variants.find(x=>x.id===line.id);
    const qty=Number(line.qty);
    if(!v||!Number.isSafeInteger(qty)||qty<1||qty>20||seen.has(v.id))fail("Проверьте товары и количество. Один товар выбирайте только один раз.");
    seen.add(v.id);items.push({...v,qty});
  }
  const total=items.reduce((sum,v)=>sum+v.price*v.qty,0);
  if(total<100||total>2000000)fail("Сумма вне разрешённого диапазона: 1–20 000 ₽.");
  if(amount!=null&&amount!==""&&money(amount)!==total)fail("Сумма не совпадает с резервным каталогом. Проверьте цену и количество; при расхождении обратитесь к сотруднику.");
  if(phone!==undefined){
    if(email!==undefined||typeof phone!=="string"||!/^79\d{9}$/.test(phone))fail("Укажите действующий российский мобильный телефон для кассового чека.");
  }else if(!validReceiptEmail(email))fail("Укажите email для кассового чека.");
  return {point,items,total,email,...(phone===undefined?{}:{phone}),advisor:resolveAdvisor(point,selection)};
}

function paymentPayload(cart,code,returnUrl,version){
  const encoded=cart.items.map(v=>[v.id,v.qty,v.price]);
  const items=JSON.stringify(encoded);
  if(items.length>512)fail("Слишком много данных о товарах.");
  return {amount:{value:rub(cart.total),currency:"RUB"},capture:true,description:("Резерв ХвостМаркет "+code+" "+cart.point.name).slice(0,128),
    confirmation:{type:"redirect",return_url:returnUrl,enforce:true},
    metadata:{source:"hvostmarket_emergency_v2",emergency_order:code,point_id:cart.point.id,partner_id:cart.advisor.id||'',advisor_source:cart.advisor.source,items,catalog_version:version},
    receipt:{customer:cart.phone?{phone:cart.phone}:{email:cart.email},items:cart.items.map(v=>({description:v.name,quantity:String(v.qty)+".000",amount:{value:rub(v.price),currency:"RUB"},vat_code:1,payment_subject:"commodity",payment_mode:"full_payment"}))}};
}

function isMatchingPayment(p,code,cents,test){
  return !!p&&p.metadata?.source==="hvostmarket_emergency_v2"&&p.metadata.emergency_order===code&&p.amount?.currency==="RUB"&&p.amount.value===rub(cents)&&p.test===test;
}

function coreTests(){
  let n=0;const check=x=>{if(!x)throw Error("Test "+(n+1)+" failed");n++;};
  const rejects=f=>{try{f();return false;}catch{return true;}};
  const c=makeSnapshot([{id:"a",name:"Салон",active:1},{id:"b",name:"Склад",is_hub:1}],[{id:1,name:"Лёгкое",variants:[{id:10,weight:"50 г",price:250,active:1},{id:11,weight:"30 г",price:100,active:0}]},{id:2,name:"Сердце",variants:[{id:20,weight:"50 г",price:360}]}],"2026-12-05T00:00:00Z");
  const l=[{id:"10",qty:"2"},{id:"20",qty:"1"}],email="buyer@example.com";
  const cart=priceCart(c,"a",l,"860",email);
  check(priceCart(c,"a",l,"",email).total===86000);
  check(c.variants[0].slug==='1');
  attachAdvisors(c.points[0],{point:{id:"a"},partners:[{id:7,full_name:"Грумер"}],default_partner_id:7,default_source:"auto_single"});
  check(resolveAdvisor(c.points[0],"auto").id==="7");
  check(resolveAdvisor(c.points[0],"self").id===null);
  check(rejects(()=>resolveAdvisor(c.points[0],"8")));
  check(paymentPayload(priceCart(c,"a",l,"",email,"auto"),"EM-abc","https://example.com/return","v1").metadata.partner_id==="7");
  const p=paymentPayload(cart,"EM-abc","https://example.com/return","v1");
  check(c.points.length===1);check(c.variants.length===2);check(cart.total===86000);
  check(money("250,50")===25050);check(rub(25050)==="250.50");
  check(p.amount.value==="860.00");check(p.receipt.items.length===2);
  check(p.receipt.items[0].quantity==="2.000"&&p.receipt.items[0].amount.value==="250.00");
  check(p.receipt.items[0].description==="Лёгкое 50 г");
  check(p.receipt.items[0].vat_code===1&&p.receipt.items[0].payment_subject==="commodity");
  check(p.metadata.point_id==="a");check(JSON.parse(p.metadata.items)[1][0]==="20");
  check(!JSON.stringify(p.metadata).includes(email));
  check(rejects(()=>priceCart(c,"a",l,"1",email)));
  check(rejects(()=>priceCart(c,"b",l,"860",email)));
  check(rejects(()=>priceCart(c,"a",[{id:"11",qty:1}],"100",email)));
  check(rejects(()=>priceCart(c,"a",[{id:"10",qty:0}],"0",email)));
  check(rejects(()=>priceCart(c,"a",[{id:"10",qty:1},{id:"10",qty:1}],"500",email)));
  check(rejects(()=>priceCart(c,"a",l,"860","bad")));
  check(rejects(()=>priceCart(c,"a",[],"0",email)));
  check(rejects(()=>money("1e3")));check(rejects(()=>money("-1")));
  check(isMatchingPayment({...p,test:true},"EM-abc",86000,true));
  check(!isMatchingPayment({...p,test:true},"EM-abc",86000,false));
  check(!isMatchingPayment({...p,test:true},"EM-other",86000,true));
  check(!isMatchingPayment({...p,test:true},"EM-abc",1,true));
  return n;
}

const crypto=require("node:crypto");
const fs=require("node:fs");
const pathModule=require("node:path");
const API="https://api.yookassa.ru/v3";
const SOURCE="hvostmarket_emergency_v2";
const esc=s=>String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const hidden=(name,value)=>'<input type="hidden" name="'+esc(name)+'" value="'+esc(value)+'">';
const html=(title,body)=>'<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>ХвостМаркет — '+esc(title)+'</title><style>body{font:16px system-ui;max-width:560px;margin:24px auto;padding:0 16px;color:#18392c;background:#fafbf8}label{display:block;margin:12px 0 4px}select,input,button{box-sizing:border-box;font:inherit;width:100%;padding:12px;border:1px solid #80968b;border-radius:8px;background:white}button{background:#1c3a2f;color:white;margin-top:16px}fieldset{border:1px solid #cbd8cf;border-radius:10px;margin:12px 0}a{color:#1c3a2f}small{display:block;margin:12px 0}#receipt-by-email{width:auto;height:20px;vertical-align:middle;margin:12px 8px 12px 0;accent-color:#1c3a2f}label[for="receipt-by-email"]{display:inline;cursor:pointer}[hidden]{display:none!important}.reserve-cart-total{font-weight:700;font-size:1.3rem;margin:16px 0}.reserve-cart-action{margin-top:8px;background:transparent;color:#1c3a2f}.reserve-cart-qty{display:grid;grid-template-columns:1fr 112px;align-items:center;gap:12px}.reserve-cart-qty label{margin:0}.reserve-cart-qty input{margin:0}#receipt-by-email:not(:checked)~.receipt-email,#receipt-by-email:checked~.receipt-phone{display:none}</style><style>'+ "/* hm-checkout-progress-v1: offline-safe presentation only */\n.hm-checkout-progress{box-sizing:border-box;margin:0 0 16px;padding:12px 8px;background:#f4f8f4;border:1px solid #d5e4d8;border-radius:12px;color:#0a4a38;text-align:center;min-width:0}\n.hm-checkout-caption{font-size:13px;font-weight:750;line-height:1.35;margin:0 0 10px}\n.hm-checkout-progress .hm-checkout-list{list-style:none;padding:0;margin:0;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:2px}\n.hm-checkout-progress .hm-checkout-list li{position:relative;display:flex;flex-direction:column;align-items:center;gap:5px;min-width:0;margin:0;padding:0;font-size:clamp(10px,2.9vw,13px);line-height:1.25;color:#51675c;overflow-wrap:anywhere}\n.hm-checkout-list li:not(:last-child)::after{content:\"\";position:absolute;top:14px;left:calc(50% + 17px);width:calc(100% - 32px);height:2px;background:#ccd9cf;border-radius:2px}\n.hm-checkout-progress .hm-checkout-dot{position:relative;z-index:1;display:grid;place-items:center;box-sizing:border-box;width:30px;height:30px;border:1px solid #91a99a;border-radius:50%;background:#fff;color:#345a48;font:700 14px/1 system-ui,sans-serif}\n.hm-checkout-list li.hm-step-done .hm-checkout-dot,.hm-checkout-list li.hm-step-current .hm-checkout-dot{background:#0a4a38;border-color:#0a4a38;color:#fff}\n.hm-checkout-list li.hm-step-done::after{background:#0a4a38}\n.hm-checkout-list li.hm-step-current .hm-checkout-dot{outline:2px solid #b8d5c1;outline-offset:2px}\n.hm-checkout-list li.hm-step-current,.hm-checkout-list li.hm-step-done{color:#0a4a38;font-weight:700}\n.hm-checkout-list li.hm-step-await .hm-checkout-dot{border:2px dashed #9b6b22;color:#754d14;background:#fff8e9}\n.hm-checkout-progress[data-hm-stage=\"failed\"] .hm-step-current .hm-checkout-dot{background:#895023;border-color:#895023;outline-color:#e4c6a9}\n.hm-checkout-progress[data-hm-stage=\"paid\"]{background:#e8f4eb}\n.hm-checkout-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}\n.hm-checkout-steps[data-hm-current]>.hm-checkout-progress{display:none}\n.hm-checkout-steps[data-hm-current=\"form\"]>.hm-checkout-progress[data-hm-stage=\"form\"],.hm-checkout-steps[data-hm-current=\"pay\"]>.hm-checkout-progress[data-hm-stage=\"pay\"],.hm-checkout-steps[data-hm-current=\"check\"]>.hm-checkout-progress[data-hm-stage=\"check\"],.hm-checkout-steps[data-hm-current=\"paid\"]>.hm-checkout-progress[data-hm-stage=\"paid\"],.hm-checkout-steps[data-hm-current=\"failed\"]>.hm-checkout-progress[data-hm-stage=\"failed\"],.hm-checkout-steps[data-hm-current=\"unknown\"]>.hm-checkout-progress[data-hm-stage=\"unknown\"],.hm-checkout-steps[data-hm-current=\"testpaid\"]>.hm-checkout-progress[data-hm-stage=\"testpaid\"],.hm-checkout-steps[data-hm-current=\"refunded\"]>.hm-checkout-progress[data-hm-stage=\"refunded\"]{display:block}\n.hm-checkout-steps[data-hm-current=\"hidden\"]{display:none}\n" +'</style></head><body><h1>ХвостМаркет</h1><h2>'+esc(title)+'</h2>'+body+'</body></html>';
const respond=(statusCode,body,extra={})=>({statusCode,isBase64Encoded:false,headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store, private","X-Content-Type-Options":"nosniff","Referrer-Policy":"strict-origin","Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://yookassa.ru https://*.yookassa.ru https://yoomoney.ru https://*.yoomoney.ru; base-uri 'none'; frame-ancestors 'none'",...extra},body});
function paymentCredentials(env=process.env){
  function read(names){
    const values=[...new Set(names.map(k=>env[k]).filter(v=>v!==undefined&&v!==""))];
    if(values.length!==1||typeof values[0]!=="string"||values[0].trim()!==values[0])fail("Missing or conflicting payment configuration");
    return values[0];
  }
  return {shop:read(["YOOKASSA_SHOP_ID","YUKASSA_SHOP_ID","EMERGENCY_SHOP_ID"]),secret:read(["YOOKASSA_SECRET_KEY","YUKASSA_SECRET_KEY","EMERGENCY_SECRET_KEY"])};
}
function config(env=process.env){
  const origin=new URL(env.EMERGENCY_BASE_URL||"");
  const credentials=paymentCredentials(env);
  if(origin.protocol!=="https:"||origin.username||origin.password||origin.pathname!=="/"||origin.search||origin.hash||!/^[0-9a-f]{64,}$/i.test(env.EMERGENCY_SIGNING_KEY||"")||!["0","1"].includes(env.EMERGENCY_EXPECT_TEST))fail("Incomplete deployment configuration");
  const manualReceiptEmail=env.RESERVE_RECEIPT_MANUAL_ENABLED==="1"?env.RESERVE_RECEIPT_ARCHIVE_EMAIL:undefined;
  if(env.RESERVE_RECEIPT_MANUAL_ENABLED==="1"&&(!validReceiptEmail(manualReceiptEmail)||env.RESERVE_RECEIPT_PHONE_ENABLED==="1"||env.RESERVE_NOTIFICATION_OUTBOX!=="1"||!maxNotificationConfig(env)?.privateIdentity))fail("Manual receipt settings incomplete");
  if(manualReceiptEmail&&env.EMERGENCY_EXPECT_TEST==="0"&&manualReceiptEmail!==COMPANY_EMAIL)fail("Unexpected merchant receipt inbox");
  const contactPhoneRequired=env.RESERVE_CONTACT_PHONE_REQUIRED==="1";
  if(contactPhoneRequired&&(!manualReceiptEmail||env.RESERVE_NOTIFICATION_OUTBOX!=="1"||!maxNotificationConfig(env)?.privateIdentity))fail("Support contact configuration incomplete");
  return {origin:origin.origin,key:env.EMERGENCY_SIGNING_KEY,...credentials,manualReceiptEmail,contactPhoneRequired,test:env.EMERGENCY_EXPECT_TEST==="1",enabled:env.EMERGENCY_ENABLED==="1",phoneReceiptEnabled:env.RESERVE_RECEIPT_PHONE_ENABLED==="1",qrScannerEnabled:env.RESERVE_QR_SCANNER_ENABLED==="1",qrScannerPreview:env.RESERVE_QR_SCANNER_PREVIEW==="1",compactReceiptPreview:env.RESERVE_QR_COMPACT_PREVIEW==="1"};
}
function sign(c,obj){
  const data=Buffer.from(JSON.stringify(obj)).toString("base64url");
  return data+"."+crypto.createHmac("sha256",c.key).update(data).digest("base64url");
}
function verify(c,token,kind,maxAge){
  if(typeof token!=="string"||token.length>2048||!/^[\w-]+\.[\w-]{43}$/.test(token))fail("Некорректная сессия оплаты.");
  const [data,mac]=token.split(".");
  const expected=crypto.createHmac("sha256",c.key).update(data).digest();
  const actual=Buffer.from(mac,"base64url");
  if(actual.length!==expected.length||!crypto.timingSafeEqual(actual,expected))fail("Некорректная сессия оплаты.");
  const obj=JSON.parse(Buffer.from(data,"base64url").toString("utf8"));
  if(obj.kind!==kind||!Number.isSafeInteger(obj.iat)||Date.now()-obj.iat>maxAge||obj.iat>Date.now()+60000||!/^[a-f0-9]{32}$/.test(obj.nonce||""))fail("Сессия истекла. Если оплата начата, не платите повторно; обратитесь к сотруднику.");
  return obj;
}
// Remote catalog heartbeat renews freshness, not the signed content version.
const CATALOG_BUCKET="hvostmarket-reserve-catalog-b1ga2ubagm7oghmjb5i1";
const CATALOG_MAX_BYTES=2*1024*1024;
function catalogVersion(cat){
  const value=process.env.RESERVE_CATALOG_BUCKET===CATALOG_BUCKET?{points:cat.points,variants:cat.variants}:cat;
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0,24);
}
function validateRemoteCatalog(cat,now=Date.now()){
  const invalid=()=>fail("Некорректный резервный каталог.");
  const text=(v,max)=>typeof v==="string"&&v.trim().length>0&&v.length<=max;
  const id=v=>typeof v==="string"&&/^[A-Za-z0-9_-]{1,80}$/.test(v);
  const slug=v=>text(v,128)&&v!=="."&&v!==".."&&!/[\s/\\?#%\u0000-\u001f\u007f]/u.test(v);
  const only=(o,keys)=>o&&typeof o==="object"&&!Array.isArray(o)&&Object.keys(o).every(k=>keys.includes(k));
  if(!only(cat,["createdAt","points","variants"])||typeof cat.createdAt!=="string")invalid();
  const age=now-Date.parse(cat.createdAt);
  if(!Number.isFinite(age)||age< -60000||age>14*86400000||!Array.isArray(cat.points)||!cat.points.length||cat.points.length>10000||!Array.isArray(cat.variants)||!cat.variants.length||cat.variants.length>1000)invalid();
  const pointIds=new Set(),variantIds=new Set(),aliases=new Map();
  for(const p of cat.points){
    if(!only(p,["id","name","address","partners","defaultPartner","defaultSource"])||!id(p.id)||pointIds.has(p.id)||!text(p.name,128)||typeof p.address!=="string"||p.address.length>200||!Array.isArray(p.partners)||p.partners.length>1000)invalid();
    pointIds.add(p.id);
    const partners=new Set();
    for(const a of p.partners){
      if(!only(a,["id","name"])||typeof a.id!=="string"||!/^\d{1,20}$/.test(a.id)||partners.has(a.id)||!text(a.name,128))invalid();
      partners.add(a.id);
    }
    if(p.defaultPartner===null){
      if(p.defaultSource!==null)invalid();
    }else if(!partners.has(p.defaultPartner)||!["auto_single","auto_owner_link","auto_owner_phone"].includes(p.defaultSource))invalid();
  }
  for(const v of cat.variants){
    if(!only(v,["id","productId","slug","name","price"])||!id(v.id)||variantIds.has(v.id)||!id(v.productId)||!slug(v.slug)||!text(v.name,128)||!Number.isSafeInteger(v.price)||v.price<100||v.price>2000000)invalid();
    variantIds.add(v.id);
    for(const alias of [v.productId,v.slug]){
      if(aliases.has(alias)&&aliases.get(alias)!==v.productId)invalid();
      aliases.set(alias,v.productId);
    }
  }
  return cat;
}
let remoteCache=null;
async function resolveCatalog(context,force=false){
  if(!process.env.RESERVE_CATALOG_BUCKET)return currentCatalog();
  const unavailable=()=>Object.assign(new Error("Резервный каталог временно недоступен. Обратитесь к сотруднику."),{code:"RESERVE_CATALOG_UNAVAILABLE"});
  try{
    if(process.env.RESERVE_CATALOG_BUCKET!==CATALOG_BUCKET)throw unavailable();
    const token=context?.token?.access_token;
    if(typeof token!=="string"||!token||/[\r\n]/.test(token))throw unavailable();
    if(!force&&remoteCache&&Date.now()-remoteCache.loadedAt<30000)return validateRemoteCatalog(remoteCache.cat);
    const response=await fetch("https://storage.yandexcloud.net/"+CATALOG_BUCKET+"/catalog.json",{
      headers:{Authorization:"Bearer "+token,Accept:"application/json"},redirect:"error",cache:"no-store",signal:AbortSignal.timeout(3000)
    });
    if(!response.ok||Number(response.headers.get("content-length")||0)>CATALOG_MAX_BYTES||!response.body)throw unavailable();
    let size=0;const chunks=[];
    for await(const chunk of response.body){
      size+=chunk.byteLength;
      if(size>CATALOG_MAX_BYTES)throw unavailable();
      chunks.push(Buffer.from(chunk));
    }
    const cat=validateRemoteCatalog(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if(remoteCache&&Date.parse(cat.createdAt)<Date.parse(remoteCache.cat.createdAt))throw unavailable();
    remoteCache={cat,loadedAt:Date.now()};
    return cat;
  }catch{throw unavailable();}
}
function currentCatalog(){
  const cat=JSON.parse(fs.readFileSync(require("node:path").join(__dirname,"catalog.json"),"utf8"));
  const age=Date.now()-Date.parse(cat.createdAt);
  if(!Number.isFinite(age)||age< -60000||age>14*86400000||!Array.isArray(cat.points)||!cat.points.length||!Array.isArray(cat.variants)||!cat.variants.length)fail("Резервный каталог требует обновления. Обратитесь к сотруднику.");
  return cat;
}
const cookieName=n=>"ep_"+n;
const codeFor=n=>"EM-"+n;
function header(event,name){
  return Object.entries(event.headers||{}).find(([k])=>k.toLowerCase()===name.toLowerCase())?.[1]||"";
}
// A native same-origin form is permitted. Some in-app browsers and old
// cached forms omit Origin or serialize it as null. In that case require
// browser-controlled same-origin navigation metadata. Never accept a foreign
// Origin, even if other headers claim same-origin. The signed attempt,
// exact media type, catalog and provider idempotency checks remain mandatory.
// The existing Yandex gateway has two HTTPS entry points. Only its exact
// assigned technical hostname may bypass a DNS incident; never trust a
// forwarded host, a supplied return URL, or a wildcard cloud hostname.
const CANONICAL_CHECKOUT_ORIGIN=new URL("https://pay.хвостмаркет.рф").origin;
const DIRECT_CHECKOUT_ORIGIN="https://d5d5naouddt051botnm9.kocrdvxt.apigw.yandexcloud.net";
function checkoutOriginForRequest(event,c){
  const host=header(event,"host");
  // Private invocations and unit fixtures may omit Host. Real API Gateway
  // requests carry the hostname that the user actually visited.
  if(host==="")return c.origin;
  if(typeof host!=="string")return null;
  const actual=host.toLowerCase(),canonical=new URL(c.origin);
  const directHost=new URL(DIRECT_CHECKOUT_ORIGIN).host;
  if(c.origin===CANONICAL_CHECKOUT_ORIGIN&&
     [directHost,directHost+":443"].includes(actual))return DIRECT_CHECKOUT_ORIGIN;
  if(actual===canonical.host||
     (canonical.protocol==="https:"&&!canonical.port&&actual===canonical.hostname+":443"))return c.origin;
  return null;
}
function checkoutPostAllowed(event,c,checkoutOrigin=checkoutOriginForRequest(event,c)){
  if(!checkoutOrigin||header(event,"content-type").split(";")[0].trim().toLowerCase()!=="application/x-www-form-urlencoded")return false;
  const origin=header(event,"origin"),site=header(event,"sec-fetch-site");
  if(site&&site!=="same-origin")return false;
  if(origin===checkoutOrigin)return true;
  return (origin===""||origin==="null")&&site==="same-origin"&&
    header(event,"sec-fetch-mode")==="navigate"&&header(event,"sec-fetch-dest")==="document";
}
function cookie(event,name){
  for(const pair of header(event,"cookie").split(";")){
    const i=pair.indexOf("=");
    if(i>0&&pair.slice(0,i).trim()===name)return pair.slice(i+1).trim();
  }
  return "";
}
// Notification transport only. Durable deduplication belongs to the reserve outbox.
function privateNotice(kind,order){return kind==="receipt"||Object.hasOwn(order??{},"contactPhone");}
function notificationText(kind,order){
  if(kind==="receipt"){
    const state={succeeded:"зарегистрирован",pending:"ожидает регистрации",canceled:"ошибка регистрации"}[order.receiptRegistration]||"проверьте в ЮKassa";
    return [(order.test===true?"ТЕСТ — ":"")+"📩 Клиент запросил чек | Резерв","Заказ: "+order.code,"ID платежа ЮKassa: "+order.paymentId,"Точка: "+order.point,"Сумма: "+order.amount+" ₽","Email клиента: "+(order.email||"не сохранён — уточните у покупателя"),"Кассовый чек: "+state,order.email?"Откройте платёж в ЮKassa, проверьте актуальный статус и отправьте зарегистрированный чек на этот адрес с почты ХвостМаркет ("+COMPANY_EMAIL+"). Не формируйте повторный чек.":"Откройте платёж в ЮKassa, проверьте регистрацию чека и уточните адрес у покупателя. Служебный email в ЮKassa не является email покупателя. Не отправляйте чек на непроверенный адрес и не формируйте повторный чек.",order.retry===true?"Повторная доставка задачи: проверьте, не отправляли ли уже чек.":"",order.test===true?"Тестовая задача — не отправляйте письмо.":""].filter(Boolean).join("\n").slice(0,3900);
  }
  const title=kind==="paid"?"🟢 Успешная продажа | Резерв":"🟡 Попытка покупки | Резерв";
  return [(order.test===true?"ТЕСТ — ":"")+title,"Точка: "+order.point,"Грумер: "+(order.advisor||"Не назначен"),"Товары: "+order.items,"Сумма: "+order.amount+" ₽","Заказ: "+order.code,...(kind==="attempt"&&Object.hasOwn(order,"contactPhone")?["Телефон для связи: "+(order.contactPhone||"срок хранения истёк"),"При необходимости уточните статус этого заказа перед обращением к клиенту."]:[]),"Yandex Cloud",order.retry===true?"Повторное уведомление: статус на момент события; проверьте актуальные данные.":"",order.test===true?"Проверка уведомлений. Не является реальной продажей.":kind==="paid"?"Ожидает восстановления учёта":""].filter(Boolean).join("\n").slice(0,3900);
}
async function sendReserveTelegramNotification(kind,order,env=process.env,transport=fetch){
  if(privateNotice(kind,order))return false; // Private contacts never go to Telegram/groups.
  const token=env.EMERGENCY_TELEGRAM_BOT_TOKEN,chat=env.EMERGENCY_TELEGRAM_CHAT_ID;
  if(!token||!chat)return false;
  if(!/^\d+:[A-Za-z0-9_-]+$/.test(token)||! /^-?\d+$/.test(chat))return false;
  try{
    const res=await transport("https://api.telegram.org/bot"+token+"/sendMessage",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({chat_id:chat,text:notificationText(kind,order)}),signal:AbortSignal.timeout(2500),redirect:"error"});
    return res.ok&&(await res.json()).ok===true;
  }catch{return false;}
}
// An optional independent operator chat in MAX. No caller-supplied recipient,
// no redirects or insecure TLS, no payment data beyond the existing notice.
// Large numeric IDs that JS cannot represent exactly must fail closed.
const MAX_RESERVE_API="https://platform-api2.max.ru";
function maxNotificationConfig(env=process.env){
  const token=env.EMERGENCY_MAX_BOT_TOKEN,chat=env.EMERGENCY_MAX_CHAT_ID;
  if(typeof token!=="string"||! /^[!-~]{1,512}$/.test(token)||/^\*+$/.test(token)||
     typeof chat!=="string"||! /^-?[1-9]\d{0,15}$/.test(chat)||
     !Number.isSafeInteger(Number(chat)))return null;
  const user=env.EMERGENCY_MAX_PRIVATE_USER_ID,bot=env.EMERGENCY_MAX_PRIVATE_BOT_ID;
  if(user!==undefined||bot!==undefined){
    const positive=v=>typeof v==="string"&&/^[1-9]\d{0,15}$/.test(v)&&Number.isSafeInteger(Number(v));
    if(!positive(user)||!positive(bot)||user===bot)return null;
    return {token,chat,privateIdentity:{user,bot}};
  }
  return {token,chat};
}
function maxChatMatches(value,chat){
  return (typeof value==="string"||Number.isSafeInteger(value))&&String(value)===chat;
}
async function verifyPrivateMaxIdentity(c,transport=fetch){
  if(!c?.privateIdentity)return false;
  try{
    const read=async path=>{
      const reply=await transport(MAX_RESERVE_API+path,{method:"GET",headers:{Authorization:c.token,Accept:"application/json"},signal:AbortSignal.timeout(2500),redirect:"error"});
      if(!reply.ok)throw Error("MAX identity unavailable");
      return reply.json();
    };
    const [bot,chat]=await Promise.all([read("/me"),read("/chats/"+encodeURIComponent(c.chat))]);
    return bot?.is_bot===true&&maxChatMatches(bot.user_id,c.privateIdentity.bot)&&
      chat?.type==="dialog"&&chat.status==="active"&&maxChatMatches(chat.chat_id,c.chat)&&
      chat.dialog_with_user?.is_bot===false&&maxChatMatches(chat.dialog_with_user.user_id,c.privateIdentity.user);
  }catch{return false;}
}
async function sendReserveMaxNotification(kind,order,env=process.env,transport=fetch){
  const c=maxNotificationConfig(env);
  if(!c||(privateNotice(kind,order)&&!c.privateIdentity))return false;
  try{
    if(c.privateIdentity&&!await verifyPrivateMaxIdentity(c,transport))return false;
    const res=await transport(MAX_RESERVE_API+"/messages?chat_id="+encodeURIComponent(c.chat),
      {method:"POST",headers:{Authorization:c.token,"Content-Type":"application/json"},
       body:JSON.stringify({text:notificationText(kind,order)}),
       signal:AbortSignal.timeout(2500),redirect:"error"});
    if(!res.ok)return false;
    const result=await res.json(),message=result?.message;
    return result?.success!==false&&typeof message?.body?.mid==="string"&&message.body.mid.length>0&&
      maxChatMatches(message.recipient?.chat_id,c.chat)&&
      (!c.privateIdentity||(message.recipient?.chat_type==="dialog"&&maxChatMatches(message.recipient.user_id,c.privateIdentity.user)));
  }catch{return false;}
}
async function sendReserveNotification(kind,order,env=process.env,transport=fetch){
  if(privateNotice(kind,order))return sendReserveMaxNotification(kind,order,env,transport);
  // At most one send per channel; a timeout may mean Telegram accepted
  // the message, so both channels can contain the same order identifier.
  if(await sendReserveTelegramNotification(kind,order,env,transport))return true;
  return sendReserveMaxNotification(kind,order,env,transport);
}
function notificationOrder(cart,code){
  return {point:cart.point.name,advisor:cart.point.partners?.find(p=>p.id===cart.advisor.id)?.name|| (cart.advisor.source==="self"?"Выбрал всё сам":null),items:cart.items.map(v=>v.name+" × "+v.qty).join(", "),amount:rub(cart.total),code};
}
async function provider(c,path,body,key){
  const h={Authorization:"Basic "+Buffer.from(c.shop+":"+c.secret).toString("base64"),Accept:"application/json"};
  if(body){h["Content-Type"]="application/json";h["Idempotence-Key"]=key;}
  const res=await fetch(API+path,{method:body?"POST":"GET",headers:h,body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(8000),redirect:"error"});
  const data=await res.json();
  if(!res.ok)fail("Provider HTTP "+res.status);
  return data;
}
function confirmationUrl(p){
  const u=new URL(p.confirmation?.confirmation_url||"");
  if(u.protocol!=="https:"||u.username||u.password||u.port||!["yoomoney.ru","yookassa.ru"].some(h=>u.hostname===h||u.hostname.endsWith("."+h)))fail("Invalid confirmation URL");
  return u.href;
}
// Phone delivery is opt-in at deployment only after the actual fiscal
// provider's ability to register AND deliver phone-only receipts is verified.
// "Receipts by YooKassa" supports email delivery only; keep that mode unchanged.
function supportPhone(value){
  if(typeof value!=="string"||value.length>32||!/^\+?[\d ()\u00a0\u202f-]+$/.test(value.trim()))fail("Укажите телефон для связи по заказу.");
  let digits=value.replace(/\D/g,"");
  if(!value.trim().startsWith("+")){
    if(/^\d{10}$/.test(digits))digits="7"+digits;
    else if(/^[78]\d{10}$/.test(digits))digits="7"+digits.slice(1);
    else fail("Укажите телефон с кодом страны.");
  }
  if(!/^[1-9]\d{7,14}$/.test(digits)||(digits.startsWith("7")&&digits.length!==11))fail("Проверьте номер телефона.");
  return "+"+digits;
}
function supportContact(params,c,a){
  if(a.contactMode===undefined){
    if(params.has("contact_phone"))fail("Обновите страницу резервной оплаты.");
    return undefined; // old signed forms and their retries remain valid
  }
  if(a.contactMode!=="phone-v1"||c.contactPhoneRequired!==true||params.getAll("contact_phone").length!==1)fail("Укажите телефон для связи по заказу.");
  const phone=supportPhone(params.get("contact_phone"));
  params.set("contact_phone",phone);
  const proof=crypto.createHmac("sha256",c.key).update(JSON.stringify(["support-phone-v1",a.nonce,phone])).digest("hex");
  return {phone,proof};
}
function supportFields(c,preview){
  if(preview||c.contactPhoneRequired!==true)return "";
  return '<label for="contact-phone">Телефон для связи *</label><input id="contact-phone" name="contact_phone" type="tel" inputmode="tel" autocomplete="tel" maxlength="32" required placeholder="+7 900 000-00-00"><small>Нужен только для связи по этому заказу, в том числе при проблемах с оплатой. Без SMS-подтверждения.</small>';
}
function receiptFields(c,preview=false){
  if(preview)return '<fieldset><legend>Кассовый чек — предпросмотр</legend><input id="receipt-by-email" name="send_receipt_email" type="checkbox" value="1"><label for="receipt-by-email">Отправить чек на почту</label><div class="receipt-email"><label for="receipt-email">Электронная почта</label><input id="receipt-email" type="email" inputmode="email" maxlength="254" autocomplete="off" placeholder="name@example.com"><small>Предпросмотр: данные не отправляются, оплата отключена.</small></div></fieldset>';
  if(c.manualReceiptEmail)return '<fieldset><legend>Кассовый чек</legend>'+hidden("receipt_mode","manual-v1")+'<input id="receipt-by-email" name="send_receipt_email" type="checkbox" value="1"><label for="receipt-by-email">Отправить чек на почту</label><div class="receipt-email"><label for="receipt-email">Электронная почта</label><input id="receipt-email" name="email" type="text" inputmode="email" maxlength="254" autocomplete="email" placeholder="name@example.com"></div></fieldset>';
  if(!c.phoneReceiptEnabled)return '<label for="receipt-email">Email для кассового чека</label><input id="receipt-email" name="email" type="email" maxlength="254" required autocomplete="email">';
  // CSS-only toggle works with the existing script-free CSP and miniapp browsers.
  // Both inputs are intentionally non-required at the HTML level: an invisible
  // stale field must not block submission. Server validates the selected field.
  return '<fieldset><legend>Кассовый чек</legend><input id="receipt-by-email" name="send_receipt_email" type="checkbox" value="1"><label for="receipt-by-email">Отправить чек на почту</label><div class="receipt-phone"><label for="receipt-phone">Номер телефона для чека</label><input id="receipt-phone" name="phone" type="tel" inputmode="tel" maxlength="32" autocomplete="tel" placeholder="+7 900 000-00-00"></div><div class="receipt-email"><label for="receipt-email">Электронная почта для чека</label><input id="receipt-email" name="email" type="text" inputmode="email" maxlength="254" autocomplete="email" placeholder="name@example.com"><small>После оплаты администратор получит запрос и отправит зарегистрированный чек с почты ХвостМаркет.</small></div></fieldset>';
}
function receiptContact(params,c,a){
  if(a.receiptMode==="manual-v1"||params.has("receipt_mode")){
    // Bind the receipt mode and archive to the signed attempt. Retried requests
    // must not silently change the fiscal payload or receipt task.
    if(a.receiptMode!=="manual-v1"||params.getAll("receipt_mode").length!==1||params.get("receipt_mode")!=="manual-v1"||
       !validReceiptEmail(c.manualReceiptEmail)||a.archiveKey!==crypto.createHash("sha256").update(c.manualReceiptEmail).digest("hex")||
       params.getAll("email").length>1||params.has("phone")||params.getAll("send_receipt_email").length>1)fail("Обновите страницу резервной оплаты. Если платёж начат, уточните его статус.");
    const checked=params.get("send_receipt_email");
    if(checked!==null&&checked!=="1")fail("Некорректные данные для чека.");
    const email=(params.get("email")||"").trim();
    if(checked==="1"&&!validReceiptEmail(email))fail("Укажите действующий email для отправки чека.");
    // Merchant's explicitly configured receipt archive; not buyer contact.
    params.set("email",checked==="1"?email:"");
    return {email:c.manualReceiptEmail,...(checked==="1"?{requestAddress:email}:{})};
  }
  if(params.getAll("email").length!==1||params.getAll("phone").length>1||params.getAll("send_receipt_email").length>1)fail("Некорректные данные для чека.");
  const email=params.get("email").trim(),phone=params.get("phone"),byEmail=params.get("send_receipt_email");
  // Existing signed forms and retry requests from older versions continue
  // to work using the exact same email-only payload and idempotence key.
  if(phone===null&&byEmail===null)return {email};
  if(!c.phoneReceiptEnabled||phone===null||(byEmail!==null&&byEmail!=="1"))fail("Обновите страницу резервной оплаты. Если платёж начат, уточните его статус.");
  if(byEmail==="1"){
    params.set("phone","");
    return {email,requestEmail:true};
  }
  if(phone.length>32||!/^[+\d\s()-]+$/.test(phone))fail("Укажите действующий российский мобильный телефон для кассового чека.");
  let digits=phone.replace(/\D/g,"");
  if(/^9\d{9}$/.test(digits))digits="7"+digits;
  if(/^89\d{9}$/.test(digits))digits="7"+digits.slice(1);
  if(!/^79\d{9}$/.test(digits))fail("Укажите действующий российский мобильный телефон для кассового чека.");
  // Drop the unselected contact, including from the existing retry page.
  params.set("email","");
  params.set("phone",digits);
  return {phone:digits};
}
// Optional scanner assets are served by the existing root GET route. Nothing
// is fetched from Amvera, a CDN, or a scanned URL. Old bundles retain manual UI.
const SCANNER_ASSETS={"qr-scanner-v1":"reserve-qr-scanner.cjs","qr-scanner-v2":"reserve-qr-scanner.cjs","qr-decoder-v1":"jsQR-1.4.0.js"};
const scannerAssetCache=new Map();
function scannerAsset(name){
  if(!Object.hasOwn(SCANNER_ASSETS,name))return null;
  if(scannerAssetCache.has(name))return scannerAssetCache.get(name);
  try{
    const file=SCANNER_ASSETS[name];
    const candidates=[pathModule.join(__dirname,file)];
    if(name==="qr-decoder-v1")candidates.push(pathModule.join(__dirname,"../public/vendor",file));
    for(const candidate of candidates)if(fs.existsSync(candidate)){
      const raw=fs.readFileSync(candidate);
      if(raw.length>0&&raw.length<=400000){const text=raw.toString("utf8");scannerAssetCache.set(name,text);return text;}
    }
  }catch{}
  scannerAssetCache.set(name,null);
  return null;
}
function scannerReady(c){return c.qrScannerEnabled===true&&!!scannerAsset("qr-scanner-v2")&&!!scannerAsset("qr-decoder-v1");}
const SCANNER_CSP="default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; media-src blob:; form-action 'self' https://yookassa.ru https://*.yookassa.ru https://yoomoney.ru https://*.yoomoney.ru; base-uri 'none'; frame-ancestors 'none'";
function scannerPanel(){
  return '<section id="reserve-qr-panel" hidden><button type="button" id="reserve-qr-open">Сканировать QR на упаковке</button><div id="reserve-qr-camera" hidden><video id="reserve-qr-video" playsinline muted autoplay style="display:block;width:100%;max-height:45vh;background:#15352a;border-radius:8px"></video><button type="button" id="reserve-qr-close">Закрыть камеру</button></div><p id="reserve-qr-status" role="status" aria-live="polite">Сканируйте упаковку или выберите товар вручную.</p><details><summary>Вставить ссылку QR вручную</summary><label for="reserve-qr-link">Ссылка с упаковки</label><input id="reserve-qr-link" type="text" inputmode="url" maxlength="2048" autocomplete="off"><button type="button" id="reserve-qr-paste">Добавить по ссылке</button></details><div id="reserve-qr-choices" hidden><label for="reserve-qr-choice">Фасовка на упаковке</label><select id="reserve-qr-choice"></select><button type="button" id="reserve-qr-add-choice">Добавить выбранную фасовку</button></div></section>';
}
function form(cat,c,point,product,scan=false,preview=false,checkoutOrigin=c.origin){
  // A phone-test page cannot initiate payment: it has no signed attempt.
  const a=preview?"scanner-preview":sign(c,{kind:"attempt",nonce:crypto.randomBytes(16).toString("hex"),iat:Date.now(),version:catalogVersion(cat),...(checkoutOrigin!==c.origin?{checkoutOrigin}:{}),...(c.manualReceiptEmail?{receiptMode:"manual-v1",archiveKey:crypto.createHash("sha256").update(c.manualReceiptEmail).digest("hex")}:{}) ,...(c.contactPhoneRequired===true?{contactMode:"phone-v1"}:{})});
  const points='<option value="">Выберите салон</option>'+cat.points.map(p=>'<option value="'+esc(p.id)+'"'+(p.id===point?" selected":"")+(scan?' data-default="'+esc(p.defaultPartner||"")+'" data-partners="'+esc(JSON.stringify(p.partners||[]))+'"':"")+'>'+esc(p.name+(p.address?" — "+p.address:""))+'</option>').join("");
  const selectedPoint=cat.points.find(p=>p.id===point);
  const advisorOptions='<option value="auto">Автоматически</option><option value="self">Выбрал всё сам</option>'+ (selectedPoint?.partners||[]).map(p=>'<option value="'+esc(p.id)+'"'+(p.id===selectedPoint.defaultPartner?' selected':'')+'>'+esc(p.name)+'</option>').join("");
  const pick=cat.variants.filter(v=>v.productId===product||v.slug===product);
  const rows=Array.from({length:5},(_,i)=>(scan?'<fieldset data-reserve-cart-row="'+i+'">':'<fieldset>')+'<legend>Товар '+(i+1)+(i?" (необязательно)":"")+'</legend><select name="item" aria-label="Товар '+(i+1)+'"><option value="">Выберите товар</option>'+cat.variants.map(v=>'<option value="'+esc(v.id)+'"'+(i===0&&pick.length===1&&v.id===pick[0].id?" selected":"")+(scan?' data-product="'+esc(v.productId)+'" data-slug="'+esc(v.slug)+'" data-cents="'+esc(v.price)+'"':"")+'>'+esc(v.name+" — "+rub(v.price)+" ₽")+'</option>').join("")+'</select>'+(scan?'<div class="reserve-cart-qty">':'')+'<label>Количество</label><input name="qty" type="number" min="1" max="20" value="1" required>'+(scan?'</div><button hidden class="reserve-cart-action" type="button" data-reserve-cart-remove="'+i+'">Удалить позицию</button>':'')+'</fieldset>').join("");
  const receipt=preview?(c.compactReceiptPreview?receiptFields(c,true):""):receiptFields(c);
  const receiptBelow=preview||!!c.manualReceiptEmail;
  return html("Резервная оплата", (preview?"":"<div class=\"hm-checkout-progress\" data-hm-stage=\"form\"><div class=\"hm-checkout-caption\">Шаг 1 из 3 · Оформление</div><ol class=\"hm-checkout-list\" role=\"list\" aria-label=\"Этапы покупки\"><li class=\"hm-step-current\" aria-current=\"step\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">1</span><span>Оформление</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">2</span><span>Оплата</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">3</span><span>Подтверждение</span></li></ol></div>")+(c.test?"<p><strong>ТЕСТОВЫЙ МАГАЗИН — не оплачивайте реальные покупки.</strong></p>":"")+'<p>Используйте только при недоступности основной оплаты. Если уже начали платёж на основном сайте, сначала уточните его статус.</p><form id="reserve-checkout-form" method="post" action="/pay">'+hidden("a",a)+(preview?'<p><strong>Проверка сканера — оплата недоступна.</strong></p>':"")+(scan?scannerPanel():"")+'<label>Салон</label><select required name="point">'+points+'</select><label>Грумер</label><select name="advisor">'+advisorOptions+'</select>'+rows+(scan?'<button hidden type="button" class="reserve-cart-action" id="reserve-cart-add">+ Добавить товар вручную</button><p class="reserve-cart-total" id="reserve-qr-total" role="status" aria-live="polite"></p>':'<p>Стоимость рассчитывается автоматически по выбранным товарам.</p>')+hidden("amount","")+supportFields(c,preview)+(receiptBelow?"":receipt)+'<small>Сумма рассчитывается по резервному каталогу. Скидки, бонусы и остатки не рассчитываются; уточните наличие у сотрудника.</small><small>Если ЮKassa не открывается, проверьте интернет. Если включён VPN, попробуйте временно отключить его, если это безопасно, или сменить сеть. Если оплата уже начата, сначала проверьте статус этого же заказа.</small>'+(preview?'<button type="button" disabled>Тестирование без оплаты</button>':'<button>Перейти к оплате через ЮKassa</button>')+(receiptBelow?receipt:"")+'</form>'+(scan?'<script defer src="/?hm_asset=qr-scanner-v2"></script>':""));
}
function retryPage(params,code,message){
  return html("Проверка оплаты","<div class=\"hm-checkout-progress\" data-hm-stage=\"unknown\"><div class=\"hm-checkout-caption\">Проверяем заказ · оплата не подтверждена</div><ol class=\"hm-checkout-list\" role=\"list\" aria-label=\"Этапы покупки\"><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">1</span><span>Оформление</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">2</span><span>Оплата</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">3</span><span>Подтверждение</span></li></ol></div>"+'<p>'+esc(message)+'</p><p>Номер: '+esc(code)+'</p><p>Не создавайте новый заказ и не меняйте параметры, пока не проверен предыдущий.</p><p>Если включён VPN, попробуйте временно отключить его, если это безопасно, или сменить сеть. Если оплата уже начата, сначала проверьте статус этого же заказа.</p><form method="post" action="/pay">'+Array.from(params,([k,v])=>hidden(k,v)).join("")+'<button>Повторить запрос того же платежа</button></form>');
}
function checkPage(title,msg,code,url,stage='unknown'){
  const progress=stage==='paid'?"<div class=\"hm-checkout-progress\" data-hm-stage=\"paid\"><div class=\"hm-checkout-caption\">Все 3 шага выполнены</div><ol class=\"hm-checkout-list\" role=\"list\" aria-label=\"Этапы покупки\"><li class=\"hm-step-done\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">✓</span><span>Оформление<span class=\"hm-checkout-sr\"> — выполнено</span></span></li><li class=\"hm-step-done\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">✓</span><span>Оплата<span class=\"hm-checkout-sr\"> — выполнено</span></span></li><li class=\"hm-step-done\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">✓</span><span>Подтверждение<span class=\"hm-checkout-sr\"> — выполнено</span></span></li></ol></div>":stage==='testpaid'?"<div class=\"hm-checkout-progress\" data-hm-stage=\"testpaid\"><div class=\"hm-checkout-caption\">Тестовый режим · не реальная покупка</div><ol class=\"hm-checkout-list\" role=\"list\" aria-label=\"Этапы покупки\"><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">1</span><span>Оформление</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">2</span><span>Оплата</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">3</span><span>Подтверждение</span></li></ol></div>":stage==='failed'?"<div class=\"hm-checkout-progress\" data-hm-stage=\"failed\"><div class=\"hm-checkout-caption\">Шаг 2 из 3 · Оплата не завершена</div><ol class=\"hm-checkout-list\" role=\"list\" aria-label=\"Этапы покупки\"><li class=\"hm-step-done\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">✓</span><span>Оформление<span class=\"hm-checkout-sr\"> — выполнено</span></span></li><li class=\"hm-step-current\" aria-current=\"step\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">2</span><span>Оплата</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">3</span><span>Подтверждение</span></li></ol></div>":stage==='refunded'?"<div class=\"hm-checkout-progress\" data-hm-stage=\"refunded\"><div class=\"hm-checkout-caption\">Статус изменился · уточните у сотрудника</div><ol class=\"hm-checkout-list\" role=\"list\" aria-label=\"Этапы покупки\"><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">1</span><span>Оформление</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">2</span><span>Оплата</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">3</span><span>Подтверждение</span></li></ol></div>":stage==='check'?"<div class=\"hm-checkout-progress\" data-hm-stage=\"check\"><div class=\"hm-checkout-caption\">Шаг 3 из 3 · Проверяем оплату</div><ol class=\"hm-checkout-list\" role=\"list\" aria-label=\"Этапы покупки\"><li class=\"hm-step-done\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">✓</span><span>Оформление<span class=\"hm-checkout-sr\"> — выполнено</span></span></li><li class=\"hm-step-await\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">2</span><span>Оплата<span class=\"hm-checkout-sr\"> — ожидает подтверждения</span></span></li><li class=\"hm-step-current\" aria-current=\"step\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">3</span><span>Подтверждение</span></li></ol></div>":"<div class=\"hm-checkout-progress\" data-hm-stage=\"unknown\"><div class=\"hm-checkout-caption\">Проверяем заказ · оплата не подтверждена</div><ol class=\"hm-checkout-list\" role=\"list\" aria-label=\"Этапы покупки\"><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">1</span><span>Оформление</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">2</span><span>Оплата</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">3</span><span>Подтверждение</span></li></ol></div>";
  return html(title,progress+'<p>'+esc(msg)+'</p><p>Номер: '+esc(code)+'</p>'+(url?'<p><a href="'+esc(url)+'">Проверить статус ещё раз</a></p>':""));
}
// Inject the durable flow at deployment; never use an in-memory production journal.
function createHandler(flowFactory,dependencies={}){
  return (event,context)=>handle(event,flowFactory,context,dependencies);
}
function handler(event,context){return handle(event,null,context);}
async function handle(event,flowFactory,context,{loadConfig=config,loadCatalog=resolveCatalog,callProvider=provider,requireDurableAttempt=false}={}){
  let flow;
  async function observe(method,...args){
    try{if(flow)return await flow[method](...args);}catch{console.warn("reserve_event_failed");}
  }
  let c;
  try{c=loadConfig();}catch{return respond(503,html("Оплата недоступна","<p>Резервная система ещё не настроена.</p>"));}
  const method=event.httpMethod||event.requestContext?.http?.method;
  const path=event.path||event.rawPath||"/";
  // Apex is an entry point only: DNS may recover during checkout. Keep
  // signed attempts, cookies and provider returns on the stable pay origin.
  const apexHost="xn--80adktilqfjfx.xn--p1ai";
  const requestHost=header(event,"host");
  if(c.origin===CANONICAL_CHECKOUT_ORIGIN&&typeof requestHost==="string"&&
     [apexHost,apexHost+":443"].includes(requestHost.toLowerCase())){
    if(!c.enabled)return respond(503,html("Резервная оплата выключена","<p>Обратитесь к сотруднику салона.</p>"));
    if(method!=="GET")return respond(405,"");
    if(!/^\/(?:point\/[^/]+|p\/[^/]+\/[^/]+)?$/.test(path)||/[\\?#\u0000-\u001f\u007f]/.test(path))return respond(404,"");
    try{
      if(path.split("/").some(part=>{const p=decodeURIComponent(part);return p==="."||p===".."||/[\\/?#\u0000-\u001f\u007f]/.test(p);}))return respond(404,"");
    }catch{return respond(404,"");}
    const target=new URL(c.origin);
    target.pathname=path;
    const multi=event.multiValueQueryStringParameters;
    for(const [key,value] of Object.entries(event.queryStringParameters||{})){
      const values=multi&&Array.isArray(multi[key])?multi[key]:[value];
      for(const v of values)if(typeof v==="string")target.searchParams.append(key,v);
    }
    return respond(302,"",{"Location":target.href});
  }
  // Assets must never create journal connections, orders or provider requests.
  if(method==="GET"&&path==="/"&&event.queryStringParameters&&Object.hasOwn(event.queryStringParameters,"hm_asset")){
    const query=event.queryStringParameters,name=query.hm_asset;
    const multi=event.multiValueQueryStringParameters;
    if(!c.enabled||c.qrScannerEnabled!==true||Object.keys(query).length!==1||typeof name!=="string"||
       (multi&&(Object.keys(multi).length!==1||!Array.isArray(multi.hm_asset)||multi.hm_asset.length!==1||multi.hm_asset[0]!==name)))
      return respond(404,"");
    const content=scannerAsset(name);
    if(!content)return respond(404,"");
    return respond(200,content,{"Content-Type":"application/javascript; charset=utf-8","Cache-Control":"public, max-age=3600"});
  }
  try{if(flowFactory)flow=await flowFactory(c);}catch{console.warn("reserve_journal_unavailable");}
  if(method==="POST"&&path==="/payment-notify"){
    if(!flow)return respond(503,"");
    try{
      const raw=event.isBase64Encoded?Buffer.from(event.body||"","base64").toString("utf8"):event.body||"";
      if(Buffer.byteLength(raw)>16384)return respond(400,"");
      const notice=JSON.parse(raw);
      if(notice.event!=="payment.succeeded")return respond(200,"");
      const result=await flow.confirm(notice.object?.id);
      return respond(result.confirmed&&(result.recorded||result.duplicate)?200:503,"");
    }catch{return respond(503,"");}
  }
  if(method==="GET"&&path==="/return"){
    let a,ref;
    try{
      const token=event.queryStringParameters?.a;
      a=verify(c,token,"attempt",2*86400000);
      if((a.checkoutOrigin||c.origin)!==checkoutOriginForRequest(event,c))fail("Mismatch");
      ref=verify(c,cookie(event,cookieName(a.nonce)),"payment",2*86400000);
      if(ref.nonce!==a.nonce||!/^[a-zA-Z0-9-]{10,100}$/.test(ref.id)||!Number.isSafeInteger(ref.total))fail("Mismatch");
      const code=codeFor(a.nonce),url="/return?a="+encodeURIComponent(token);
      const p=await callProvider(c,"/payments/"+encodeURIComponent(ref.id));
      if(p.id!==ref.id||!isMatchingPayment(p,code,ref.total,c.test))fail("Mismatch");
      if(p.status==="succeeded"&&p.paid===true&&(!p.refunded_amount||Number(p.refunded_amount.value)===0)){await observe("confirm",p.id);return respond(200,checkPage(c.test?"Тестовый платёж подтверждён":"Оплата подтверждена","Сумма "+rub(ref.total)+" ₽. Покажите подтверждение сотруднику. Не платите повторно."+(a.receiptMode==="manual-v1"?" Кассовый чек можно получить у сотрудника по номеру заказа. Если запросили отправку на email, администратор отправит зарегистрированный чек.":""),code,null,c.test?"testpaid":"paid"));}
      if(p.status==="succeeded"&&p.refunded_amount&&Number(p.refunded_amount.value)>0)return respond(200,checkPage("Платёж возвращён полностью или частично","Уточните статус у сотрудника.",code,null,"refunded"));
      if(p.status==="canceled")return respond(200,checkPage("Платёж отменён","ЮKassa подтвердила отмену. Обратитесь к сотруднику перед новой оплатой.",code,null,"failed"));
      return respond(200,checkPage("Платёж проверяется","Оплата пока не подтверждена. Не платите повторно.",code,url,"check"));
    }catch{
      return respond(503,checkPage("Статус не подтверждён","Не оплачивайте повторно. Проверьте чек, банк и номер заказа у сотрудника.",a?codeFor(a.nonce):"не определён",a?"/return?a="+encodeURIComponent(event.queryStringParameters.a):null));
    }
  }
  if(!c.enabled)return respond(503,html("Резервная оплата выключена","<p>Обратитесь к сотруднику салона.</p>"));
  if(method==="GET"){
    try{
      const cat=await loadCatalog(context);
      const parts=path.split("/").filter(Boolean).map(decodeURIComponent);
      let point="",product="";
      if(parts.length===2&&parts[0]==="point")point=parts[1];
      else if(parts.length===3&&parts[0]==="p"){point=parts[1];product=parts[2];}
      else if(parts.length) return respond(404,html("Страница не найдена",'<p><a href="/">Выбрать точку и товар</a></p>'));
      if(point&&!cat.points.some(p=>p.id===point))return respond(404,html("Точка не найдена",'<p><a href="/">Выбрать точку вручную</a></p>'));
      if(product&&!cat.variants.some(v=>v.productId===product||v.slug===product))return respond(404,html("Товар не найден",'<p><a href="/">Выбрать товар вручную</a></p>'));
      const q=event.queryStringParameters,multi=event.multiValueQueryStringParameters;
      const preview=(c.qrScannerPreview===true||c.compactReceiptPreview===true)&&path==="/"&&q?.scanner==="1"&&Object.keys(q).length===1&&(!multi||(Object.keys(multi).length===1&&Array.isArray(multi.scanner)&&multi.scanner.length===1&&multi.scanner[0]==="1"));
      const scan=scannerReady(c)&&(c.qrScannerPreview!==true||preview);
      const checkoutOrigin=checkoutOriginForRequest(event,c);
      if(!checkoutOrigin)return respond(400,html("Проверьте адрес","<p>Недопустимый адрес магазина.</p>"));
      return respond(200,form(cat,c,point,product,scan,preview,checkoutOrigin),scan?{"Content-Security-Policy":SCANNER_CSP,"Permissions-Policy":"camera=(self), microphone=()"}:{});
    }catch{return respond(503,html("Каталог недоступен","<p>Обратитесь к сотруднику; не оплачивайте товар через неизвестные ссылки.</p>"));}
  }
  if(method!=="POST"||path!=="/pay")return respond(405,html("Метод не поддерживается",""));
  let params,a,payload,cart,receiptRequest,support;
  const checkoutOrigin=checkoutOriginForRequest(event,c);
  try{
    if(!checkoutPostAllowed(event,c,checkoutOrigin))fail("Недопустимый запрос.");
    const body=event.isBase64Encoded?Buffer.from(event.body||"","base64").toString("utf8"):event.body||"";
    if(typeof body!=="string"||Buffer.byteLength(body)>8192)fail("Слишком большой запрос.");
    params=new URLSearchParams(body);
    const allowed=new Set(["a","point","item","qty","amount","email","advisor","phone","send_receipt_email","receipt_mode","contact_phone"]);
    for(const k of params.keys())if(!allowed.has(k))fail("Некорректные данные.");
    for(const k of ["a","point","amount","advisor"])if(params.getAll(k).length!==1)fail("Некорректные данные.");
    a=verify(c,params.get("a"),"attempt",20*60000);
    // Keep old canonical attempts and their provider idempotency payload
    // unchanged. A new technical-host attempt stays bound to that host,
    // including retries with missing Origin and payment return.
    if((a.checkoutOrigin||c.origin)!==checkoutOrigin)fail("Адрес сессии изменился. Если платёж начат, обратитесь к сотруднику.");
    const cat=await loadCatalog(context,true);
    if(a.version!==catalogVersion(cat))fail("Каталог изменился. Если платёж начат, обратитесь к сотруднику.");
    const ids=params.getAll("item"),qty=params.getAll("qty");
    if(ids.length!==qty.length||ids.length>5)fail("Некорректный список.");
    support=supportContact(params,c,a);
    const contact=receiptContact(params,c,a);
    cart=priceCart(cat,params.get("point"),ids.map((id,i)=>({id,qty:qty[i]})).filter(v=>v.id),params.get("amount"),contact.email,params.get("advisor"),contact.phone);
    payload=paymentPayload(cart,codeFor(a.nonce),checkoutOrigin+"/return?a="+encodeURIComponent(params.get("a")),a.version);
    const requestAddress=contact.requestAddress||(contact.requestEmail?contact.email:undefined);
    if(requestAddress){
      // Bind the private request to the exact payment without exposing its email in metadata.
      const proof=crypto.createHmac("sha256",c.key).update(JSON.stringify([payload.metadata,payload.amount.value,requestAddress])).digest("hex");
      receiptRequest={email:requestAddress,proof};
      payload.metadata.receipt_request=proof;
    }
  }catch(e){return respond(e.code==="RESERVE_CATALOG_UNAVAILABLE"?503:400,html("Проверьте данные",'<p>'+esc(e.message)+'</p><p>Если ранее нажимали оплату, уточните её статус у сотрудника. Не платите повторно.</p>'));}
  const code=codeFor(a.nonce);
  const attempt=await observe("attempt",code,notificationOrder(cart,code),receiptRequest,support);
  if((requireDurableAttempt||receiptRequest||support)&&!(attempt?.recorded===true||attempt?.duplicate===true)){
    return respond(503,retryPage(params,code,"Не удалось надёжно записать попытку оплаты. Если ранее начали платёж, уточните его статус."));
  }
  try{
    // SAME nonce -> SAME provider idempotence key. Never generate a new key on retry.
    const p=await callProvider(c,"/payments",payload,crypto.createHash("sha256").update("emergency-v2:"+a.nonce).digest("hex"));
    if(!/^[a-zA-Z0-9-]{10,100}$/.test(p.id||"")||!isMatchingPayment(p,code,cart.total,c.test)||["point_id","partner_id","advisor_source","items","catalog_version","receipt_request"].some(k=>p.metadata[k]!==payload.metadata[k]))fail("Provider mismatch");
    if(p.status==="succeeded"&&p.paid===true)await observe("confirm",p.id);
    const ref=sign(c,{kind:"payment",nonce:a.nonce,iat:Date.now(),id:p.id,total:cart.total});
    const location=p.status==="pending"?confirmationUrl(p):"/return?a="+encodeURIComponent(params.get("a"));
    return respond(303,"",{"Location":location,"Set-Cookie":cookieName(a.nonce)+"="+ref+"; Path=/return; Secure; HttpOnly; SameSite=Lax; Max-Age=172800"});
  }catch{
    // Do not leak provider response or customer email in logs. A timeout is uncertain.
    return respond(503,retryPage(params,code,"Не удалось получить ответ ЮKassa. Возможно, платёж уже создан."));
  }
}
function gateway(functionId,serviceAccount){
  if(!/^[a-z0-9]{10,40}$/.test(functionId||"")||!/^[a-z0-9]{10,40}$/.test(serviceAccount||""))fail("Provide real cloud resource IDs");
  const paths={};
  for(const [path,method,parameters] of [["/","get",[]],["/point/{point}","get",["point"]],["/p/{point}/{product}","get",["point","product"]],["/pay","post",[]],["/return","get",[]],["/payment-notify","post",[]]]){
    paths[path]={[method]:{parameters:parameters.map(name=>({name,in:"path",required:true,schema:{type:"string"}})),responses:{"200":{description:"Response"},"303":{description:"Redirect"},"400":{description:"Invalid request"},"503":{description:"Unavailable"}},"x-yc-apigateway-integration":{type:"cloud_functions",function_id:functionId,service_account_id:serviceAccount,payload_format_version:"1.0"}}};
  }
  return {openapi:"3.0.0",info:{title:"HvostMarket Emergency Checkout v2",version:"2.0.0"},paths};
}
async function exportPayments(c,start,end){
  if(!Number.isFinite(Date.parse(start))||!Number.isFinite(Date.parse(end))||Date.parse(start)>=Date.parse(end))fail("Specify valid START_ISO END_ISO");
  const q=new URLSearchParams({"created_at.gte":new Date(start).toISOString(),"created_at.lt":new Date(end).toISOString(),status:"succeeded",limit:"100"});
  const rows=[],seen=new Set();
  do{
    const page=await provider(c,"/payments?"+q.toString());
    if(!Array.isArray(page.items))fail("Unexpected payment list");
    for(const p of page.items)if(p.paid===true&&p.test===c.test&&p.metadata?.source===SOURCE&&!seen.has(p.id)){
      seen.add(p.id);
      rows.push({payment_id:p.id,order:p.metadata.emergency_order,created_at:p.created_at,point_id:p.metadata.point_id,partner_id:p.metadata.partner_id||null,advisor_source:p.metadata.advisor_source||null,items:JSON.parse(p.metadata.items),amount:p.amount,refunded_amount:p.refunded_amount||null,receipt_registration:p.receipt_registration||null,catalog_version:p.metadata.catalog_version});
    }
    if(!page.next_cursor)break;
    if(q.get("cursor")===page.next_cursor)fail("Repeated cursor");
    q.set("cursor",page.next_cursor);
  }while(true);
  return rows;
}
async function cli(){
  if(process.argv[2]==="--self-test"){
    const assert=require("node:assert/strict");const c={key:"a".repeat(64),origin:"https://example.com"};
    const token=sign(c,{kind:"attempt",nonce:"b".repeat(32),iat:Date.now()});
    assert.equal(verify(c,token,"attempt",1000).nonce,"b".repeat(32));
    assert.throws(()=>verify(c,token.slice(0,-4)+"AAAA","attempt",1000));
    assert.throws(()=>verify(c,token,"payment",1000));
    assert.equal(Object.keys(gateway("a".repeat(20),"b".repeat(20)).paths).length,6);
    assert.throws(()=>confirmationUrl({confirmation:{confirmation_url:"https://yookassa.ru.evil.example/pay"}}));
    assert.equal(confirmationUrl({confirmation:{confirmation_url:"https://yoomoney.ru/checkout/pay"}}),"https://yoomoney.ru/checkout/pay");
    const order={point:"Салон",advisor:"Грумер",items:"Лёгкое × 1",amount:"250.00",code:"EM-test"};
    assert.match(notificationText("paid",order),/Успешная продажа/);
    assert.match(notificationText("attempt",order),/Попытка покупки/);
    const env={EMERGENCY_TELEGRAM_BOT_TOKEN:"123:test",EMERGENCY_TELEGRAM_CHAT_ID:"-123"};
    assert.equal(await sendReserveNotification("paid",order,env,async(url,opts)=>{assert.equal(JSON.parse(opts.body).chat_id,"-123");return {ok:true,json:async()=>({ok:true})};}),true);
    assert.equal(await sendReserveNotification("attempt",order,env,async()=>{throw Error("offline");}),false);
    assert.equal(await sendReserveNotification("attempt",order,{},async()=>{throw Error("unexpected");}),false);
    for(const stage of ["unknown","check","failed","refunded","testpaid","paid"]){
      const page=checkPage("Fixture","Fixture","EM-test",null,stage);
      assert.ok(page.includes('data-hm-stage="'+stage+'"'));
      assert.equal((page.match(/class="hm-step-done"/g)||[]).length,stage==="paid"?3:stage==="check"||stage==="failed"?1:0);
    }
    console.log("Passed "+(coreTests()+23)+" checks");return;
  }
  let out;
  if(process.argv[2]==="--snapshot"){
    out=await collectSnapshot();
  }else if(process.argv[2]==="--validate-snapshot"){
    const raw=fs.readFileSync(process.argv[3]);
    if(raw.length>CATALOG_MAX_BYTES)fail("Snapshot too large");
    const cat=validateRemoteCatalog(JSON.parse(raw.toString("utf8")));
    console.log("Validated live snapshot: "+cat.points.length+" points, "+cat.variants.length+" variants");return;
  }else if(process.argv[2]==="--gateway")out=gateway(process.argv[3],process.argv[4]);
  else if(process.argv[2]==="--export")out=await exportPayments(config(),process.argv[3],process.argv[4]);
  else fail("Use --self-test, --snapshot, --gateway FUNCTION_ID SERVICE_ACCOUNT_ID or --export START_ISO END_ISO");
  process.stdout.write(JSON.stringify(out,null,2)+"\n");
}
module.exports={handler,createHandler,currentCatalog,catalogVersion,validateRemoteCatalog,resolveCatalog,CATALOG_BUCKET,confirmationUrl,paymentCredentials,provider,makeSnapshot,collectSnapshot,snapshotDiagnostic,priceCart,paymentPayload,isMatchingPayment,coreTests,gateway,notificationText,sendReserveNotification,sendReserveTelegramNotification,sendReserveMaxNotification,maxNotificationConfig,maxChatMatches,verifyPrivateMaxIdentity,MAX_RESERVE_API,notificationOrder};
if(require.main===module)cli().catch(e=>{console.error(process.argv[2]==="--snapshot"?snapshotDiagnostic(e):process.argv[2]==="--validate-snapshot"?"Catalog diagnostic: validation invalid_values":e.message);process.exitCode=1;});
