'use strict';
// Historical import compatibility only. Individual rates are not recalculated.
async function checkAndUpgradePartnerTier(){return null;}
async function checkAllPartnerTiers(){}
function createDailyTierReviewJob(){return checkAllPartnerTiers;}
function dailyTierReviewCandidates(){return [];}
function getTierProgress(partnerId){
 const partner=require('./db').prepare('SELECT partner_type,commission_rate FROM partners WHERE id=?').get(partnerId);
 return partner?{retired:true,partner_type:partner.partner_type,currentRate:partner.commission_rate,nextTier:null,inGracePeriod:false,pendingDowngradeApproval:null}:null;
}
module.exports={checkAndUpgradePartnerTier,checkAllPartnerTiers,createDailyTierReviewJob,dailyTierReviewCandidates,getTierProgress};
