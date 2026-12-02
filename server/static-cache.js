'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Keep only a bounded number of bytes in Node's heap. Public documents and
// large pictures are served from disk; their content hashes stay in metadata.
const DEFAULT_CACHE_BYTES = 6 * 1024 * 1024;
const DEFAULT_ASSET_BYTES = 256 * 1024;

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

function createStaticCache(publicDir, { maxCacheBytes = DEFAULT_CACHE_BYTES, maxAssetBytes = DEFAULT_ASSET_BYTES } = {}) {
  const files = new Map();
  const MISSING = '__missing__';
  const maxResidentBytes = Math.max(0, Number(maxCacheBytes) || 0);
  const maxBufferedAssetBytes = Math.max(0, Number(maxAssetBytes) || 0);
  let cachedBytes = 0;

  function entryBytes(entry) {
    return (entry.body ? entry.body.length : 0) +
      (entry.rendered ? entry.rendered.body.length : 0);
  }

  function trim(protectedPath) {
    // Evict only byte buffers, not tiny ETag metadata. The protected file may
    // temporarily exceed a tiny test budget while its HTML is being rendered.
    for (const [filePath, entry] of files) {
      if (cachedBytes <= maxResidentBytes) break;
      if (filePath === protectedPath) continue;
      cachedBytes -= entryBytes(entry);
      entry.body = null;
      entry.rendered = null;
    }
  }

  function remember(filePath, entry) {
    const previous = files.get(filePath);
    if (previous) cachedBytes -= entryBytes(previous);
    files.delete(filePath);
    files.set(filePath, entry);
    cachedBytes += entryBytes(entry);
    trim(filePath);
  }

  // HTTP requests use only asynchronous file metadata and reads.
  const readFlights = new Map();
  const renderFlights = new Map();
  async function readAsync(filePath, statHint = null) {
    if (readFlights.has(filePath)) return readFlights.get(filePath);
    const job = (async () => {
      const stat = statHint || await fs.promises.stat(filePath);
      const stamp = stat.mtimeMs + ':' + stat.ctimeMs + ':' + stat.size;
      const ext = path.extname(filePath).toLowerCase();
      const needsBody = stat.size <= maxBufferedAssetBytes || ext === '.html' || ext === '.css';
      const old = files.get(filePath);
      if (old && old.stamp === stamp) {
        files.delete(filePath); files.set(filePath, old);
        if (needsBody && old.body === null) {
          const body = await fs.promises.readFile(filePath);
          // A cache entry could have been replaced by a concurrent request.
          if (files.get(filePath) === old) {
            old.body = body; cachedBytes += body.length;
            trim(filePath);
          }
        }
        return old;
      }
      const body = needsBody ? await fs.promises.readFile(filePath) : null;
      const entry = {stamp, body, version: body ? digest(body) : digestMetadata(stat), rendered: null};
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

  async function renderedAsync(filePath, statHint = null, visiting = new Set()) {
    const entry = await readAsync(filePath, statHint);
    if (visiting.has(filePath)) return {body:entry.body,version:entry.version};
    if (renderFlights.has(filePath)) return renderFlights.get(filePath);
    const job = (async () => {
      const nextVisiting = new Set(visiting);
      nextVisiting.add(filePath);
      if (entry.rendered) {
        let upToDate = true;
        for (const [dependency, version] of entry.rendered.dependencies) {
          if (await assetVersionAsync(dependency, nextVisiting) !== version) {
            upToDate = false; break;
          }
        }
        if (upToDate) return entry.rendered;
      }
      const dependencies = new Map();
      const body = Buffer.from(await versionHtmlAsync(entry.body.toString('utf8'),
        dependencies, nextVisiting));
      const next = {body,version:digest(body),dependencies};
      if (entry.rendered) cachedBytes -= entry.rendered.body.length;
      entry.rendered = next;
      cachedBytes += body.length;
      trim(filePath);
      return next;
    })();
    renderFlights.set(filePath, job);
    try { return await job; }
    finally { if (renderFlights.get(filePath) === job) renderFlights.delete(filePath); }
  }

  async function responseAsync(filePath, req, mime, statHint = null) {
    const entry = await readAsync(filePath, statHint);
    const ext = path.extname(filePath).toLowerCase();
    const representation = ext === '.html' || ext === '.css'
      ? await renderedAsync(filePath, statHint) : entry;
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
      name === 'config.js' || name === 'sw.js';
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

  function stats() {
    return { resident_bytes: cachedBytes, limit_bytes: maxResidentBytes, entries: files.size,
      streamed_assets: [...files.values()].filter(entry => entry.body === null).length };
  }
  return { responseAsync, stats };
}

module.exports = { createStaticCache, matchesEtag };
