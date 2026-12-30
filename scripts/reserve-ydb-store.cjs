'use strict';
// YDB table-service adapter. Inject an authenticated session pool.
// The transaction must be serializable read-write; retry aborted transactions
// through the SDK session pool, never substitute a process-local Map.
const SCHEMA = 'CREATE TABLE reserve_events (event_key Utf8 NOT NULL, payload Utf8, PRIMARY KEY (event_key));';
// Scoped facade for the reserve adapters, all of which use executeQuery
// only. Cache compiled parameterized plans on the server, not result rows.
// Preserve the SDK's default transaction and retry semantics. The flag
// never declares a write idempotent or caches payment state locally.
function cachedQueryPool(pool,settings){
  if(typeof pool?.withSessionRetry!=='function'||settings?.keepInCache!==true||settings.idempotent!==false)throw Error('Explicit YDB plan cache settings required');
  return {withSessionRetry:fn=>pool.withSessionRetry(session=>fn({
    executeQuery:(sql,params)=>session.executeQuery(sql,params,undefined,settings)
  }))};
}
function createStore(pool,typed,{testNamespace=false}={}){
  if(typeof testNamespace!=='boolean')throw Error('Explicit test namespace required');
  if(!pool||typeof pool.withSessionRetry!=='function'||typeof typed?.utf8!=='function')throw Error('YDB session pool and typed values required');
  return {
    async insertIfAbsent(key,event){
      if(typeof key!=='string'||! /^(attempt:EM-[a-f0-9]{32}|paid:[a-zA-Z0-9-]{10,100})$/.test(key)||event.key!==key)throw Error('Invalid event key');
      // Test events can never use the live reconciliation key space.
      if(testNamespace){key='test:'+key;event={...event,key,test:true};}
      else if(event.test===true)throw Error('Test event requires test namespace');
      const payload=JSON.stringify(event);
      if(Buffer.byteLength(payload)>32768)throw Error('Event too large');
      return pool.withSessionRetry(async session=>{
        const result=await session.executeQuery(
          'DECLARE $key AS Utf8; DECLARE $payload AS Utf8; INSERT INTO reserve_events (event_key,payload) VALUES ($key,$payload);',
          {'$key':typed.utf8(key),'$payload':typed.utf8(payload)}
        );
        return result;
      }).then(()=>true).catch(error=>{
        // YDB PRECONDITION_FAILED is not sufficient to infer a duplicate.
        // Confirm existence with a separate read before suppressing the error.
        // ydb-sdk v5 uses a static status on the YdbError subclass.
        if(error?.constructor?.status!==400120 && error?.code!==400120 && error?.status!==400120)throw error;
        return pool.withSessionRetry(async session=>{
          const result=await session.executeQuery('DECLARE $key AS Utf8; SELECT event_key FROM reserve_events WHERE event_key=$key;',{'$key':typed.utf8(key)});
          if(result?.resultSets?.[0]?.rows?.length===1)return false;
          throw error;
        });
      });
    }
  };
}
// Operator-only read audit. No payloads, mutations, scans of unrelated tables,
// or raw provider/customer data. Prefix ranges use the indexed primary key.
// Counts are capped so this remains cheap even as the journal grows.
async function auditJournal(pool,typed,{order,paymentId}={}){
  if(!pool||typeof pool.withSessionRetry!=='function'||typeof typed?.utf8!=='function')throw Error('YDB session pool required');
  if(order!==undefined&&(typeof order!=='string'||!/^EM-[a-f0-9]{32}$/.test(order)))throw Error('Invalid order');
  if(paymentId!==undefined&&(typeof paymentId!=='string'||! /^[a-zA-Z0-9-]{10,100}$/.test(paymentId)))throw Error('Invalid payment ID');
  function rowCount(result,limit){
    const rows=result?.resultSets?.[0]?.rows;
    if(!Array.isArray(rows)||rows.length>limit)throw Error('Unexpected query result');
    return rows.length;
  }
  return pool.withSessionRetry(async session=>{
    async function prefix(start,end){
      const n=rowCount(await session.executeQuery(
        'DECLARE $start AS Utf8; DECLARE $end AS Utf8; SELECT event_key FROM reserve_events WHERE event_key >= $start AND event_key < $end ORDER BY event_key LIMIT 101;',
        {'$start':typed.utf8(start),'$end':typed.utf8(end)}
      ),101);
      return {count:Math.min(n,100),more:n>100};
    }
    async function exists(key){
      return rowCount(await session.executeQuery(
        'DECLARE $key AS Utf8; SELECT event_key FROM reserve_events WHERE event_key=$key;',
        {'$key':typed.utf8(key)}
      ),1)===1;
    }
    // Unprefixed keys are candidates only; their presence does not prove a
    // currently settled provider payment. A historical probe may be present.
    const liveAttempts=await prefix('attempt:','attempt;');
    const livePaid=await prefix('paid:','paid;');
    const testAttempts=await prefix('test:attempt:','test:attempt;');
    const testPaid=await prefix('test:paid:','test:paid;');
    const summary={liveAttempts,livePaid,testAttempts,testPaid};
    if(order!==undefined)summary.attemptRecorded=await exists('attempt:'+order);
    if(paymentId!==undefined)summary.paymentRecorded=await exists('paid:'+paymentId);
    return summary;
  });
}
// Bounded existence checks against the primary key. Use separate SELECT
// result sets in one parameterized request: no payload decoding, full scans,
// mutations or test-namespace keys. The SDK response shape is checked strictly.
async function lookupJournalPresence(pool,typed,keys){
  if(!pool||typeof pool.withSessionRetry!=='function'||typeof typed?.utf8!=='function')throw Error('YDB session pool required');
  if(!Array.isArray(keys)||keys.length>40||keys.some(k=>typeof k!=='string'||! /^(attempt:EM-[a-f0-9]{32}|paid:[a-zA-Z0-9-]{10,100})$/.test(k)))throw Error('Invalid event keys');
  const unique=[...new Set(keys)];
  if(!unique.length)return new Map();
  const params={},declarations=[],selects=[];
  for(const [i,key] of unique.entries()){
    const name='$k'+i;
    params[name]=typed.utf8(key);
    declarations.push('DECLARE '+name+' AS Utf8;');
    selects.push('SELECT event_key FROM reserve_events WHERE event_key='+name+';');
  }
  const result=await pool.withSessionRetry(session=>session.executeQuery([...declarations,...selects].join(' '),params));
  const sets=result?.resultSets;
  if(!Array.isArray(sets)||sets.length!==unique.length||
     sets.some(s=>!Array.isArray(s?.rows)||s.rows.length>1))throw Error('Unexpected query result');
  return new Map(unique.map((key,i)=>[key,sets[i].rows.length===1]));
}
module.exports={SCHEMA,createStore,auditJournal,lookupJournalPresence,cachedQueryPool};
