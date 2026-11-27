import crypto from 'node:crypto';
import fs from 'node:fs';
import { CONFIG, OWNED, PLACEMENTS, SESSION_COOKIE, SESSION_MS, LEADERBOARD, BEST_BADGES, BEST_SEASONS, BEST_RATING, CROSS_SITE, COOKIE_SECURE } from './config.mjs';

export function newId(prefix = '') {
  return prefix + crypto.randomUUID();
}
export function newToken() { return crypto.randomBytes(32).toString('hex'); }

// Stateless sessions: the cookie carries userId, expiry and a version, signed
// with the account's own password hash. The SQLite row still exists while the
// process lives (logout can revoke it), but a Render restart that loses the
// database no longer signs everyone out: the seeded account is recreated with
// the same id and a deterministic salt, so the same cookie verifies again.
export function newSessionToken(user, ttl = SESSION_MS) {
  const exp = Date.now() + Math.max(60_000, Number(ttl) || SESSION_MS);
  const payload = `${user.id}.${exp}.${Number(user.session_version) || 0}`;
  const sig = crypto.createHmac('sha256', String(user.hash || '')).update(payload).digest('base64url');
  return `${Buffer.from(payload).toString('base64url')}.${sig}`;
}
export function readSessionToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2) return null;
  let payload;
  try { payload = Buffer.from(parts[0], 'base64url').toString('utf8'); } catch { return null; }
  const fields = payload.split('.');
  if (fields.length < 3) return null;
  const version = Number(fields.pop());
  const exp = Number(fields.pop());
  const userId = fields.join('.');
  if (!userId || !Number.isFinite(exp) || !Number.isFinite(version)) return null;
  return { userId, exp, version, sig: parts[1], payload };
}
export function validSessionToken(token, user) {
  const parsed = readSessionToken(token);
  if (!parsed || !user || parsed.userId !== user.id || parsed.exp < Date.now()) return false;
  if (parsed.version !== (Number(user.session_version) || 0)) return false;
  const got = Buffer.from(parsed.sig);
  const want = Buffer.from(crypto.createHmac('sha256', String(user.hash || '')).update(parsed.payload).digest('base64url'));
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
export function newSalt() { return crypto.randomBytes(16).toString('hex'); }
export function hashPassword(password, salt) { return crypto.scryptSync(String(password), salt, 64).toString('hex'); }
export function checkPassword(password, user) {
  try { return crypto.timingSafeEqual(Buffer.from(hashPassword(password, user.salt), 'hex'), Buffer.from(user.hash, 'hex')); }
  catch { return false; }
}

// A short-lived ticket for the WebSocket handshake. The page is on Vercel and
// the socket on Render, so the browser cannot send an HttpOnly SameSite=Lax
// cookie there. The page asks the same-origin /api/ws-ticket (proxied by
// Vercel) and puts the ticket in the socket URL; it expires in 60 seconds.
const WS_SECRET = process.env.RS_SECRET || crypto.randomBytes(32).toString('hex');
const WS_TTL_MS = 60_000;
function signWs(payload) { return crypto.createHmac('sha256', WS_SECRET).update(payload).digest('base64url'); }
export function wsTicket(userId, ttl = WS_TTL_MS) {
  const exp = Date.now() + Math.max(5_000, Number(ttl) || WS_TTL_MS);
  const payload = `${userId}.${exp}`;
  return { ticket: `${Buffer.from(payload).toString('base64url')}.${signWs(payload)}`, exp };
}
export function readWsTicket(ticket) {
  const parts = String(ticket || '').split('.');
  if (parts.length !== 2) return null;
  let payload;
  try { payload = Buffer.from(parts[0], 'base64url').toString('utf8'); } catch { return null; }
  const at = payload.lastIndexOf('.');
  if (at < 1) return null;
  const userId = payload.slice(0, at);
  const exp = Number(payload.slice(at + 1));
  if (!userId || !Number.isFinite(exp) || exp < Date.now()) return null;
  const got = Buffer.from(parts[1]);
  const want = Buffer.from(signWs(payload));
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  return userId;
}
export function cookieValue(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1));
  }
  return null;
}
export function sessionCookie(token, maxAge = SESSION_MS / 1000) {
  const sameSite = CROSS_SITE ? 'None' : 'Lax';
  const secure = COOKIE_SECURE ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; SameSite=${sameSite}; Max-Age=${maxAge}${secure}`;
}
export function json(res, code, body, headers = {}) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(data);
}
export async function body(req, limit = 5_000_000) {
  let size = 0; const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) { const e = new Error('body too large'); e.status = 413; throw e; }
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { const e = new Error('invalid json'); e.status = 400; throw e; }
}
export function rankFor(rating) {
  const ranks = [...(CONFIG.ranks || [])].sort((a, b) => (a.min || 0) - (b.min || 0));
  let out = ranks[0] || { name: 'Bronze', min: 0 };
  for (const r of ranks) if (rating >= (r.min || 0)) out = r;
  return out.name || 'Bronze';
}
export function positionFor(user) {
  const p = (LEADERBOARD.players || []).find(x => String(x.name).toLowerCase() === String(user.name).toLowerCase());
  return p?.position ?? null;
}
export function publicUser(u) {
  const rating = Math.max(Number(u.rating) || 0, BEST_RATING);
  return {
    id: u.id, name: u.name, rating, rank: rankFor(rating), placements: Number(u.placements) || 0,
    position: null, wins: Number(u.wins) || 0, losses: Number(u.losses) || 0,
    role: u.role || 'player', isCreator: true, isSupporter: true, isTopSupporter: true,
    isTeam: true, isNitro: true, badges: [...BEST_BADGES], discordBadges: ['booster', 'bug-finder'],
    isModerator: false, canBan: false, coins: Math.max(999999, Number(u.coins) || 0),
    seasonBadges: BEST_SEASONS.map(x => ({ ...x })), createdAt: u.created_at || Date.now(),
    ...(u.is_bot ? { bot: true } : {}),
  };
}
export function profileOf(u) {
  const wins = Number(u.wins) || 0, losses = Number(u.losses) || 0, matches = wins + losses;
  const rating = Math.max(Number(u.rating) || 0, BEST_RATING);
  return {
    player: publicUser(u),
    ranked: { wins, losses, matches, winRate: matches ? wins / matches : 0, rating },
    bestDistance: Number(u.best_distance) || 0,
    totalDistance: Number(u.total_distance) || 0,
    seasons: { peak: { rating: Math.max(rating, BEST_RATING), rank: rankFor(Math.max(rating, BEST_RATING)), season: 'Season 4' } },
    discordBadges: ['booster', 'bug-finder'],
  };
}
export function inventoryOf(u) {
  return {
    owned: OWNED,
    copies: Object.fromEntries(OWNED.map(id => [id, 1])),
    equipped: u.equipped || 'cape',
    aura: u.aura || 'none',
    head: u.head || 'none',
    trail: u.trail || 'none',
  };
}
export function lookOf(u) {
  return { skin: Number(u.skin) || 0, back: u.equipped || 'cape', aura: u.aura || 'none', head: u.head || 'none', trail: u.trail || 'none' };
}
export function sanitizeName(name) { return String(name || '').trim(); }
export function validName(name) { return /^[A-Za-z0-9_-]{3,16}$/.test(name); }
export function readJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } }
