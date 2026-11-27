import fs from 'node:fs';
import path from 'node:path';
import { SITE, WAV, MIME, ALLOWED_ORIGINS, PUBLIC_ORIGIN } from './config.mjs';

// Credentialed CORS for the split deployment (Vercel frontend, Render API).
// The session cookie is cross-site (SameSite=None; Secure), so the answer must
// name the caller's exact origin and allow credentials; '*' is not enough.
function allowedOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return null;
  if (!ALLOWED_ORIGINS.length || ALLOWED_ORIGINS.includes('*')) return origin;
  for (const allowed of ALLOWED_ORIGINS) {
    if (allowed === origin) return origin;
    if (allowed.startsWith('*.') && origin.endsWith(allowed.slice(1))) return origin;
  }
  return null;
}

function applyCors(req, res) {
  const origin = allowedOrigin(req);
  if (!origin) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Ranked-Release, X-Ranked-Shop, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return true;
  }
  return false;
}

function safePath(urlPath) {
  let p;
  try { p = decodeURIComponent(urlPath.split('?')[0]); } catch { p = '/'; }
  if (p === '/' || !p) p = '/index.html';
  const rel = path.normalize(p).replace(/^([/\\])+/, '');
  const full = path.resolve(SITE, rel);
  const root = path.resolve(SITE);
  return full === root || full.startsWith(root + path.sep) ? full : null;
}

function cacheFor(full, req) {
  if (req.url?.includes('/game/releases/')) return 'public, max-age=31536000, immutable';
  if (/\.(wasm|unityweb|data|resource|bundle)$/.test(full)) return 'public, max-age=604800';
  if (/\.(js|css|webp|png|jpg|jpeg|gif|svg|ico|woff2?)$/.test(full)) return 'public, max-age=3600';
  return 'no-cache';
}

export function serveStatic(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }); return res.end();
  }
  let full = safePath(req.url || '/');
  if (!full) { res.writeHead(403); return res.end('Forbidden'); }
  let stat;
  try { stat = fs.statSync(full); } catch { res.writeHead(404); return res.end('Not found'); }
  if (stat.isDirectory()) {
    full = path.join(full, 'index.html');
    try { stat = fs.statSync(full); } catch { res.writeHead(404); return res.end('Not found'); }
  }
  const type = MIME[path.extname(full).toLowerCase()] || 'application/octet-stream';
  const headers = {
    'Content-Type': type,
    'Cache-Control': cacheFor(full, req),
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Accept-Ranges': 'bytes',
  };
  const range = req.headers.range;
  if (range && /^bytes=\d*-\d*$/.test(range)) {
    const [a, b] = range.slice(6).split('-');
    let start = a ? Number(a) : 0;
    let end = b ? Number(b) : stat.size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end)) { res.writeHead(416); return res.end(); }
    start = Math.max(0, start); end = Math.min(stat.size - 1, end);
    if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
    headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    headers['Content-Length'] = end - start + 1;
    res.writeHead(206, headers);
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(full, { start, end }).pipe(res);
  }
  headers['Content-Length'] = stat.size;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(full).pipe(res);
}

function serveWav(req, res, urlPath) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }); return res.end(); }
  let rel;
  try { rel = decodeURIComponent(urlPath); } catch { res.writeHead(400); return res.end('Bad path'); }
  if (!/\.wav$/i.test(rel)) { res.writeHead(404); return res.end('Not found'); }
  const root = path.resolve(WAV);
  const full = path.resolve(root, rel.replace(/^[/\\]+/, ''));
  if (full !== root && !full.startsWith(root + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  let stat;
  try { stat = fs.statSync(full); } catch { res.writeHead(404); return res.end('Not found'); }
  if (!stat.isFile()) { res.writeHead(404); return res.end('Not found'); }
  const headers = {
    'Content-Type': MIME['.wav'], 'Cache-Control': 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'cross-origin',
    'Accept-Ranges': 'bytes',
  };
  const range = req.headers.range;
  if (range && /^bytes=\d*-\d*$/.test(range)) {
    const [a, b] = range.slice(6).split('-');
    let start = a ? Number(a) : 0, end = b ? Number(b) : stat.size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end)) { res.writeHead(416); return res.end(); }
    start = Math.max(0, start); end = Math.min(stat.size - 1, end);
    if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
    headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    headers['Content-Length'] = end - start + 1;
    res.writeHead(206, headers);
    return req.method === 'HEAD' ? res.end() : fs.createReadStream(full, { start, end }).pipe(res);
  }
  headers['Content-Length'] = stat.size;
  res.writeHead(200, headers);
  return req.method === 'HEAD' ? res.end() : fs.createReadStream(full).pipe(res);
}

export function createHttpServer(http, app) {
  return http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const api = url.pathname.startsWith('/api/') || url.pathname.startsWith('/sfx/') || url.pathname === '/healthz' || url.pathname === '/__local/info';
    if (api && applyCors(req, res)) return;
    if (url.pathname === '/' && !fs.existsSync(path.join(SITE, 'index.html'))) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, name: 'Reverse Surfers backend', frontend: PUBLIC_ORIGIN || null, now: Date.now() }));
    }
    if (url.pathname.startsWith('/sfx/')) return serveWav(req, res, url.pathname.slice(5));
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, name: 'Reverse Surfers', now: Date.now() }));
    }
    if (url.pathname === '/__local/info') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({
        localPreview: true, name: 'Reverse Surfers', backend: 'sqlite', discord: false,
        passGrant: false, voiceRelay: true,
      }));
    }
    if (url.pathname.startsWith('/api/')) return app.handle(req, res, url);
    return serveStatic(req, res);
  });
}
