'use strict';
// Same input recognition for lazy dispatch and the actual importer.
// The full importer still owns all validation, authorization and CRM writes.
const {extractYandexLink}=require('./yandex-map-input');
const COMMAND = /^\/(?:contact|2gis|gis)(?:@[a-z0-9_]{3,50})?(?:\s+([\s\S]*))?$/i;
const URL_IN_TEXT = /(?:https?:\/\/)?(?:go\.|www\.)?2gis\.(?:ru|com)\/[^\s|<>"']+/i;
function stripLink(s) {
  return String(s || '').trim().replace(/[.,;!?…)\]\u00bb]+$/, '');
}
function extractLink(text) {
  const found=String(text||'').match(URL_IN_TEXT);
  if (!found) return null;
  return stripLink(found[0]);
}
function extractAnyLink(text) {
  const yandex=extractYandexLink(text);
  const dgis=extractLink(text);
  if(yandex && dgis) return null; // Ambiguous: ask for a single source.
  return yandex || dgis;
}

module.exports={COMMAND,stripLink,extractAnyLink};
