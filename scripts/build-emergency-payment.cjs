#!/usr/bin/env node
"use strict";
// Independent static emergency payment pages for Yandex API Gateway.
// No changes to Amvera, the production server, or normal checkout.
// Run: node scripts/build-emergency-payment.cjs --self-test
// Run: node scripts/build-emergency-payment.cjs /private/invoices.json > /private/gateway.json
// Input: [{"pointId":"pt-1","pointName":"Salon","productId":"sku-1","productName":"Product","invoiceUrl":"https://yookassa.ru/REPLACE-WITH-REAL-INVOICE"}]
// The example URL is NOT payable. Obtain each distinct reusable, free-amount
// invoice from the actual YooKassa merchant dashboard; verify issuer, shop,
// product, receipt settings, amount and settlement before publishing.
// Never commit the live invoice mapping or generated specification to this
// public repository. Keep them outside it. No credentials are needed here.
// Use the JSON as the API Gateway specification. Attach pay subdomain using
// CNAME and Certificate Manager. Free tier is not a hard spending cap.
// Existing QR codes target /p/{pointId}/{productId} on the MAIN domain:
// deploy a separate emergency QR per stand (/point/{pointId});
// do not claim automatic failover. Do not change the main DNS for this pilot.
// Verify live checkout with a real controlled payment, receipt, refund and
// reconciliation before releasing QR codes. Free amount supports one item;
// use a distinct invoice per point/product to preserve reconciliation.
// Record successful emergency sales manually and reconcile rewards/stock.
// A successful invoice must never be treated as a normal website order twice.
// Sources: https://yookassa.ru/docs/support/merchant/invoices-to-clients/invoicing
// https://yandex.cloud/ru/docs/api-gateway/concepts/extensions/dummy
// https://yandex.cloud/ru/docs/api-gateway/pricing
// https://yandex.cloud/ru/docs/api-gateway/concepts/limits
function buildGateway(rows) {
  if (!Array.isArray(rows) || !rows.length) throw Error("Provide non-empty invoice records");
  const esc = v => String(v).replace(/[&<>"'{}]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;','{':'&#123;','}':'&#125;'}[c]));
  const id = v => { if(typeof v !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(v)) throw Error("Invalid QR identifier"); return v; };
  const label = v => { if(typeof v !== "string" || !v.trim() || v.length > 200) throw Error("Invalid display name"); return esc(v.trim()); };
  const invoice = v => {
    if(typeof v !== "string" || v.length > 2048 || !/^https:\/\/(?:[a-z0-9-]+\.)*yookassa\.ru\/[^\s\\#{}"'<>]+$/.test(v) || /[\u0000-\u001f\u007f]/.test(v)) throw Error("Use a specific HTTPS YooKassa invoice URL");
    return v;
  };
  const page = (heading, body) => '<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>ХвостМаркет — резервная оплата</title></head><body style="font:18px system-ui,sans-serif;max-width:560px;margin:32px auto;padding:0 20px;color:#18392c;background:#fafbf8"><h1>ХвостМаркет</h1><h2>'+heading+'</h2>'+body+'<p>Если платёж уже прошёл, повторно не оплачивайте. Сохраните чек и покажите его сотруднику салона.</p><p><a href="/">Все точки</a></p></body></html>';
  const op = (html,code=200) => ({get:{responses:{[String(code)]:{description:"Static emergency payment page",content:{"text/html":{schema:{type:"string"}}}}},"x-yc-apigateway-integration":{type:"dummy",http_code:code,http_headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer","Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"},"content":{"*":html}}}});
  const paths=Object.create(null), groups=new Map(), seenInvoices=new Set();
  for(const row of rows) {
    if (!row || typeof row !== "object") throw Error("Invalid record");
    const p=id(row.pointId), q=id(row.productId), pn=label(row.pointName), qn=label(row.productName), link=invoice(row.invoiceUrl);
    const route="/p/"+p+"/"+q;
    if(paths[route]) throw Error("Duplicate point/product QR: "+route);
    if(seenInvoices.has(link)) throw Error("Each point/product needs a distinct invoice URL");
    seenInvoices.add(link);
    if(!groups.has(p)) groups.set(p,{name:pn,items:[]});
    const group=groups.get(p);
    if(group.name!==pn) throw Error("Conflicting point names: "+p);
    group.items.push('<li><a href="'+route+'">'+qn+'</a></li>');
    paths[route]=op(page(qn,'<p>Точка: <strong>'+pn+'</strong></p><p>Резервная оплата одного товара. Сверьте название и цену на упаковке. На странице ЮKassa введите стоимость этого товара.</p><p><a rel="noreferrer" style="display:block;text-align:center;padding:16px;background:#1c3a2f;color:white;border-radius:10px;text-decoration:none" href="'+esc(link)+'">Перейти к оплате в ЮKassa</a></p><p>Скидки и бонусы основного сайта здесь не рассчитываются. Если необходима скидка, обратитесь к сотруднику до оплаты.</p><p><a href="/point/'+p+'">Другой товар этой точки</a></p>'));
  }
  for(const [p,g] of groups) paths["/point/"+p]=op(page(g.name,'<p>Выберите товар. Оплачивайте товары по одному.</p><ul>'+g.items.join("")+'</ul>'));
  paths["/"]=op(page("Резервная оплата",'<p>Выберите салон:</p><ul>'+Array.from(groups,([p,g])=>'<li><a href="/point/'+p+'">'+g.name+'</a></li>').join("")+'</ul>'));
  paths["/{unknown+}"]=op(page("Страница не найдена","<p>Не удалось определить точку или товар. Выберите точку из списка либо обратитесь к сотруднику.</p>"),404);
  paths["/{unknown+}"].get.parameters=[{name:"unknown",in:"path",required:true,schema:{type:"string"}}];
  const spec={openapi:"3.0.0",info:{title:"HvostMarket Emergency Payment",version:"1.0.0"},paths};
  // Conservative UTF-8 upper bound; official maximum specification size 3.5 MB.
  if(JSON.stringify(spec,null,2).length * 3 > 3500000) throw Error("Conservative API Gateway specification size limit exceeded");
  return spec;
}
function selfTest(){
  const a={pointId:"pt-1",pointName:"Салон & <test>",productId:"sku_1",productName:"Лакомство {name}",invoiceUrl:"https://yookassa.ru/test-invoice-a"};
  const b={...a,pointId:"pt-2",pointName:"Другой салон",invoiceUrl:"https://yookassa.ru/test-invoice-b"};
  let n=0;
  const check=(v)=>{if(!v)throw Error("Self-test failed: "+(n+1));n++;};
  const rejects=(fn)=>{try{fn();}catch(e){return true;}return false;};
  const s=buildGateway([a,b]);
  const integration=path=>s.paths[path].get["x-yc-apigateway-integration"];
  const html=integration("/p/pt-1/sku_1").content["*"];
  check(s.openapi==="3.0.0");check(Object.keys(s.paths).length===6);
  check(html.includes("https://yookassa.ru/test-invoice-a")&&!html.includes("test-invoice-b"));
  check(html.includes("&lt;test&gt;")&&!html.includes("<test>"));
  check(!html.includes("{name}")&&html.includes("&#123;name&#125;"));
  check(integration("/point/pt-1").content["*"].includes("/p/pt-1/sku_1")&&!integration("/point/pt-1").content["*"].includes("/p/pt-2/sku_1"));
  check(integration("/").content["*"].includes("/point/pt-2"));
  check(integration("/{unknown+}").http_code===404);
  check(!integration("/{unknown+}").content["*"].includes("test-invoice"));
  check(rejects(()=>buildGateway([])));
  check(rejects(()=>buildGateway([a,a])));
  check(rejects(()=>buildGateway([a,{...b,invoiceUrl:a.invoiceUrl}])));
  check(rejects(()=>buildGateway([{...a,invoiceUrl:"https://yookassa.ru.evil.example/pay"}])));
  check(rejects(()=>buildGateway([{...a,invoiceUrl:"http://yookassa.ru/pay"}])));
  check(rejects(()=>buildGateway([{...a,invoiceUrl:"https://user@yookassa.ru/pay"}])));
  check(rejects(()=>buildGateway([{...a,pointId:"../admin"}])));
  check(rejects(()=>buildGateway([{...a,productName:""}])));
  check(rejects(()=>buildGateway([a,{...b,pointId:a.pointId,productId:"sku2"}])));
  check(JSON.parse(JSON.stringify(s)).paths["/"].get["x-yc-apigateway-integration"].type==="dummy");
  check(rejects(()=>buildGateway([{...a,invoiceUrl:"https://yookassa.ru/\\evil.example"}])));
  check(rejects(()=>buildGateway([{...a,invoiceUrl:"https://yookassa.ru/abc\u0000def"}])));
  check(buildGateway([{...a,invoiceUrl:"https://yookassa.ru/invoice?id=abc&foo=2"}]).paths["/p/pt-1/sku_1"].get["x-yc-apigateway-integration"].content["*"].includes("id=abc&amp;foo=2"));
  return n;
}
module.exports={buildGateway,selfTest};
if(require.main===module){
  try{
    if(process.argv[2]==="--self-test"){console.log("Passed "+selfTest()+" checks");}
    else{
      if(process.argv.length!==3)throw Error("Usage: node scripts/build-emergency-payment.cjs /private/invoices.json");
      const fs=require("node:fs");
      const records=JSON.parse(fs.readFileSync(process.argv[2],"utf8"));
      process.stdout.write(JSON.stringify(buildGateway(records),null,2)+"\n");
    }
  }catch(error){console.error(error.message);process.exitCode=1;}
}
