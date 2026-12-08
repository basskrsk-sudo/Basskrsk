'use strict';
// A single master switch for the temporary suspension of automatic groomer
// tier reviews. Default OFF; no database read, timer or state migration.
function automaticTierReviewEnabled(env=process.env){
  return env.PARTNER_AUTO_TIER_REVIEW==='1';
}
function dailyTierReviewEnabled(env=process.env){
  return automaticTierReviewEnabled(env)&&env.PARTNER_DAILY_TIER_REVIEW==='1';
}
module.exports={automaticTierReviewEnabled,dailyTierReviewEnabled};
