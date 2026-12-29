"""Bounded public GET/DNS audit; no credentials, redirects, writes or payments."""
import concurrent.futures
import http.client
import json
import socket
import ssl
import time
from urllib.parse import urlsplit

MAIN="хвостмаркет.рф".encode("idna").decode()
LEGACY="тайга-корм.рф".encode("idna").decode()
QR="qr."+MAIN
GATEWAY="d5dq1bmrrc88057n5bub.wnq2w1o5.apigw.yandexcloud.net"
PAY="pay."+MAIN
ORIGIN="tajga-basskrsk.msk1.amvera.tech"
POINT="/p/test-point/test-product"
OLD="/?ref=test-point&product=test-product"
CONTEXT=ssl.create_default_context()
CHECKS=[
 ("main_path",MAIN,POINT,None,"redirect"),
 ("main_query",MAIN,OLD,None,"redirect"),
 ("main_flag",MAIN,"/api/product-qr-route",None,"flag"),
 ("main_live",MAIN,"/api/live",None,"live"),
 ("origin_live",ORIGIN,"/api/live",None,"live"),
 ("origin_canonical_host",ORIGIN,"/api/live",MAIN,"live"),
 ("legacy_path",LEGACY,POINT,None,"browser"),
 ("legacy_query",LEGACY,OLD,None,"browser"),
 ("technical_gateway_status",GATEWAY,"/q/status",None,"target"),
 ("technical_gateway_path",GATEWAY,"/q"+POINT,None,"redirect"),
 ("independent_status",QR,"/q/status",None,"target"),
 ("independent_path",QR,"/q"+POINT,None,"redirect"),
 ("reserve_form",PAY,"/",None,"form"),
]
def probe(item):
 name,host,uri,host_header,kind=item
 started=time.monotonic()
 result={"check":name}
 conn=None
 try:
  conn=http.client.HTTPSConnection(host,timeout=6,context=CONTEXT)
  headers={"User-Agent":"HvostMarket-public-QR-audit/1","Cache-Control":"no-cache","Accept":"application/json,text/html,text/plain"}
  if host_header:headers["Host"]=host_header
  conn.request("GET",uri,headers=headers)
  res=conn.getresponse()
  result.update(http=res.status,tls=True)
  loc=res.getheader("Location")
  if loc:
   u=urlsplit(loc)
   result["redirect"]=("reserve" if u.scheme=="https" and u.hostname==PAY and u.path==POINT and not u.query and not u.fragment else
    "main" if u.scheme=="https" and u.hostname==MAIN and u.path==POINT and not u.query and not u.fragment else
    "relative_product" if not u.scheme and not u.netloc and u.path==POINT and not u.query and not u.fragment else "other")
  if kind in {"flag","target","live"}:
   try:
    data=json.loads(res.read(16385))
    if kind=="flag" and type(data.get("independent")) is bool:result["independent"]=data["independent"]
    if kind=="target" and data.get("target") in {"main","reserve","hold","check"}:result["target"]=data["target"];result["ok"]=data.get("ok") is True
    if kind=="live":result["live"]=res.status==200 and data.get("status")=="ok"
   except (ValueError,TypeError,AttributeError):result["json"]="unconfirmed"
  if kind=="browser":
   body=res.read(131073).decode("utf-8",errors="replace")
   result["routingScriptPresent"]="router.js" in body
   result["legacyBrowserPage"]=res.status in (200,404) and result["routingScriptPresent"]
  if kind=="form":
   body=res.read(131073).decode("utf-8",errors="replace")
   result["formAvailable"]=res.status==200 and "Резервная оплата" in body and 'action="/pay"' in body and 'name="point"' in body and "ТЕСТОВЫЙ МАГАЗИН" not in body
 except (OSError,http.client.HTTPException,ValueError) as e:
  result["error"]=type(e).__name__
 finally:
  if conn:conn.close()
 result["elapsedMs"]=round((time.monotonic()-started)*1000)
 return result
def dns(host):
 try:return {"host":host,"addresses":sorted({v[4][0] for v in socket.getaddrinfo(host,443,type=socket.SOCK_STREAM)})[:16]}
 except OSError as e:return {"host":host,"error":type(e).__name__}
if __name__=="__main__":
 # Run main probes serially: do not create a burst against a sick Amvera.
 # DNS runs separately; no GET is followed to a product or payment service.
 with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
  lookup=pool.submit(lambda:[dns(h) for h in (MAIN,LEGACY,QR,PAY,ORIGIN,GATEWAY)])
  checks=[probe(c) for c in CHECKS]
  addresses=lookup.result()
 print("QR ROOT AUDIT: "+json.dumps({"readOnly":True,"paymentsCreated":0,"redirectsFollowed":0,"dns":addresses,"checks":checks,"actualOutageSimulated":False},ensure_ascii=False),flush=True)
