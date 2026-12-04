'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const folder = path.join(__dirname, '..', 'public');
const read = name => fs.readFileSync(path.join(folder, name), 'utf8');

test('mini-app has a standalone role-gated bottom map tab using the same site map', () => {
  const html = read('miniapp.html');
  const work = read('telegram-20261127/miniapp-work.js');
  const css = read('miniapp-network-map.css');
  assert.match(html, /id="mapPage" class="hide"/);
  assert.match(html, /class="tab hide" type="button" data-view="map"/);
  assert.match(html, /miniapp-network-map\.js\?v=1/);
  assert.match(html, /miniapp-network-map\.css\?v=1/);
  assert.match(html, /partner-network-map\.js\?v=10/);
  assert.ok(html.indexOf('src="/config.js"') < html.indexOf('src="/telegram-20261127/partner-network-map.js?v=10"'));
  assert.ok(html.indexOf('src="/telegram-20261127/partner-network-map.js?v=10"') < html.indexOf('src="/telegram-20261127/miniapp-network-map.js?v=1"'));
  assert.match(html, /HvostMiniAppNetworkMap\.available\(\)/);
  assert.match(html, /HvostMiniAppNetworkMap\.close\(\)/);
  assert.match(html, /HvostMiniAppNetworkMap\.open\(target\)/);
  assert.match(html, /HvostMiniAppNetworkMap\.refresh\(\)/);
  assert.match(html, /state\.view==='map'/);
  assert.match(html, /window\.HvostMiniAppOpenLeadFromMap/);
  assert.match(work, /window\.HvostMiniAppGoMap\(role\)/);
  assert.match(css, /#mapPage \.hm-map-canvas/);
  assert.match(read('telegram-20261127/partner-network-map.js'), /data-map-name-search/);
  assert.doesNotThrow(() => new Function(read('telegram-20261127/miniapp-network-map.js')));
  assert.doesNotThrow(() => new Function(read('telegram-20261127/partner-network-map.js')));
});

function makeHarness(telegram=false) {
  const status = {verified: false, accounts: []};
  const events = {}, sessions = [], widgets = [], visited = [];
  const mountNode = {};
  const root = {
    innerHTML: '',
    replaceChildren() { this.innerHTML = ''; },
    addEventListener(name, callback) { events[name] = callback; },
    querySelector(query) { return query === '[data-mini-map-mount]' ? mountNode : null; }
  };
  const identity = {
    getStatus() { return status; },
    async session(role) { sessions.push(role); return {role, token: 'token-for-' + role}; }
  };
  const window = {
    HvostMiniAppIdentity: identity,
    TAIGA_CONFIG: {YANDEX_MAPS_API_KEY: 'test-public-map-key'},
    HvostMiniAppOpenLeadFromMap(id, role) { visited.push([id, role]); },
    HvostPartnerNetworkMap: {
      mount(node, options) {
        const widget = {node, options, destroyed: false, destroy() { this.destroyed = true; }};
        widgets.push(widget);
        return widget;
      }
    }
  };
  const document = {getElementById(id) { return id === 'mapPage' ? root : null; }};
  vm.runInNewContext(read(telegram?'telegram-20261127/miniapp-network-map.js':'miniapp-network-map.js'), {window, document});
  return {api: window.HvostMiniAppNetworkMap, status, events, sessions, widgets,
    visited, window, root, mountNode};
}

test('non-staff, unverified Telegram accounts never receive a map session or token', async () => {
  const h = makeHarness();
  assert.equal(h.api.available(), false);
  await h.api.open();
  assert.equal(h.sessions.length, 0);
  h.status.verified = true;
  h.status.accounts = [{role: 'customer'}, {role: 'partner'}, {role: 'owner'}];
  assert.equal(h.api.available(), false);
  await h.api.open();
  assert.equal(h.sessions.length, 0);
  assert.equal(h.widgets.length, 0);
});

test('verified staff mini-app map loads on demand, reuses role scope, and releases resources on exit', async () => {
  const h = makeHarness();
  h.status.verified = true;
  h.status.accounts = [{role: 'customer'}, {role: 'manager'}];
  assert.equal(h.api.available(), true);
  await h.api.open();
  assert.deepEqual(h.sessions, ['manager']);
  assert.equal(h.widgets.length, 1);
  const first = h.widgets[0];
  assert.equal(first.node, h.mountNode);
  assert.equal(first.options.token(), 'token-for-manager');
  assert.equal(first.options.maxInitialGeocode, 35);
  first.options.onOpenLead(13);
  assert.equal(h.visited.length, 1);
  assert.equal(h.visited[0][0], 13);
  assert.equal(h.visited[0][1], 'manager');

  h.api.close();
  assert.equal(first.destroyed, true);
  assert.equal(first.options.token(), '');
  first.options.onOpenLead(17);
  assert.equal(h.visited.length, 1, 'old callbacks cannot navigate after map is closed');
  assert.equal(h.root.innerHTML, '');
});

test('verified administrator can use admin scope, never silently escalates manager-only account', async () => {
  const h = makeHarness();
  h.status.verified = true;
  h.status.accounts = [{role: 'manager'}];
  await h.api.open('admin');
  assert.equal(h.sessions[0], 'manager', 'requested unavailable role cannot elevate permissions');
  h.api.close();
  h.status.accounts = [{role: 'manager'}, {role: 'admin'}];
  h.status.preferredRole = 'manager';
  await h.api.open('admin');
  assert.equal(h.sessions[1], 'admin');
  assert.equal(h.widgets[1].options.token(), 'token-for-admin');
  h.status.accounts = [{role: 'customer'}];
  assert.equal(h.widgets[1].options.token(), '');
  h.api.close();
});

test('map widget supports small initial geocoding batch on mobile and full map remains available on site', () => {
  const script = read('partner-network-map.js');
  assert.match(script, /var initialLimit = Number\(options\.maxInitialGeocode\)/);
  assert.match(script, /initialLimit = Number\.isFinite\(initialLimit\)/);
  assert.match(script, /limit: initialLimit/);
  assert.match(script, /state\.limit \+= initialLimit/);
  assert.match(script, /candidate_ids/);
  assert.match(script, /colorKey/);
});


test('lazy map is never loaded for unverified users, and closing an in-flight load prevents mounting', async () => {
  const h=makeHarness();
  const map=h.window.HvostPartnerNetworkMap;
  delete h.window.HvostPartnerNetworkMap;
  let loads=0,release;
  h.window.HvostMiniAppModules={load(name){
    assert.equal(name,'network-map');
    loads++;
    return new Promise(resolve=>{release=()=>{
      h.window.HvostPartnerNetworkMap=map;resolve(map);
    };});
  }};
  await h.api.open('manager');
  assert.equal(loads,0);
  h.status.verified=true;
  h.status.accounts=[{role:'owner'}];
  await h.api.open();
  assert.equal(loads,0);
  h.status.accounts=[{role:'manager'}];
  const pending=h.api.open('manager');
  // Flush the cross-context identity session before checking the load.
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(loads,1);
  h.api.close();
  release();
  await pending;
  assert.equal(h.widgets.length,0);
  assert.equal(h.root.innerHTML,'');
  await h.api.open('manager');
  assert.equal(loads,1);
  assert.equal(h.widgets.length,1);
  assert.equal(h.widgets[0].options.token(),'token-for-manager');
});

test('failed lazy map load displays a retry action and never mounts without the module', async()=>{
  const h=makeHarness();
  const map=h.window.HvostPartnerNetworkMap;
  delete h.window.HvostPartnerNetworkMap;
  h.status.verified=true;h.status.accounts=[{role:'admin'}];
  let attempts=0;
  h.window.HvostMiniAppModules={async load(){
    if(++attempts===1)throw Error('Network unavailable');
    h.window.HvostPartnerNetworkMap=map;
  }};
  await h.api.open('admin');
  assert.match(h.root.innerHTML,/data-mini-map-retry/);
  assert.equal(h.widgets.length,0);
  await h.api.open('admin');
  assert.equal(attempts,2);
  assert.equal(h.widgets.length,1);
  assert.equal(h.widgets[0].options.token(),'token-for-admin');
});

test('restored November Telegram map still enforces verified manager scope', async()=>{
  const h=makeHarness(true);
  await h.api.open('admin');
  assert.equal(h.sessions.length,0);
  h.status.verified=true;h.status.accounts=[{role:'manager'}];
  await h.api.open('admin');
  assert.deepEqual(h.sessions,['manager']);
  assert.equal(h.widgets.length,1);
  h.api.close();
  assert.equal(h.widgets[0].destroyed,true);
});
