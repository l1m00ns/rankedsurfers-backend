import crypto from 'node:crypto';
import {
  BUILD, CLIENT, CONFIG, LEADERBOARD, PLACEMENTS,
  RELEASE, SESSION_COOKIE, SESSION_MS, SHOP, SUPPORT, SUPPORT_LEADERBOARD, SEASON,
  BOT_NAMES, BEST_RATING, COSMETIC_NAMES, ITEMS,
} from './config.mjs';
import {
  body, checkPassword, cookieValue, hashPassword,   inventoryOf, json, lookOf, newSessionToken, newToken, profileOf, publicUser, rankFor, sanitizeName, sessionCookie, validName, wsTicket,
} from './security.mjs';
import { buildMatchView } from './views.mjs';
import { MatchService } from './match-service.mjs';
import { SocialService } from './social-service.mjs';
import { CustomService } from './custom-service.mjs';

const now = () => Date.now();
const enc = (x) => encodeURIComponent(String(x));

export class App {
  constructor(store, hub) {
    this.store = store;
    this.hub = hub;
    this.queue = new Map();
    this.cooldowns = new Map();
    this.voiceRooms = new Map();
    const io = {
      match: (userId, view) => hub.user(userId, { type: 'match', match: view }),
      room: (matchId, msg, opts) => hub.room(matchId, msg, opts),
      user: (userId, msg) => hub.user(userId, msg),
      chat: (matchId, message) => {
        for (const p of store.matchPlayers(matchId)) hub.user(p.user_id, { type: 'match-chat', matchId, message });
      },
      complete: (match) => { this.custom.onComplete(match); },
      started: (match) => { this.onMatchStarted(match); },
    };
    this.matches = new MatchService(store, io);
    this.social = new SocialService(store, hub, this);
    this.custom = new CustomService(store, hub, this);
    hub.onMessage = (conn, msg) => this.onWs(conn, msg);
    hub.onClose = (conn) => this.onClose(conn);
  }

  async user(req) {
    return this.store.sessionUser(cookieValue(req, SESSION_COOKIE));
  }

  positionOf(user) { try { return this.store.rankedPosition(user.id); } catch { return null; } }
  meView(user) { const p = publicUser(user); p.position = this.positionOf(user); return p; }
  leaderboardRows() {
    return this.store.allRanked().map((u, i) => ({ ...publicUser(u), position: i + 1, rank: rankFor(Math.max(Number(u.rating) || 0, BEST_RATING)) }));
  }
  // Who is really connected right now: one entry per account with an open lobby socket. No snapshots, no bots.
  onlinePlayers() {
    const list = [];
    for (const id of this.hub.lobby.keys()) {
      const u = this.store.userById(id);
      if (!u || u.is_bot) continue;
      const p = publicUser(u);
      list.push({ id: p.id, name: p.name, rating: p.rating, rank: p.rank });
    }
    return list.sort((a, b) => (b.rating - a.rating) || a.name.localeCompare(b.name));
  }

  activeMatch(userId) {
    return this.store.matchesForUser(userId, 20).find(m => ['ready', 'running'].includes(m.status)) || null;
  }

  view(id, userId) { return this.matches.view(id, userId); }

  onMatchStarted(match) {
    if (match.kind !== 'custom' || !match.custom_room) return;
    const room = this.store.customGet(match.custom_room);
    if (room) { room.stage = 'playing'; this.store.customSave(room); this.custom.send(room); }
  }

  onClose(conn) {
    if (conn?.kind !== 'lobby') return;
    this.queueLeave(conn.user);   // a closed tab must not leave a ghost place in the real-player queue
    for (const [matchId, room] of this.voiceRooms) {
      const entry = room.get(conn.user.id);
      if (!entry) continue;
      entry.on = false; entry.sid = null;
      this.voiceState(matchId);
      if ([...room.values()].every(x => !x.on)) this.voiceRooms.delete(matchId);
    }
  }

  voiceSignal(conn, msg) {
    if (conn.kind !== 'lobby') return;
    const matchId = String(msg.matchId || '');
    if (!matchId || !this.store.matchPlayer(matchId, conn.user.id)) return;
    const m = this.store.getMatch(matchId);
    if (!m || !['ready', 'running'].includes(m.status)) return;
    let room = this.voiceRooms.get(matchId);
    if (!room) { room = new Map(); this.voiceRooms.set(matchId, room); }
    let entry = room.get(conn.user.id);
    if (!entry) { entry = { on: false, sid: null }; room.set(conn.user.id, entry); }
    if (msg.op === 'opt') {
      entry.on = !!msg.on;
      entry.sid = msg.sid || entry.sid;
      this.voiceState(matchId);
      return;
    }
    if (msg.op === 'state') { this.voiceState(matchId); return; }
    if (!entry.on || !entry.sid || msg.sid !== entry.sid) return;
    const other = this.store.matchPlayers(matchId).map(p => p.user_id).find(id => id !== conn.user.id);
    if (!other) return;
    const otherEntry = room.get(other);
    if (!otherEntry?.on || !otherEntry.sid) return;
    if (msg.op === 'rtc') this.hub.lobbyUser(other, { type: 'voice', op: 'rtc', from: conn.user.id, sid: entry.sid, data: msg.data });
    else if (msg.op === 'talk') this.hub.lobbyUser(other, { type: 'voice', op: 'talk', from: conn.user.id, sid: entry.sid, on: !!msg.on });
  }

  voiceState(matchId) {
    const m = this.store.getMatch(matchId);
    if (!m) return;
    const room = this.voiceRooms.get(matchId);
    const players = this.store.matchPlayers(matchId).map(p => p.user_id);
    for (const id of players) {
      const other = players.find(x => x !== id);
      const me = room?.get(id) || { on: false, sid: null };
      const them = room?.get(other) || { on: false, sid: null };
      const both = !!(me.on && them.on && me.sid && them.sid);
      this.hub.lobbyUser(id, {
        type: 'voice', op: 'state', matchId, me: id, sid: me.sid, other,
        themSid: them.sid, on: both, series: m.series_id,
        why: both ? '' : 'waiting',
      });
    }
  }

  onWs(conn, msg) {
    const user = conn.user;
    if (msg.type === 'voice') { this.voiceSignal(conn, msg); return; }
    const matchId = msg.matchId || conn.matchId;
    if (!matchId) return;
    const member = this.store.matchPlayer(matchId, user.id);
    if (!member) {
      if (msg.requestId) this.hub.ack(conn, msg.requestId, null, 'Not in this match', 403);
      return;
    }
    if (msg.type === 'telemetry') {
      try {
        const result = this.matches.telemetry(matchId, user.id, msg.token, msg.frames);
        if (msg.requestId) this.hub.ack(conn, msg.requestId, result);
      } catch (e) {
        if (msg.requestId) this.hub.ack(conn, msg.requestId, null, e.message || 'Telemetry refused', e.status || 500);
      }
      return;
    }
    if (msg.type === 'run-start') {
      this.hub.room(matchId, { ...msg, type: 'run-start', playerId: user.id }, { except: user.id });
      return;
    }
    if (msg.type === 'input') {
      const key = msg.input?.key;
      if (!['L', 'R', 'U', 'D'].includes(key)) return;
      this.hub.room(matchId, {
        type: 'rival', matchId, playerId: user.id, key,
        seq: Number(msg.input?.seq) || 0, t: Number(msg.input?.t) || 0,
      }, { except: user.id });
      return;
    }
    if (msg.type === 'progress') {
      this.matches.score(matchId, user.id, msg.frame || {});
      return;
    }
    if (msg.type === 'finish') {
      try { this.matches.finish(matchId, user.id, msg.token, msg.reason); } catch {}
      return;
    }
    if (msg.type === 'ping') this.hub.send(conn, { type: 'pong', t: now() });
  }

  async handle(req, res, url) {
    try { return await this.route(req, res, url); }
    catch (e) {
      if (!res.headersSent) json(res, e.status || 500, { error: e.message || 'Reverse Surfers server error' });
      else res.destroy();
    }
  }

  async route(req, res, url) {
    const p = url.pathname;
    const method = req.method || 'GET';
    const user = await this.user(req);

    // ---- public ------------------------------------------------------------
    if (p === '/api/config') {
      return json(res, 200, {
        ...CONFIG, name: 'Reverse Surfers', brand: 'Reverse Surfers',
        build: BUILD, client: CLIENT, release: RELEASE,
        turnstileSiteKey: null, gameAvailable: true, allOwned: true, bestRating: BEST_RATING,
        cosmetics: Object.entries(COSMETIC_NAMES).map(([id, c]) => ({ id, ...c })),
      });
    }
    if (p === '/api/online') {
      const list = this.onlinePlayers();
      return json(res, 200, { players: list.length, list, updatedAt: now() });
    }
    if (p === '/api/season') return json(res, 200, { ...SEASON, serverNow: now(), starting: false });
    if (p === '/api/client-signals') { res.writeHead(204, { 'Cache-Control': 'no-store' }); return res.end(); }
    if (p === '/api/support/config') return json(res, 200, SUPPORT);
    if (p === '/api/support/stripe/config') return json(res, 200, { enabled: false });
    if (p === '/api/support/leaderboard') return json(res, 200, { players: this.leaderboardRows().slice(0, 20).map(p => ({ ...p, totalCents: 0 })) });
    if (p.startsWith('/api/shared-replays/')) return this.sharedReplay(req, res, p.slice('/api/shared-replays/'.length));
    if (p === '/api/leaderboard/page' && method === 'POST') {
      const b = await body(req);
      const offset = Math.max(0, Number(b.offset) || 0), limit = Math.min(100, Math.max(1, Number(b.limit) || 100));
      const all = this.leaderboardRows();
      return json(res, 200, { players: all.slice(offset, offset + limit), nextOffset: offset + Math.min(limit, all.length - offset), hasMore: offset + limit < all.length });
    }
    if (p === '/api/leaderboard/search' && method === 'POST') {
      const b = await body(req);
      const q = String(b.name || '').trim().toLowerCase();
      const all = this.leaderboardRows();
      return json(res, 200, q.length < 3 ? [] : all.filter(x => String(x.name).toLowerCase().includes(q)).slice(0, 20));
    }
    if (p === '/api/leaderboard' && method === 'GET') return json(res, 200, { players: this.leaderboardRows() });

    // ---- auth --------------------------------------------------------------
    if (p === '/api/auth/register' && method === 'POST') {
      const b = await body(req);
      const name = sanitizeName(b.name);
      if (!validName(name)) return json(res, 400, { error: 'Use 3–16 letters, numbers or underscores.' });
      if (String(b.password || '').length < 8) return json(res, 400, { error: 'Use at least 8 characters.' });
      if (this.store.userByName(name)) return json(res, 409, { error: 'That name is taken.' });
      let u;
      try { u = this.store.createUser({ name, password: String(b.password) }); }
      catch { return json(res, 409, { error: 'That name is taken.' }); }
      const token = newSessionToken(u);
      this.store.createSession(token, u.id, now() + SESSION_MS);
      return json(res, 200, { ok: true, user: publicUser(u) }, { 'Set-Cookie': sessionCookie(token) });
    }
    if (p === '/api/auth/login' && method === 'POST') {
      const b = await body(req);
      const u = this.store.userByName(sanitizeName(b.name));
      if (!u || !checkPassword(String(b.password || ''), u)) return json(res, 401, { error: 'Wrong name or password.' });
      const token = newSessionToken(u);
      this.store.createSession(token, u.id, now() + SESSION_MS);
      return json(res, 200, { ok: true, user: publicUser(u) }, { 'Set-Cookie': sessionCookie(token) });
    }
    if (p === '/api/auth/logout') {
      const token = cookieValue(req, SESSION_COOKIE);
      if (token) {
        const current = this.store.sessionUser(token);
        this.store.deleteSession(token);
        if (current) this.store.deleteSessionsFor(current.id);
      }
      return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
    }

    if (!user) {
      if (p.startsWith('/api/auth/')) return json(res, 404, { error: 'Not found' });
      return json(res, 401, { error: 'Sign in to play' });
    }

    // ---- me / profile ------------------------------------------------------
    if (p === '/api/me') return json(res, 200, this.meView(user));
    if (p === '/api/ws-ticket' && method === 'GET') return json(res, 200, wsTicket(user.id));
    if (p === '/api/voice/credentials' && method === 'POST') {
      return json(res, 200, { iceServers: [], local: true, expiresAt: now() + 60 * 60_000, refreshAt: now() + 50 * 60_000 });
    }
    if (p === '/api/cheats/state' && method === 'GET') {
      return json(res, 200, { enabled: true, rating: Math.max(user.rating, BEST_RATING), badges: true, cosmetics: true, voice: true, ghost: true });
    }
    if (p === '/api/cheats' && method === 'POST') {
      const b = await body(req);
      return json(res, 200, await this.cheat(user, String(b.action || '').trim(), b));
    }
    if (p === '/api/ghosts' && method === 'GET') return json(res, 200, { ghosts: this.ghosts(user) });
    if (p.startsWith('/api/ghosts/') && method === 'GET') {
      const id = decodeURIComponent(p.slice('/api/ghosts/'.length));
      const ghost = this.ghosts(user).find(g => g.matchId === id);
      return ghost ? json(res, 200, ghost) : json(res, 404, { error: 'Ghost not found.' });
    }
    if (p === '/api/profile') {
      const profile = profileOf(user);
      profile.player.position = this.positionOf(user);
      profile.player.rating = Math.max(profile.player.rating, BEST_RATING);
      return json(res, 200, profile);
    }
    if (p === '/api/shop/inventory') return json(res, 200, inventoryOf(user));
    if (p.startsWith('/api/shop/look/')) {
      const id = decodeURIComponent(p.slice('/api/shop/look/'.length));
      const u = this.store.userById(id);
      return json(res, 200, u ? lookOf(u) : { skin: 0, back: 'none', aura: 'none', head: 'none', trail: 'none' });
    }
    if (p === '/api/shop/config') return json(res, 200, { ...SHOP, rotation: 'reverse-local', catalogChanged: false });
    if (p === '/api/shop/equip' && method === 'POST') {
      const b = await body(req);
      const item = String(b.item || 'none');
      const slot = ['aura', 'head', 'trail'].includes(b.slot) ? b.slot : 'back';
      const allowed = ITEMS[slot] || [];
      if (item !== 'none' && !allowed.includes(item)) return json(res, 400, { error: 'Unknown item.' });
      const field = slot === 'back' ? 'equipped' : slot;
      this.store.updateUser(user.id, { [field]: item });
      return json(res, 200, inventoryOf(this.store.userById(user.id)));
    }
    if (p === '/api/shop/skin' && method === 'POST') {
      const b = await body(req);
      this.store.updateUser(user.id, { skin: Number.isInteger(b.skin) ? Math.max(0, Math.min(15, b.skin)) : 0 });
      return json(res, 200, { ok: true });
    }
    if (p === '/api/profile/username') {
      if (method === 'GET') return json(res, 200, { name: user.name, nextChange: null, everyDays: 30 });
      const b = await body(req);
      const name = sanitizeName(b.name);
      if (!validName(name)) return json(res, 400, { error: 'Use 3–16 letters, numbers or underscores.' });
      if (this.store.userByName(name) && this.store.userByName(name).id !== user.id) return json(res, 409, { error: 'That name is taken.' });
      this.store.updateUser(user.id, { name });
      return json(res, 200, { ok: true, name, previous: user.name, nextChange: null });
    }
    if (p === '/api/account/password' && method === 'POST') {
      const b = await body(req);
      if (String(b.password || '').length < 8) return json(res, 400, { error: 'Use at least 8 characters.' });
      this.store.setPassword(user.id, String(b.password));
      const fresh = this.store.userById(user.id);
      const token = newSessionToken(fresh);
      this.store.createSession(token, fresh.id, now() + SESSION_MS);
      return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(token) });
    }
    if (p === '/api/account/delete' && method === 'POST') return json(res, 200, { ok: true });

    // ---- people -----------------------------------------------------------
    if (p === '/api/players/search' && method === 'POST') {
      const b = await body(req);
      return json(res, 200, this.store.searchUsers(String(b.name || ''), 12).map(publicUser));
    }
    if (p.startsWith('/api/players/') && p.endsWith('/profile')) {
      const id = decodeURIComponent(p.slice('/api/players/'.length, -'/profile'.length));
      const u = this.store.userById(id);
      if (!u) return json(res, 404, { error: 'Player not found.' });
      const profile = profileOf(u);
      profile.player.position = this.positionOf(u);
      profile.player.rating = Math.max(profile.player.rating, BEST_RATING);
      return json(res, 200, profile);
    }

    // ---- friends / challenges / trades -----------------------------------
    if (p === '/api/friends' && method === 'GET') return json(res, 200, this.social.friends(user));
    if (p === '/api/friends' && method === 'POST') {
      const b = await body(req);
      return json(res, 200, this.social.addFriend(user, String(b.playerId || '')));
    }
    if (p.startsWith('/api/friends/')) {
      const tail = p.slice('/api/friends/'.length);
      if (tail.endsWith('/respond') && method === 'POST') {
        const id = decodeURIComponent(tail.slice(0, -'/respond'.length));
        const b = await body(req);
        return json(res, 200, this.social.respondFriend(user, id, !!b.accept));
      }
      if (method === 'DELETE') return json(res, 200, this.social.removeFriend(user, decodeURIComponent(tail)));
    }
    if (p === '/api/challenges' && method === 'POST') {
      const b = await body(req);
      return json(res, 200, this.social.challenge(user, String(b.playerId || ''), b.mode, b.winsRequired));
    }
    if (p.startsWith('/api/challenges/') && p.endsWith('/respond') && method === 'POST') {
      const id = decodeURIComponent(p.slice('/api/challenges/'.length, -'/respond'.length));
      const b = await body(req);
      return json(res, 200, this.social.respondChallenge(user, id, b.decision));
    }
    if (p === '/api/trades' && method === 'GET') return json(res, 200, this.social.trades(user));
    if (p === '/api/trades' && method === 'POST') {
      const b = await body(req);
      return json(res, 200, this.social.trade(user, String(b.to || ''), b.give, b.ask));
    }
    if (p.startsWith('/api/trades/inventory/')) return json(res, 200, this.social.tradeInventory(user));
    if (p.startsWith('/api/trades/') && method === 'POST') {
      const m = p.match(/^\/api\/trades\/([^/]+)\/(accept|decline|cancel)$/);
      if (m) return json(res, 200, this.social.tradeAction(user, decodeURIComponent(m[1]), m[2]));
    }
    if (p === '/api/notifications') return json(res, 200, this.social.notifications(user));
    if (p.startsWith('/api/notifications/') && p.endsWith('/read') && method === 'POST') {
      const id = decodeURIComponent(p.slice('/api/notifications/'.length, -'/read'.length));
      return json(res, 200, this.social.readNotification(user, id));
    }

    // ---- ranked queue -----------------------------------------------------
    if (p === '/api/queue' && method === 'GET') return json(res, 200, this.queueStatus(user));
    if (p === '/api/queue' && method === 'POST') {
      const b = await body(req);
      return json(res, 200, this.queueJoin(user, b.mode));
    }
    if (p === '/api/queue' && method === 'DELETE') return json(res, 200, this.queueLeave(user));

    // ---- matches ----------------------------------------------------------
    if (p === '/api/matches' && method === 'GET') return this.history(req, res, user, url);
    const mm = p.match(/^\/api\/matches\/([^/]+)(?:\/([^/]+))?$/);
    if (mm) {
      const id = decodeURIComponent(mm[1]), sub = mm[2] || '';
      if (!this.store.matchPlayer(id, user.id)) return json(res, 403, { error: 'Not in this match.' });
      const m = this.store.getMatch(id);
      if (!m) return json(res, 404, { error: 'Match not found.' });
      if (method === 'GET' && !sub) return json(res, 200, this.matches.view(id, user.id));
      if (method === 'GET' && sub === 'replays') return this.matchReplays(res, m, user);
      if (method === 'POST' && sub === 'ready') return json(res, 200, await this.matches.accept(id, user.id));
      if (method === 'POST' && sub === 'decline') return json(res, 200, await this.matches.decline(id, user.id));
      if (method === 'POST' && sub === 'mode-vote') {
        const b = await body(req);
        try { return json(res, 200, this.matches.vote(id, user.id, b.vote)); }
        catch (e) {
          // A one-click cheat match can start between the client drawing the vote card and sending its vote. A vote on a
          // match that already started is a no-op, not a client error (the old 409 showed up in the console on every start).
          if (e.status === 409 && /closed/i.test(e.message)) return json(res, 200, { ok: true, closed: true });
          throw e;
        }
      }
      if (method === 'POST' && sub === 'skip') return json(res, 200, this.matches.skip(id, user.id));
      if (method === 'POST' && sub === 'claim') {
        const b = await body(req);
        return json(res, 200, this.matches.claim(id, user.id, String(b.token || '')));
      }
      if (method === 'POST' && sub === 'telemetry') {
        const b = await body(req);
        return json(res, 200, this.matches.telemetry(id, user.id, String(b.token || ''), b.frames));
      }
      if (method === 'POST' && sub === 'finish') {
        const b = await body(req);
        return json(res, 200, this.matches.finish(id, user.id, String(b.token || ''), b.reason));
      }
      if (method === 'POST' && sub === 'forfeit') {
        const b = await body(req);
        return json(res, 200, this.matches.forfeit(id, user.id, String(b.token || '')));
      }
      if (method === 'POST' && sub === 'chat') {
        const b = await body(req);
        const text = String(b.text || '').trim().slice(0, 240);
        if (!text) return json(res, 400, { error: 'Empty message.' });
        const idChat = crypto.randomUUID();
        const row = this.store.addChat(idChat, id, user.id, text);
        this.hub.user(this.store.matchPlayers(id)[0]?.user_id, { type: 'match-chat', matchId: id, message: { id: row.id, player_id: user.id, name: user.name, text, created: row.created_at } });
        this.hub.user(this.store.matchPlayers(id)[1]?.user_id, { type: 'match-chat', matchId: id, message: { id: row.id, player_id: user.id, name: user.name, text, created: row.created_at } });
        return json(res, 200, { ok: true, message: row });
      }
      if (method === 'POST' && sub === 'rematch') return this.rematch(res, m, user);
      if (method === 'POST' && sub === 'replay-share') {
        const code = this.shareCode(id);
        m.share_code = code;
        this.store.saveMatch(m);
        return json(res, 200, { replayId: code });
      }
      if (method === 'POST' && sub === 'report') return json(res, 200, { ok: true });
    }
    if (p.startsWith('/api/series/') && p.endsWith('/replay')) {
      const id = decodeURIComponent(p.slice('/api/series/'.length, -'/replay'.length));
      const m = this.store.getMatch(id);
      return m ? this.matchReplays(res, m, user) : json(res, 404, { error: 'Replay not found.' });
    }
    if (p === '/api/reports' || p === '/api/reports/plaza' || p === '/api/reports/voice') return json(res, 200, { ok: true });

    // ---- custom rooms -----------------------------------------------------
    if (p === '/api/custom' && method === 'GET') return json(res, 200, this.custom.get(user));
    if (p === '/api/custom' && method === 'POST') {
      const b = await body(req);
      return json(res, 200, this.custom.create(user, b.wins, b.mode));
    }
    if (p === '/api/custom/join' && method === 'POST') {
      const b = await body(req);
      return json(res, 200, this.custom.join(user, b.code));
    }
    if (p === '/api/custom/again' && method === 'POST') return json(res, 200, this.custom.again(user));
    if (p === '/api/custom/leave' && method === 'POST') return json(res, 200, this.custom.leave(user));

    // ---- shop orders ------------------------------------------------------
    if (p === '/api/shop/orders' && method === 'POST') {
      const b = await body(req);
      const item = String(b.item || '');
      if (!item) return json(res, 400, { error: 'Pick an item first.' });
      return json(res, 503, { error: 'Payments are disabled on this local Reverse Surfers server.' });
    }
    if (p.startsWith('/api/shop/orders/') && p.endsWith('/check') && method === 'POST') {
      return json(res, 200, { status: 'pending' });
    }

    // ---- support / pass ---------------------------------------------------
    if (p === '/api/support/orders' && method === 'GET') return json(res, 200, []);
    if (p === '/api/support/stripe/orders' && method === 'GET') return json(res, 200, []);
    if (p === '/api/support/orders' && method === 'POST') return json(res, 200, { ok: true, order: { id: crypto.randomUUID(), status: 'pending' } });
    if (p.startsWith('/api/support/orders/') && p.endsWith('/check')) return json(res, 200, { ok: true, status: 'pending' });
    if (p === '/api/support/stripe/orders' && method === 'POST') return json(res, 200, { ok: true, order: { id: crypto.randomUUID(), status: 'pending' } });
    if (p.startsWith('/api/support/stripe/orders/') && p.endsWith('/check')) return json(res, 200, { ok: true, status: 'pending' });
    if (p === '/api/pass') return json(res, 200, { active: false, month: null, claimed: [], styles: [] });
    if (p.startsWith('/api/pass/')) return json(res, 200, { ok: true });
    if (p === '/api/discord') return json(res, 404, { error: 'Discord linking is offline.' });
    if (p === '/api/presence/ticket') return json(res, 404, { error: 'The plaza presence service is local-only.' });
    if (p === '/api/badges/pumpkin') return json(res, 404, { error: 'Not found' });

    return json(res, 404, { error: 'Not found' });
  }

  async cheat(user, action, b) {
    if (action === 'unlock') {
      this.store.updateUser(user.id, { coins: 999999 });
      return { ok: true, inventory: inventoryOf(this.store.userById(user.id)), message: 'All cosmetics owned.' };
    }
    if (action === 'rank') {
      this.store.updateUser(user.id, { rating: 9999, wins: Math.max(999, user.wins || 0), losses: 0 });
      return { ok: true, me: this.meView(this.store.userById(user.id)), message: 'Grand Champion unlocked.' };
    }
    if (action === 'coins') {
      const amount = Math.max(1, Math.min(10_000_000, Number(b.amount) || 10000));
      const next = this.store.updateUser(user.id, { coins: Math.max(999999, Number(user.coins) || 0) + amount });
      return { ok: true, coins: next.coins, message: `+${amount} coins.` };
    }
    if (action === 'win' || action === 'skip') {
      const active = this.activeMatch(user.id);
      if (!active) throw Object.assign(new Error('No active match.'), { status: 409 });
      if (action === 'skip') { this.matches.forceStart(active.id); return { ok: true, match: this.matches.view(active.id, user.id), message: 'Countdown skipped.' }; }
      this.matches.forceWin(active.id, user.id);
      return { ok: true, match: this.matches.view(active.id, user.id), message: 'Instant win applied.' };
    }
    if (action === 'queue-bot') {
      const active = this.activeMatch(user.id);
      if (active) return { ok: true, match: this.matches.view(active.id, user.id), message: 'Already in a match.' };
      this.queueLeave(user);
      const match = await this.startBot(user, ['coins', 'blitz'].includes(b.mode) ? b.mode : 'normal', b);
      return { ok: true, match: this.matches.view(match.id, user.id), message: b.instant ? 'Bot match started.' : 'Bot match created.' };
    }
    if (action === 'bot-options') {
      const active = this.activeMatch(user.id);
      if (!active) throw Object.assign(new Error('No active match.'), { status: 409 });
      const bot = this.store.matchPlayers(active.id).map(p => this.store.userById(p.user_id)).find(u => u?.is_bot);
      if (!bot) throw Object.assign(new Error('This match has no bot.'), { status: 409 });
      const m = this.store.getMatch(active.id); if (!m) throw Object.assign(new Error('Match not found.'), { status: 409 });
      const old = m.state.botOptions || {};
      m.state.botOptions = { ...old,
        speed: b.speed === undefined ? old.speed : Math.max(0.1, Math.min(3, Number(b.speed) || 1)),
        target: b.target === undefined ? old.target : Math.max(0, Math.min(50000, Number(b.target) || 0)),
        delay: b.delay === undefined ? old.delay : Math.max(0, Math.min(15000, Number(b.delay) || 0)),
        crash: b.crash === undefined ? old.crash : b.crash === true,
      };
      this.store.saveMatch(m);
      this.matches.scheduleBot(active.id);
      return { ok: true, message: 'Bot options applied.', bot: m.state.botOptions };
    }
    if (action === 'queue') {
      const q = this.queueJoin(user, ['normal', 'blitz', 'coins', 'any'].includes(b.mode) ? b.mode : 'normal');
      return { ok: true, queue: q, message: q.match ? 'Match found.' : 'Queued.' };
    }
    if (action === 'cancel-queue') { this.queueLeave(user); return { ok: true, message: 'Queue left.' }; }
    if (action === 'leave-match') {
      const active = this.activeMatch(user.id);
      if (!active) throw Object.assign(new Error('No active match.'), { status: 409 });
      this.matches.cancel(active.id, 'left');
      return { ok: true, message: 'Active match closed.' };
    }
    if (action === 'match-info') {
      const active = this.activeMatch(user.id);
      return { ok: true, match: active ? this.matches.view(active.id, user.id) : null, message: active ? 'Active match loaded.' : 'No active match.' };
    }
    if (action === 'vote' || action === 'accept') {
      const active = this.activeMatch(user.id);
      if (!active) throw Object.assign(new Error('No active match.'), { status: 409 });
      if (action === 'vote') this.matches.vote(active.id, user.id, b.mode === 'blitz' ? 'blitz' : 'normal');
      else await this.matches.accept(active.id, user.id);
      return { ok: true, match: this.matches.view(active.id, user.id), message: action === 'vote' ? 'Vote sent.' : 'Match accepted.' };
    }
    return { ok: true, message: 'Cheat acknowledged.' };
  }

  ghosts(user) {
    const out = [];
    for (const m of this.store.matchesForUser(user.id, 40)) {
      if (m.status !== 'complete') continue;
      for (const round of m.state.rounds || []) {
        const frames = this.store.frames(m.id, round.number, user.id).map(f => f.data);
        if (!frames.length) continue;
        out.push({
          matchId: m.id, round: round.number, seed: Number(round.seed || m.seed) || 1,
          blitz: !!(round.blitz ?? m.blitz), frames,
          meters: Math.max(...frames.map(f => Number(f.m) || 0)), created: m.finished_at || m.created_at,
        });
      }
    }
    return out.sort((a, b) => b.meters - a.meters).slice(0, 20);
  }

  queueStatus(user) {
    const active = this.activeMatch(user.id);
    if (active) return { queued: false, mode: active.mode || (active.blitz ? 'blitz' : 'normal'), match: this.matches.view(active.id, user.id), waiting: 0, cooldownUntil: 0, oneQueue: false };
    const e = this.queue.get(user.id);
    if (e) return { queued: true, mode: e.mode, waiting: this.queue.size, since: e.since, cooldownUntil: 0, oneQueue: this.queue.size <= 1 };
    return { queued: false, mode: null, match: null, waiting: 0, cooldownUntil: this.cooldowns.get(user.id) || 0, oneQueue: this.queue.size <= 1 };
  }

  queueJoin(user, modeRaw) {
    const active = this.activeMatch(user.id);
    if (active) return { queued: false, mode: active.mode || (active.blitz ? 'blitz' : 'normal'), match: this.matches.view(active.id, user.id), waiting: 0, cooldownUntil: 0 };
    if (this.queue.has(user.id)) return this.queueStatus(user);
    const cd = this.cooldowns.get(user.id) || 0;
    if (cd > now()) throw Object.assign(new Error('Queue cooldown. Try again in a moment.'), { status: 429, code: 'COOLDOWN' });
    const mode = ['normal', 'blitz', 'any', 'coins'].includes(modeRaw) ? modeRaw : 'normal';
    const entry = { userId: user.id, mode, since: now(), rating: user.rating };
    this.queue.set(user.id, entry);
    const match = this.pairQueue(entry);
    if (match) return { queued: false, mode, match: this.matches.view(match.id, user.id), waiting: 0, cooldownUntil: 0 };
    // Real players only: an unfilled queue waits (the lobby says nobody is online) instead of quietly creating a bot.
    return { queued: true, mode, waiting: this.queue.size, since: entry.since, cooldownUntil: 0, oneQueue: this.queue.size <= 1 };
  }

  queueLeave(user) {
    this.queue.delete(user.id);
    return { queued: false, mode: null, match: null, waiting: this.queue.size, cooldownUntil: 0 };
  }

  pairQueue(entry) {
    const others = [...this.queue.values()].filter(e => e.userId !== entry.userId);
    const waited = Math.max(0, now() - (entry.since || now()));
    const band = 75 + Math.floor(waited / 5000) * 50;   // widen slowly: same level first, never a random stomp
    const compatible = others.find(e => {
      const modeOk = entry.mode === 'any' || e.mode === 'any' || entry.mode === e.mode;
      return modeOk && Math.abs((e.rating || BEST_RATING) - (entry.rating || BEST_RATING)) <= band;
    });
    if (!compatible) return null;   // no random stomp and no bot fill: wait for the band to widen and a real player to queue
    const mode = entry.mode === 'any' ? (compatible.mode === 'any' ? 'normal' : compatible.mode) : entry.mode;
    for (const e of [entry, compatible]) this.queue.delete(e.userId);
    return this.matches.create({
      players: [entry.userId, compatible.userId], kind: 'ranked', mode: mode === 'coins' ? 'coins' : 'ranked',
      winsRequired: 3, blitz: mode === 'blitz', modeHow: mode === 'coins' ? 'coins' : null,
    });
  }

  async startBot(user, mode, opts = {}) {
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v)));
    const safeName = String(opts.botName || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 10);
    const name = `${safeName || BOT_NAMES[crypto.randomInt(BOT_NAMES.length)]}_${crypto.randomInt(1000, 9999)}`;
    const rating = clamp(Number.isFinite(Number(opts.botRating)) ? opts.botRating : BEST_RATING, 400, 4000);
    const bot = this.store.createUser({
      name, password: '', isBot: 1, rating, placements: PLACEMENTS,
    });
    const match = this.matches.create({
      players: [user.id, bot.id], kind: 'ranked', mode: mode === 'coins' ? 'coins' : 'ranked',
      winsRequired: clamp(Number(opts.winsRequired) || 3, 1, 5), blitz: mode === 'blitz', modeHow: mode === 'coins' ? 'coins' : null,
    });
    const m = this.store.getMatch(match.id);
    if (m) {
      m.state.modeVote.open = false;
      m.state.modeVote.votes[bot.id] = mode === 'blitz' ? 'blitz' : 'normal';
      m.state.botOptions = {
        speed: clamp(Number(opts.botSpeed) || 1, 0.1, 3),
        target: clamp(Number(opts.botTarget) || 0, 0, 50000),
        delay: clamp(Number(opts.botDelay) || 0, 0, 15000),
        crash: opts.botCrash === true,
      };
      this.store.saveMatch(m);
      this.matches.broadcast(match.id);
    }
    // A cheat preset is a one-click match: accept for both and cut the countdown. The normal queue-bot path
    // (no instant) still leaves the accept card on screen, as before.
    if (opts.instant === true) {
      try {
        await this.matches.accept(match.id, user.id);
        await this.matches.accept(match.id, bot.id);
        this.matches.forceStart(match.id);
        this.matches.scheduleBot(match.id);
      } catch {}
    }
    return match;
  }

  async history(req, res, user, url) {
    const cursor = Number(url.searchParams.get('cursor') || 0);
    const rows = this.store.matchesForUser(user.id, 30, cursor);
    const matches = rows.map(m => this.matches.view(m.id, user.id)).filter(Boolean);
    return json(res, 200, { matches, nextCursor: rows.length === 30 ? rows[rows.length - 1].created_at : null });
  }

  shareCode(id) {
    const h = crypto.createHash('sha256').update(String(id)).digest('hex').toUpperCase();
    return `RS-${h.slice(0, 5)}-${h.slice(5, 10)}-${h.slice(10, 15)}-${h.slice(15, 20)}`;
  }

  replayRuns(match) {
    const players = this.store.matchPlayers(match.id);
    const runs = [];
    for (const round of match.state.rounds || []) {
      for (const p of players) {
        const frames = this.store.frames(match.id, round.number, p.user_id).map(f => f.data);
        const result = round.results?.[p.user_id] || (match.round_number === round.number ? match.state.results?.[p.user_id] : null) || null;
        const look = lookOf(this.store.userById(p.user_id) || {});
        runs.push({
          roundNumber: round.number, player_id: p.user_id, player: { id: p.user_id, name: p.name },
          seed: Number(round.seed || match.seed) || 1, blitz: !!(round.blitz ?? match.blitz), frames,
          result, cosmetics: { back: look.back, aura: look.aura, trail: look.trail, head: look.head, skin: look.skin, recorded: false },
          outdatedBuild: false, analysis: {}, flags: [],
        });
      }
    }
    return runs;
  }

  matchReplays(res, match, user) {
    return json(res, 200, this.replayRuns(match));
  }

  sharedReplay(req, res, code) {
    const m = this.store.getMatchByShare(decodeURIComponent(code).toUpperCase());
    if (!m) return json(res, 404, { error: 'Replay not found.' });
    const viewer = this.store.matchPlayers(m.id)[0]?.user_id || '';
    const view = this.matches.view(m.id, viewer);
    return json(res, 200, { shareId: this.shareCode(m.id), match: view, runs: this.replayRuns(m) });
  }

  async rematch(res, old, user) {
    if (!['complete', 'void'].includes(old.status)) return json(res, 409, { error: 'The match is not finished.' });
    const ids = this.store.matchPlayers(old.id).map(p => p.user_id);
    if (!ids.includes(user.id)) return json(res, 403, { error: 'Not in this match.' });
    const m = this.matches.create({
      players: ids, kind: 'friendly', mode: 'friendly', winsRequired: old.wins_required || 3,
      modeHow: old.mode_how, rematchOf: old.id, blitz: !!old.blitz,
    });
    return json(res, 200, { ok: true, match: this.matches.view(m.id, user.id) });
  }
}
