'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Keep only a bounded number of bytes in Node's heap. Public documents and
// large pictures are served from disk; their content hashes stay in metadata.
// Amvera has a 130 MiB container. Keep a small hot set; larger assets
// still use the existing streaming path and all validators remain unchanged.
const DEFAULT_CACHE_BYTES = 2 * 1024 * 1024;
const DEFAULT_ASSET_BYTES = 256 * 1024;
const DEFAULT_CACHE_ENTRIES = 1024;
const DEFAULT_IDLE_MS = 5 * 60 * 1000;

// For streamed assets, hashing the whole file synchronously would block
// all API requests. Use filesystem identity for cache busting instead.
function digestMetadata(stat) {
  return digest(Buffer.from([stat.dev, stat.ino, stat.size,
    stat.mtimeMs, stat.ctimeMs].join(':')));
}

function digest(body) {
  return crypto.createHash('sha256').update(body).digest('hex').slice(0, 20);
}

function matchesEtag(header, etag) {
  return String(header || '').split(',').some(value => {
    const tag = value.trim();
    return tag === '*' || tag.replace(/^W\//, '') === etag.replace(/^W\//, '');
  });
}

function createStaticCache(publicDir, {
  maxCacheBytes = DEFAULT_CACHE_BYTES, maxAssetBytes = DEFAULT_ASSET_BYTES,
  maxEntries = DEFAULT_CACHE_ENTRIES, idleMs = DEFAULT_IDLE_MS, clock = Date.now
} = {}) {
  if (!Number.isFinite(idleMs) || idleMs <= 0 || typeof clock !== 'function')
    throw new RangeError('Invalid static cache idle timeout');
  const files = new Map();
  const MISSING = '__missing__';
  const maxResidentBytes = Math.max(0, Number(maxCacheBytes) || 0);
  const maxBufferedAssetBytes = Math.max(0, Number(maxAssetBytes) || 0);
  const maxResidentEntries = Number.isSafeInteger(maxEntries) && maxEntries >= 0
    ? maxEntries : DEFAULT_CACHE_ENTRIES;
  let cachedBytes = 0, idleEvictions = 0;

  function entryBytes(entry) {
    return (entry.body ? entry.body.length : 0) +
      (entry.rendered ? entry.rendered.body.length : 0);
  }

  function forget(filePath) {
    const previous = files.get(filePath);
    if (!previous) return;
    cachedBytes -= entryBytes(previous);
    files.delete(filePath);
  }

  function remember(filePath, entry) {
    forget(filePath);
    const bytes = entryBytes(entry);
    // Oversized representations can still be served to their caller but
    // must not stay resident. The metadata count is bounded as well.
    if (!maxResidentEntries || bytes > maxResidentBytes) return;
    entry.lastUsedAt = clock();
    files.set(filePath, entry);
    cachedBytes += bytes;
    while (cachedBytes > maxResidentBytes || files.size > maxResidentEntries) {
      forget(files.keys().next().value);
    }
  }

  // Never null out an entry held by an in-flight request: LRU eviction only
  // removes the map's reference. An older render cannot reinsert stale data.
  const readFlights = new Map();
  const renderFlights = new WeakMap();
  async function readAsync(filePath, statHint = null) {
    if (readFlights.has(filePath)) return readFlights.get(filePath);
    const job = (async () => {
      const stat = statHint || await fs.promises.stat(filePath);
      const stamp = stat.mtimeMs + ':' + stat.ctimeMs + ':' + stat.size;
      const ext = path.extname(filePath).toLowerCase();
      const transform = ext === '.html' || ext === '.css';
      const needsBody = stat.size <= maxBufferedAssetBytes || transform;
      const old = files.get(filePath);
      if (old && old.stamp === stamp) {
        old.lastUsedAt = clock();
        files.delete(filePath); files.set(filePath, old);
        return old;
      }
      const body = needsBody ? await fs.promises.readFile(filePath) : null;
      const entry = {
        stamp, body, version: body ? digest(body) : digestMetadata(stat),
        rendered: null, streamed: !needsBody
      };
      remember(filePath, entry);
      return entry;
    })();
    readFlights.set(filePath, job);
    try { return await job; }
    finally { if (readFlights.get(filePath) === job) readFlights.delete(filePath); }
  }

  async function replaceAsync(text, pattern, handler) {
    let out = '', cursor = 0, match;
    pattern.lastIndex = 0;
    while ((match = pattern.exec(text))) {
      out += text.slice(cursor, match.index) + await handler(match);
      cursor = match.index + match[0].length;
    }
    return out + text.slice(cursor);
  }

  async function assetVersionAsync(filePath, visiting) {
    try {
      if (path.extname(filePath).toLowerCase() === '.css' && !visiting.has(filePath))
        return (await renderedAsync(filePath, null, visiting)).version;
      return (await readAsync(filePath)).version;
    } catch (_) { return MISSING; }
  }

  async function versionUrlAsync(url, dependencies, visiting) {
    const parsed = new URL(url, 'https://static.local');
    if (parsed.pathname.startsWith('/images/uploads/')) return url;
    const filePath = path.resolve(publicDir, '.' + parsed.pathname);
    if (!filePath.startsWith(publicDir + path.sep)) return url;
    const version = await assetVersionAsync(filePath, visiting);
    dependencies.set(filePath, version);
    if (version === MISSING) return url;
    parsed.searchParams.set('v', version);
    const pathname = url.startsWith('/') ? parsed.pathname : parsed.pathname.slice(1);
    return pathname + parsed.search + parsed.hash;
  }

  async function versionHtmlAsync(html, dependencies, visiting) {
    const withImages = await replaceAsync(html,
      /(["'(])((?:\/?(?:images|fonts)\/)[^"'()\s\x60<>?\x24{}]+)(?:\?[^"'()\s\x60<>]*)?/g,
      async match => match[1] + await versionUrlAsync(match[2], dependencies, visiting));
    return replaceAsync(withImages,
      /((?:src|href)=["'])(\/?[^/"'<>\s?]+\.(?:css|js))(?:\?[^"'<>\s]*)?/g,
      async match => match[1] + await versionUrlAsync(match[2], dependencies, visiting));
  }

  async function renderedAsync(filePath, statHint = null, visiting = new Set(), knownEntry = null) {
    const entry = knownEntry || await readAsync(filePath, statHint);
    if (visiting.has(filePath)) return {body:entry.body,version:entry.version};
    // Share top-level rendering for the same file revision. Nested CSS
    // traversal must not await another root's flight (cyclic dependencies).
    const existing = renderFlights.get(entry);
    if (existing && visiting.size === 0) return existing;
    const job = (async () => {
      const nextVisiting = new Set(visiting);
      nextVisiting.add(filePath);
      const previous = entry.rendered;
      if (previous) {
        let upToDate = true;
        for (const [dependency, version] of previous.dependencies) {
          if (await assetVersionAsync(dependency, nextVisiting) !== version) {
            upToDate = false; break;
          }
        }
        if (upToDate) return previous;
      }
      // Only a dependency change requires rereading the original source.
      // Warm HTML/CSS retains one transformed buffer, not two copies.
      const source = entry.body || await fs.promises.readFile(filePath);
      const dependencies = new Map();
      const body = Buffer.from(await versionHtmlAsync(source.toString('utf8'),
        dependencies, nextVisiting));
      const next = {body,version:digest(body),dependencies};
      if (files.get(filePath) === entry) {
        remember(filePath, {...entry,body:null,rendered:next});
      }
      return next;
    })();
    if (!existing) renderFlights.set(entry, job);
    try { return await job; }
    finally { if (renderFlights.get(entry) === job) renderFlights.delete(entry); }
  }

  async function responseAsync(filePath, req, mime, statHint = null) {
    const entry = await readAsync(filePath, statHint);
    const ext = path.extname(filePath).toLowerCase();
    const representation = ext === '.html' || ext === '.css'
      ? await renderedAsync(filePath, statHint, new Set(), entry) : entry;
    return composeResponse(filePath, req, mime, representation);
  }

  function composeResponse(filePath, req, mime, representation) {
    const name = path.basename(filePath);
    const html = path.extname(filePath) === '.html';
    const css = path.extname(filePath) === '.css';
    const privatePage = html && name.startsWith('taiga-');
    // Do not let Telegram WebViews retain an old signed-login shell after a deploy.
    // Other HTML continues to use validating ETags, as before.
    const noStore = privatePage || name === 'miniapp.html' ||
      name === 'config.js' || name === 'sw.js' || name === 'analytics-metrika-frame.html';
    // Cache transformed HTML/CSS bytes and ETags; revalidate asset stamps.
    const body = representation.body;
    const representationVersion = representation.version;
    const etag = (body === null ? 'W/' : '') + '"' + representationVersion + '"';
    const version = new URL(req.url || '/', 'https://static.local').searchParams.get('v');
    const immutable = !html && version === representationVersion && !noStore;
    const headers = {
      'Content-Type': mime,
      'Cache-Control': noStore ? 'no-store' : immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    };
    if (!noStore) headers.ETag = etag;
    const notModified = !noStore && ['GET', 'HEAD'].includes(req.method) && matchesEtag(req.headers['if-none-match'], etag);
    return { status: notModified ? 304 : 200, headers, body, streamPath: body === null ? filePath : null };
  }

  // Called on the existing health sample. No new timer or filesystem work.
  // Active readers retain their representations; do not invalidate a render
  // or make a concurrent request rebuild a still-active cache entry.
  function pruneIdle() {
    const cutoff = clock() - idleMs;
    let removed = 0;
    for (const [filePath, entry] of files) {
      if (entry.lastUsedAt > cutoff || readFlights.has(filePath) || renderFlights.has(entry)) continue;
      forget(filePath);
      removed++;
    }
    idleEvictions += removed;
    return removed;
  }
  function stats() {
    return { resident_bytes: cachedBytes, limit_bytes: maxResidentBytes, entries: files.size,
      streamed_assets: [...files.values()].filter(entry => entry.streamed).length,
      idle_ttl_ms: idleMs, idle_evictions: idleEvictions };
  }
  return { responseAsync, stats, pruneIdle };
}

function uploadedImageResponse(stat,req,mime){
  const etag='W/"'+digestMetadata(stat)+'"';
  const notModified=['GET','HEAD'].includes(req.method)&&matchesEtag(req.headers?.['if-none-match'],etag);
  return {status:notModified?304:200,headers:{
    'Content-Type':mime,'Cache-Control':'public, max-age=300, must-revalidate','ETag':etag,
  }};
}
module.exports = { createStaticCache, matchesEtag, uploadedImageResponse };
