import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DB_FILE, DATA, PLACEMENTS, BEST_RATING } from './config.mjs';
import { checkPassword, hashPassword, newId, newSalt, readJson, readSessionToken, validSessionToken } from './security.mjs';

const DEMO_SALT = 'reverse-surfers-demo-v1';

const MATCH_COLUMNS = [
  'id', 'series_id', 'kind', 'status', 'mode', 'blitz', 'wins_required', 'seed', 'round_number',
  'created_at', 'started', 'ready_deadline', 'load_deadline', 'finished_at', 'winner_id',
  'mode_how', 'custom_room', 'rematch_of', 'share_code', 'state',
];

function parse(v, fallback) { try { return v ? JSON.parse(v) : fallback; } catch { return fallback; } }
function now() { return Date.now(); }

export class Store {
  constructor(file = DB_FILE) {
    fs.mkdirSync(DATA, { recursive: true });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = OFF;
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, salt TEXT NOT NULL DEFAULT '',
        hash TEXT NOT NULL DEFAULT '', rating INTEGER NOT NULL DEFAULT 800, placements INTEGER NOT NULL DEFAULT 0,
        wins INTEGER NOT NULL DEFAULT 0, losses INTEGER NOT NULL DEFAULT 0, skin INTEGER NOT NULL DEFAULT 0,
        equipped TEXT NOT NULL DEFAULT 'cape', aura TEXT NOT NULL DEFAULT 'none', head TEXT NOT NULL DEFAULT 'none',
        trail TEXT NOT NULL DEFAULT 'none', best_distance REAL NOT NULL DEFAULT 0, total_distance REAL NOT NULL DEFAULT 0,
        role TEXT NOT NULL DEFAULT 'player', is_creator INTEGER NOT NULL DEFAULT 0, is_moderator INTEGER NOT NULL DEFAULT 0,
        is_bot INTEGER NOT NULL DEFAULT 0, coins INTEGER NOT NULL DEFAULT 999999, created_at INTEGER NOT NULL,
        session_version INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS matches (
        id TEXT PRIMARY KEY, series_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, mode TEXT NOT NULL,
        blitz INTEGER NOT NULL DEFAULT 0, wins_required INTEGER NOT NULL DEFAULT 3, seed INTEGER NOT NULL DEFAULT 0,
        round_number INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, started INTEGER NOT NULL DEFAULT 0,
        ready_deadline INTEGER NOT NULL DEFAULT 0, load_deadline INTEGER NOT NULL DEFAULT 0, finished_at INTEGER NOT NULL DEFAULT 0,
        winner_id TEXT, mode_how TEXT, custom_room TEXT, rematch_of TEXT, share_code TEXT, state TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS match_players (
        match_id TEXT NOT NULL, user_id TEXT NOT NULL, side INTEGER NOT NULL DEFAULT 0, ready INTEGER NOT NULL DEFAULT 0,
        claimed_token TEXT, claimed_at INTEGER NOT NULL DEFAULT 0, last_seen INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (match_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS frames (
        match_id TEXT NOT NULL, round_number INTEGER NOT NULL, user_id TEXT NOT NULL, seq INTEGER NOT NULL,
        t REAL NOT NULL DEFAULT 0, m REAL NOT NULL DEFAULT 0, data TEXT NOT NULL, received_at INTEGER NOT NULL,
        PRIMARY KEY (match_id, round_number, user_id, seq)
      );
      CREATE TABLE IF NOT EXISTS chat (
        id TEXT PRIMARY KEY, match_id TEXT NOT NULL, user_id TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS friendships (
        id TEXT PRIMARY KEY, from_id TEXT NOT NULL, to_id TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
        UNIQUE (from_id, to_id)
      );
      CREATE TABLE IF NOT EXISTS challenges (
        id TEXT PRIMARY KEY, from_id TEXT NOT NULL, to_id TEXT NOT NULL, mode TEXT NOT NULL, wins_required INTEGER NOT NULL DEFAULT 3,
        status TEXT NOT NULL, match_id TEXT, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, read INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS trades (
        id TEXT PRIMARY KEY, from_id TEXT NOT NULL, to_id TEXT NOT NULL, give_json TEXT NOT NULL, ask_json TEXT NOT NULL,
        status TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS custom_rooms (
        code TEXT PRIMARY KEY, host_id TEXT NOT NULL, guest_id TEXT, wins INTEGER NOT NULL, mode TEXT NOT NULL,
        stage TEXT NOT NULL, series_id TEXT, match_id TEXT, again_host INTEGER NOT NULL DEFAULT 0,
        again_guest INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_matches_created ON matches(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_match_players_user ON match_players(user_id);
      CREATE INDEX IF NOT EXISTS idx_frames_round ON frames(match_id, round_number, user_id, seq);
      CREATE INDEX IF NOT EXISTS idx_chat_match ON chat(match_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_challenges_to ON challenges(to_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_friendships_to ON friendships(to_id, created_at DESC);
    `);
    try { this.db.exec('ALTER TABLE matches ADD COLUMN share_code TEXT'); } catch { /* already there */ }
    try { this.db.exec('ALTER TABLE users ADD COLUMN coins INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }
    try { this.db.exec('ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }
    this.migrate();
    this.promoteAll();
  }

  migrate() {
    const count = this.db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
    if (count > 0) { this.normalizeDemo(); return; }
    const old = readJson(path.join(DATA, 'accounts.json'), { users: {} });
    const users = Object.values(old.users || {});
    const insert = this.db.prepare(`INSERT OR IGNORE INTO users
      (id,name,salt,hash,rating,placements,wins,losses,skin,equipped,aura,head,trail,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const u of users) {
      insert.run(u.id || newId('local-'), u.name, u.salt || '', u.hash || '', u.rating ?? 800,
        u.placements ?? PLACEMENTS, u.wins ?? 0, u.losses ?? 0, u.skin ?? 0, u.equipped || 'cape',
        u.aura || 'none', u.head || 'none', u.trail || 'none', u.createdAt || now());
    }
    if (!users.length) {
      const salt = DEMO_SALT;
      this.db.prepare(`INSERT INTO users (id,name,salt,hash,rating,placements,created_at)
        VALUES (?,?,?,?,800,?,?)`).run('local-surfer', 'Surfer', salt, hashPassword('surfer1234', salt), PLACEMENTS, now());
    }
    console.log('Seeded local account: Surfer / surfer1234');
    this.normalizeDemo();
  }

  // The demo account is the one that must survive a Render restart. Its salt
  // used to be random, so a lost database recreated it with a different hash
  // and every cookie signed with the old hash stopped working. If the password
  // is still the default, pin the salt once; a custom password is left alone.
  normalizeDemo() {
    const demo = this.userByName('Surfer');
    if (!demo || demo.id !== 'local-surfer' || demo.salt === DEMO_SALT) return;
    if (!checkPassword('surfer1234', demo)) return;
    this.db.prepare('UPDATE users SET salt = ?, hash = ? WHERE id = ?')
      .run(DEMO_SALT, hashPassword('surfer1234', DEMO_SALT), demo.id);
  }

  close() { try { this.db.close(); } catch {} }

  // ---- users --------------------------------------------------------------
  userById(id) { return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) || null; }
  userByName(name) { return this.db.prepare('SELECT * FROM users WHERE name = ? COLLATE NOCASE').get(String(name)) || null; }
  allUsers() { return this.db.prepare('SELECT * FROM users WHERE is_bot = 0 ORDER BY rating DESC, name').all(); }
  searchUsers(name, limit = 12) {
    return this.db.prepare('SELECT * FROM users WHERE is_bot = 0 AND name LIKE ? COLLATE NOCASE ORDER BY rating DESC LIMIT ?')
      .all(`${String(name)}%`, limit);
  }
  createUser({ name, password, id, salt, hash, rating = BEST_RATING, placements = PLACEMENTS, isBot = 0, role = 'player' }) {
    const uid = id || newId('local-');
    const s = salt || newSalt();
    const h = hash || hashPassword(password || '', s);
    this.db.prepare(`INSERT INTO users (id,name,salt,hash,rating,placements,role,is_bot,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(uid, name, s, h, rating, placements, role, isBot ? 1 : 0, now());
    return this.userById(uid);
  }
  updateUser(id, fields) {
    const allowed = ['name', 'rating', 'placements', 'wins', 'losses', 'skin', 'equipped', 'aura', 'head', 'trail',
      'best_distance', 'total_distance', 'role', 'is_creator', 'is_moderator', 'coins'];
    const keys = Object.keys(fields).filter(k => allowed.includes(k));
    if (!keys.length) return this.userById(id);
    const sql = `UPDATE users SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`;
    this.db.prepare(sql).run(...keys.map(k => fields[k]), id);
    return this.userById(id);
  }
  setPassword(id, password) {
    const salt = newSalt();
    this.db.prepare('UPDATE users SET salt = ?, hash = ?, session_version = session_version + 1 WHERE id = ?')
      .run(salt, hashPassword(password, salt), id);
    this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  }
  createSession(token, userId, expiresAt) {
    this.db.prepare('INSERT INTO sessions (token,user_id,expires_at,created_at) VALUES (?,?,?,?)').run(token, userId, expiresAt, now());
  }
  sessionUser(token) {
    if (!token) return null;
    const row = this.db.prepare('SELECT user_id, expires_at FROM sessions WHERE token = ?').get(token);
    if (row && row.expires_at >= now()) return this.userById(row.user_id);
    const parsed = readSessionToken(token);
    if (!parsed || parsed.exp < now()) return null;
    const user = this.userById(parsed.userId);
    return user && validSessionToken(token, user) ? user : null;
  }
  deleteSession(token) { this.db.prepare('DELETE FROM sessions WHERE token = ?').run(token); }
  deleteSessionsFor(userId) {
    this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    this.db.prepare('UPDATE users SET session_version = session_version + 1 WHERE id = ?').run(userId);
  }
  promoteAll() {
    this.db.prepare('UPDATE users SET rating = ?, placements = ?, coins = MAX(coins, 999999) WHERE is_bot = 0').run(BEST_RATING, PLACEMENTS);
  }
  allRanked() {
    return this.db.prepare('SELECT * FROM users WHERE is_bot = 0 AND placements >= 5 ORDER BY rating DESC, wins DESC, name COLLATE NOCASE').all();
  }
  rankedPosition(userId) {
    const rows = this.allRanked();
    const i = rows.findIndex(u => u.id === userId);
    return i < 0 ? null : i + 1;
  }

  // ---- matches ------------------------------------------------------------
  saveMatch(m) {
    const values = MATCH_COLUMNS.map(k => {
      if (k === 'state') return JSON.stringify(m.state || {});
      if (k === 'blitz') return m.blitz ? 1 : 0;
      return m[k] ?? null;
    });
    this.db.prepare(`INSERT OR REPLACE INTO matches (${MATCH_COLUMNS.join(',')}) VALUES (${MATCH_COLUMNS.map(() => '?').join(',')})`).run(...values);
    return m;
  }
  getMatch(id) {
    const r = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(id);
    if (!r) return null;
    r.state = parse(r.state, {});
    r.blitz = !!r.blitz;
    return r;
  }
  getMatchByShare(code) {
    const r = this.db.prepare('SELECT * FROM matches WHERE share_code = ?').get(String(code));
    if (!r) return null;
    r.state = parse(r.state, {});
    r.blitz = !!r.blitz;
    return r;
  }
  matchesForUser(userId, limit = 30, cursor = 0) {
    const rows = this.db.prepare(`SELECT m.* FROM matches m JOIN match_players p ON p.match_id = m.id
      WHERE p.user_id = ? AND (? = 0 OR m.created_at < ?) ORDER BY m.created_at DESC LIMIT ?`).all(userId, cursor || 0, cursor || 0, limit);
    return rows.map(r => { r.state = parse(r.state, {}); r.blitz = !!r.blitz; return r; });
  }
  addMatchPlayer(matchId, userId, side = 0) {
    this.db.prepare('INSERT OR IGNORE INTO match_players (match_id,user_id,side) VALUES (?,?,?)').run(matchId, userId, side);
  }
  matchPlayers(matchId) {
    return this.db.prepare(`SELECT p.*, u.name, u.rating, u.role, u.is_bot, u.is_creator, u.is_moderator, u.created_at
      FROM match_players p JOIN users u ON u.id = p.user_id WHERE p.match_id = ? ORDER BY p.side`).all(matchId);
  }
  updateMatchPlayer(matchId, userId, fields) {
    const allowed = ['ready', 'claimed_token', 'claimed_at', 'last_seen', 'side'];
    const keys = Object.keys(fields).filter(k => allowed.includes(k));
    if (!keys.length) return;
    this.db.prepare(`UPDATE match_players SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE match_id = ? AND user_id = ?`)
      .run(...keys.map(k => fields[k]), matchId, userId);
  }
  matchPlayer(matchId, userId) {
    return this.db.prepare('SELECT * FROM match_players WHERE match_id = ? AND user_id = ?').get(matchId, userId) || null;
  }

  // ---- frames / chat ------------------------------------------------------
  addFrames(matchId, round, userId, frames) {
    const stmt = this.db.prepare('INSERT OR REPLACE INTO frames (match_id,round_number,user_id,seq,t,m,data,received_at) VALUES (?,?,?,?,?,?,?,?)');
    for (const f of frames || []) {
      const seq = Number(f.seq) || 0;
      stmt.run(matchId, round, userId, seq, Number(f.t) || 0, Number(f.m) || 0, JSON.stringify(f), now());
    }
  }
  frames(matchId, round, userId = null) {
    const rows = userId
      ? this.db.prepare('SELECT * FROM frames WHERE match_id = ? AND round_number = ? AND user_id = ? ORDER BY seq').all(matchId, round, userId)
      : this.db.prepare('SELECT * FROM frames WHERE match_id = ? AND round_number = ? ORDER BY seq').all(matchId, round);
    return rows.map(r => ({ ...r, data: parse(r.data, {}) }));
  }
  maxMeters(matchId, round, userId) {
    const rows = this.db.prepare('SELECT m FROM frames WHERE match_id = ? AND round_number = ? AND user_id = ? ORDER BY m DESC LIMIT 1').all(matchId, round, userId);
    return rows[0]?.m || 0;
  }
  addChat(id, matchId, userId, text) {
    this.db.prepare('INSERT INTO chat (id,match_id,user_id,text,created_at) VALUES (?,?,?,?,?)').run(id, matchId, userId, text, now());
    return this.db.prepare('SELECT c.*, u.name FROM chat c JOIN users u ON u.id = c.user_id WHERE c.id = ?').get(id);
  }
  chats(matchId) {
    return this.db.prepare('SELECT c.*, u.name FROM chat c JOIN users u ON u.id = c.user_id WHERE c.match_id = ? ORDER BY c.created_at').all(matchId);
  }

  // ---- social -------------------------------------------------------------
  friendsFor(userId) {
    return this.db.prepare(`SELECT f.*, u.name AS other_name, u.rating AS other_rating, u.role AS other_role
      FROM friendships f JOIN users u ON u.id = CASE WHEN f.from_id = ? THEN f.to_id ELSE f.from_id END
      WHERE f.from_id = ? OR f.to_id = ? ORDER BY f.created_at DESC`).all(userId, userId, userId);
  }
  friendship(id) { return this.db.prepare('SELECT * FROM friendships WHERE id = ?').get(id) || null; }
  friendshipBetween(a, b) {
    return this.db.prepare(`SELECT * FROM friendships WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)`).get(a, b, b, a) || null;
  }
  addFriend(from, to) {
    const id = newId('fr-');
    this.db.prepare('INSERT INTO friendships (id,from_id,to_id,status,created_at) VALUES (?,?,?,?,?)').run(id, from, to, 'pending', now());
    return this.friendship(id);
  }
  updateFriend(id, status) { this.db.prepare('UPDATE friendships SET status = ? WHERE id = ?').run(status, id); }
  deleteFriend(id) { this.db.prepare('DELETE FROM friendships WHERE id = ?').run(id); }
  challengesFor(userId) {
    return this.db.prepare(`SELECT c.*, f.name AS from_name, f.rating AS from_rating, t.name AS to_name, t.rating AS to_rating
      FROM challenges c JOIN users f ON f.id = c.from_id JOIN users t ON t.id = c.to_id
      WHERE c.from_id = ? OR c.to_id = ? ORDER BY c.created_at DESC`).all(userId, userId);
  }
  challenge(id) { return this.db.prepare('SELECT * FROM challenges WHERE id = ?').get(id) || null; }
  addChallenge(from, to, mode, wins) {
    const id = newId('ch-');
    this.db.prepare('INSERT INTO challenges (id,from_id,to_id,mode,wins_required,status,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, from, to, mode, wins, 'pending', now());
    return this.challenge(id);
  }
  updateChallenge(id, status, matchId = null) {
    this.db.prepare('UPDATE challenges SET status = ?, match_id = ? WHERE id = ?').run(status, matchId, id);
  }
  notificationsFor(userId) {
    return this.db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 80').all(userId)
      .map(n => ({ ...n, payload: parse(n.payload, {}), read: !!n.read }));
  }
  addNotification(userId, kind, payload) {
    const id = newId('no-');
    this.db.prepare('INSERT INTO notifications (id,user_id,kind,payload,created_at) VALUES (?,?,?,?,?)')
      .run(id, userId, kind, JSON.stringify(payload), now());
    return id;
  }
  readNotification(userId, id) { this.db.prepare('UPDATE notifications SET read = 1 WHERE id = ? AND user_id = ?').run(id, userId); }
  tradesFor(userId) {
    return this.db.prepare(`SELECT t.*, f.name AS from_name, u.name AS to_name FROM trades t
      JOIN users f ON f.id = t.from_id JOIN users u ON u.id = t.to_id
      WHERE t.from_id = ? OR t.to_id = ? ORDER BY t.created_at DESC`).all(userId, userId)
      .map(t => ({ ...t, give: parse(t.give_json, []), ask: parse(t.ask_json, []) }));
  }
  trade(id) { return this.db.prepare('SELECT * FROM trades WHERE id = ?').get(id) || null; }
  addTrade(from, to, give, ask) {
    const id = newId('tr-');
    this.db.prepare('INSERT INTO trades (id,from_id,to_id,give_json,ask_json,status,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, from, to, JSON.stringify(give || []), JSON.stringify(ask || []), 'pending', now());
    return this.trade(id);
  }
  updateTrade(id, status) { this.db.prepare('UPDATE trades SET status = ? WHERE id = ?').run(status, id); }

  // ---- custom rooms -------------------------------------------------------
  static roomFromRow(r) {
    if (!r) return null;
    return {
      code: r.code, hostId: r.host_id, guestId: r.guest_id, wins: r.wins, mode: r.mode,
      stage: r.stage, seriesId: r.series_id, matchId: r.match_id, againHost: !!r.again_host,
      againGuest: !!r.again_guest, expiresAt: r.expires_at, createdAt: r.created_at,
    };
  }
  customGet(code) {
    return Store.roomFromRow(this.db.prepare('SELECT * FROM custom_rooms WHERE code = ?').get(code));
  }
  customForUser(userId) {
    return Store.roomFromRow(this.db.prepare('SELECT * FROM custom_rooms WHERE host_id = ? OR guest_id = ? ORDER BY created_at DESC LIMIT 1').get(userId, userId));
  }
  customSave(room) {
    this.db.prepare(`INSERT OR REPLACE INTO custom_rooms
      (code,host_id,guest_id,wins,mode,stage,series_id,match_id,again_host,again_guest,expires_at,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(room.code, room.hostId, room.guestId || null, room.wins, room.mode,
      room.stage, room.seriesId || null, room.matchId || null, room.againHost ? 1 : 0, room.againGuest ? 1 : 0,
      room.expiresAt, room.createdAt);
    return room;
  }
  customDelete(code) { this.db.prepare('DELETE FROM custom_rooms WHERE code = ?').run(code); }
}
