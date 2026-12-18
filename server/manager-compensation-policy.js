'use strict';
// Effective from the requested transition (19 Dec 2026 05:13:23 Krasnoyarsk).
// Orders retain the old contractual treatment if created BEFORE this instant.
// The existing schema has created_at, not a universal payment timestamp.
// Never rewrite historical commission rates or actual payout ledgers.
const MANAGER_HOURLY_FROM_UTC='2026-12-18 22:13:23';
const MANAGER_HOURLY_RATE_RUB=250;
function managerCommissionRateAt(createdAt,legacyRate){
  const stamp=String(createdAt||'').replace('T',' ').slice(0,19);
  return stamp && stamp>=MANAGER_HOURLY_FROM_UTC?0:Number(legacyRate||0);
}
module.exports={MANAGER_HOURLY_FROM_UTC,MANAGER_HOURLY_RATE_RUB,managerCommissionRateAt};
