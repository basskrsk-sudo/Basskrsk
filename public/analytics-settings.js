// Public configuration, shared by browser and Node; never put secrets here.
// 'off' = no external requests; 'shadow' = consented parallel collection;
// 'external' = stop local open/checkout writes at the reviewed UTC cutoff.
// Keep firstCutoverUtc after rollback so historic gaps cannot look complete.
(function(root){
  'use strict';
  const settings=Object.freeze({
    // Shadow only: merge this change after the real isolated SDK preflight.
    mode:'shadow',
    counterId:'115279045',
    firstCutoverUtc:'',
  });
  if(typeof module==='object'&&module.exports)module.exports=settings;
  else root.HvostAnalyticsSettings=settings;
})(typeof globalThis!=='undefined'?globalThis:this);
