'use strict';
// YDB table-service adapter. Inject an authenticated session pool.
// The transaction must be serializable read-write; retry aborted transactions
// through the SDK session pool, never substitute a process-local Map.
const SCHEMA = 'CREATE TABLE reserve_events (event_key Utf8 NOT NULL, payload Utf8, PRIMARY KEY (event_key));';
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
module.exports={SCHEMA,createStore};
