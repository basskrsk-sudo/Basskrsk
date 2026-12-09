'use strict';
// A single live list supplies both the public options and the default selection.
// Only id and name cross the public API boundary; owner/partner phones stay internal.
function normalizedPhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 10) return digits;
  if (digits.length === 11 && /^[78]/.test(digits)) return digits.slice(1);
  return null;
}

function chooseDefaultGroomer(partners,loadOwner) {
  if (partners.length === 1) {
    return { partner: partners[0], source: 'auto_single' };
  }
  if (partners.length < 2) return { partner: null, source: null };

  const owner = loadOwner();
  if (!owner) return { partner: null, source: null };

  if (owner.groomer_partner_id != null) {
    const selected = partners.find(p => Number(p.id) === Number(owner.groomer_partner_id));
    // If an explicitly linked groomer was moved/deactivated, do not silently
    // pay another partner. An admin must repair the association.
    return { partner: selected || null, source: selected ? 'auto_owner_link' : null };
  }

  const phone = normalizedPhone(owner.phone);
  if (!phone) return { partner: null, source: null };
  const matching = partners.filter(p => normalizedPhone(p.phone) === phone);
  return {
    partner: matching.length === 1 ? matching[0] : null,
    source: matching.length === 1 ? 'auto_owner_phone' : null,
  };
}
function loadFirstActiveOwner(database,pointId) {
  return database.prepare(
    'SELECT id,phone,groomer_partner_id FROM salon_owners ' +
    'WHERE point_id=? AND active=1 ORDER BY id LIMIT 1'
  ).get(pointId);
}
function readPublicGroomerChoices(database,pointId) {
  const rows=database.prepare(
    'SELECT id,full_name,phone FROM partners WHERE point_id=? AND active=1 ORDER BY full_name'
  ).all(pointId);
  const suggestion=chooseDefaultGroomer(rows,()=>loadFirstActiveOwner(database,pointId));
  return {
    partners:rows.map(({id,full_name})=>({id,full_name})),
    default_partner_id:suggestion.partner?suggestion.partner.id:null,
    default_source:suggestion.source,
  };
}
function hasActiveGroomerPhone(database,pointId,phone) {
  const digits=String(phone||'').replace(/\D/g,'').slice(-10);
  if(digits.length<10)return false;
  return !!database.prepare(
    'SELECT 1 FROM partners WHERE point_id=? AND active=1 AND phone_last10=? LIMIT 1'
  ).get(pointId,digits);
}
module.exports={normalizedPhone,chooseDefaultGroomer,loadFirstActiveOwner,readPublicGroomerChoices,hasActiveGroomerPhone};
