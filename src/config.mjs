import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SITE = process.env.RS_SITE || path.join(ROOT, 'site');
export const WAV = process.env.RS_WAV_DIR || path.join(ROOT, 'wav');
export const DATA = process.env.RS_DATA_DIR || path.join(ROOT, '.local-data');
export const DB_FILE = process.env.RS_DB || path.join(DATA, 'reverse-surfers.sqlite');
export const PORT = Number(process.env.PORT || 8123);
export const HOST = process.env.HOST || '0.0.0.0';

// ---- split deployment (Vercel frontend + Render backend) ------------------
// RS_CROSS_SITE=1 makes the session cookie a third-party cookie the browser
// accepts on the frontend origin (SameSite=None; Secure). Leave it off when
// the site and the API share an origin (the local all-in-one server).
const flag = (v) => /^(1|true|yes|on)$/i.test(String(v || ''));
export const CROSS_SITE = flag(process.env.RS_CROSS_SITE);
export const COOKIE_SECURE = CROSS_SITE || flag(process.env.RS_COOKIE_SECURE);
// The public frontend, only used for the root landing JSON and documentation.
export const PUBLIC_ORIGIN = String(process.env.RS_PUBLIC_ORIGIN || '').replace(/\/+$/, '');
// Credentialed CORS allowlist: exact origins or '*.example.com'. '*' (default)
// reflects any origin so Vercel preview deployments work out of the box.
export const ALLOWED_ORIGINS = String(process.env.RS_ALLOWED_ORIGINS || '*')
  .split(',').map(s => s.trim()).filter(Boolean);
export const BUILD = 'storm-20261117';
export const CLIENT = 'rs-20261117';
export const RELEASE = 'site-storm-20261117';
export const SESSION_COOKIE = 'rs_session';
export const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
export const READY_MS = 30_000;
export const COUNTDOWN_MS = 10_000;
export const LOAD_MS = 60_000;
export const ROUND_HARD_MS = 180_000;
export const DISCONNECT_MS = 45_000;
export const BOT_FILL_MS = Number(process.env.RS_BOT_FILL_MS || 8_000);

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export const CONFIG = readJson(path.join(ROOT, 'fixtures/config.json'), {
  version: 'reverse-local', ranks: [], placements: 5,
  season: { id: 'season-4', name: 'Season 4', started: Date.now() - 86400000, ended: null },
});
if (!Array.isArray(CONFIG.ranks) || !CONFIG.ranks.length) {
  CONFIG.ranks = [
    { name: 'Bronze', min: 0, max: 899 },
    { name: 'Silver', min: 900, max: 1199 },
    { name: 'Gold', min: 1200, max: 1499 },
    { name: 'Diamond', min: 1500, max: 1799 },
    { name: 'Champion', min: 1800, max: 2099 },
    { name: 'Grand Champion', min: 2100, max: 99999 },
  ];
}
export const PLACEMENTS = Number(CONFIG.placements || 5);
export const SHOP = readJson(path.join(ROOT, 'fixtures/shop_config.json'), { items: [], retiredItems: [], rotation: 'local' });
export const SUPPORT = readJson(path.join(ROOT, 'fixtures/support_config.json'), { enabled: false });
export const SEASON = readJson(path.join(ROOT, 'fixtures/season.json'), {
  id: 'season-4', name: 'Season 4', lengthMs: 1209600000, starting: false,
});
export const LEADERBOARD = readJson(path.join(ROOT, 'fixtures/leaderboard.json'), { players: [] });
export const SUPPORT_LEADERBOARD = readJson(path.join(ROOT, 'fixtures/support_leaderboard.json'), { players: [] });
export const ONLINE_SNAPSHOT = readJson(path.join(ROOT, 'fixtures/online.json'), { players: 0 });

export const ITEMS = {
  back: ['cape', 'eclipse', 'portal', 'night-black', 'night-white', 'tinso-gold', 'podium-gold', 'podium-silver', 'japan-neon', 'godsave', 'thunderhead', 'aurora', 'last-train', 'lighthouse', 'nebula', 'glitch', 'clover', 'storm-bolt', 'ember', 'frost', 'night-line', 'deep-reef', 'big-swell', 'first-snow', 'magma-core', 'prism', 'starfall'],
  aura: ['bat-black', 'sakura', 'lane-echo', 'step-ripple', 'snow-globe', 'rail-sparks', 'astral'],
  head: ['storm-crown', 'signal-helmet', 'coin-halo', 'rail-spike-crown', 'pulse-cans', 'lightning-rod', 'night-conductor', 'gale-beanie', 'headless', 'headless-holly'],
  trail: ['lane-echo', 'step-ripple', 'rail-sparks'],
};
export const BEST_RATING = 3000;
export const EXTRA_ITEMS = {
  back: [
    ['aurora-veil', 'Aurora Veil'], ['solar-flare', 'Solar Flare'], ['lunar-ice', 'Lunar Ice'], ['cyber-wave', 'Cyber Wave'],
    ['retro-grid', 'Retro Grid'], ['void-walker', 'Void Walker'], ['neon-drip', 'Neon Drip'], ['golden-hour', 'Golden Hour'],
    ['storm-chaser', 'Storm Chaser'], ['pixel-rain', 'Pixel Rain'], ['red-alert', 'Red Alert'], ['ocean-drift', 'Ocean Drift'],
    ['candy-rush', 'Candy Rush'], ['shadow-step', 'Shadow Step'], ['plasma-core', 'Plasma Core'], ['quartz', 'Quartz Cape'],
    ['wildfire', 'Wildfire'], ['blue-hour', 'Blue Hour'], ['star-map', 'Star Map'], ['chrome-heart', 'Chrome Heart'],
  ],
  aura: [
    ['galaxy', 'Galaxy Aura'], ['toxic', 'Toxic Aura'], ['ember-glow', 'Ember Glow'], ['ice-mist', 'Ice Mist'],
    ['royal', 'Royal Aura'], ['glitch-pulse', 'Glitch Pulse'], ['sunburst', 'Sunburst'], ['mint', 'Mint Aura'],
    ['violet', 'Violet Aura'], ['blood-moon', 'Blood Moon'], ['static', 'Static Aura'], ['rainbow', 'Rainbow Aura'],
  ],
  head: [
    ['neon-halo', 'Neon Halo'], ['pixel-crown', 'Pixel Crown'], ['astro-helmet', 'Astro Helmet'], ['demon-horns', 'Demon Horns'],
    ['angel-ring', 'Angel Ring'], ['cyber-visor', 'Cyber Visor'], ['jester', 'Jester Hat'], ['top-hat', 'Top Hat'],
    ['bucket', 'Bucket Hat'], ['fox-ears', 'Fox Ears'], ['crown-jewels', 'Crown Jewels'], ['wizard-hat', 'Wizard Hat'],
  ],
  trail: [
    ['rainbow-trail', 'Rainbow Trail'], ['fire-trail', 'Fire Trail'], ['ice-trail', 'Ice Trail'], ['void-trail', 'Void Trail'],
    ['gold-trail', 'Gold Trail'], ['glitch-trail', 'Glitch Trail'], ['bubble-trail', 'Bubble Trail'], ['lightning-trail', 'Lightning Trail'],
  ],
};
for (const slot of Object.keys(EXTRA_ITEMS)) for (const [id] of EXTRA_ITEMS[slot]) ITEMS[slot].push(id);
export const COSMETIC_NAMES = Object.fromEntries(Object.entries(EXTRA_ITEMS).flatMap(([slot, list]) => list.map(([id, name]) => [id, { slot, name }])));
export const BEST_BADGES = ['team', 'moderator', 'creator', 'supporter', 'top-supporter', 'nitro', 'pumpkin'];
export const BEST_SEASONS = [
  { seasonId: 'season-4', seasonName: 'Season 4', position: 1 },
  { seasonId: 'season-3', seasonName: 'Season 3', position: 2 },
  { seasonId: 'season-2', seasonName: 'Season 2', position: 3 },
  { seasonId: 'season-1', seasonName: 'Season 1', position: 10 },
];
export const OWNED = [...new Set([...ITEMS.back, ...ITEMS.aura, ...ITEMS.head, ...ITEMS.trail])];

export const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webp': 'image/webp',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.wasm': 'application/wasm', '.unityweb': 'application/vnd.unity',
  '.mp4': 'video/mp4', '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.map': 'application/json',
  '.unity3d': 'application/octet-stream', '.resource': 'application/octet-stream', '.dat': 'application/octet-stream',
};

export const BOT_NAMES = ['Nova', 'Echo', 'Mako', 'Rook', 'Vega', 'Kite', 'Onyx', 'Lumen', 'Flux', 'Sable'];
