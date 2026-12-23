// Public configuration, shared by browser and Node; never put secrets here.
// SDK mode: 'off' = no external SDK; 'shadow' = consented parallel collection;
// 'external' = stop local open/checkout writes at the reviewed UTC cutoff.
// Keep firstCutoverUtc after rollback so historic gaps cannot look complete.
(function(root){
  'use strict';
  const settings=Object.freeze({
    // Counter created 2026-12-22; keep off until provider privacy review.
    mode:'off',
    counterId:'115279045',
    firstCutoverUtc:'',
    // Owner approved a bounded QR pilot. This is capability, not activation:
    // server credentials, fixed UTC expiry and preview availability are required.
    mpQrShadow:true,
  });
  if(typeof module==='object'&&module.exports)module.exports=settings;
  else root.HvostAnalyticsSettings=settings;
})(typeof globalThis!=='undefined'?globalThis:this);
