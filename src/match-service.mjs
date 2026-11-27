import crypto from 'node:crypto';
import {
  READY_MS, COUNTDOWN_MS, LOAD_MS, ROUND_HARD_MS, DISCONNECT_MS,
} from './config.mjs';
import { buildMatchView, eloDelta } from './views.mjs';
import { newId } from './security.mjs';

const TERMINAL = new Set(['complete', 'void', 'cancelled']);

function seed() { return (crypto.randomInt(1, 0xFFFFFFFF) >>> 0) || 1; }
function now() { return Date.now(); }

export class MatchService {
  constructor(store, io) {
    this.store = store;
    this.io = io;
    this.runtime = new Map();
    this.timer = setInterval(() => this.sweep(), 1500);
    this.timer.unref?.();
  }

  create({ players, kind = 'ranked', mode = null, winsRequired = 3, modeHow = null, customRoom = null, rematchOf = null, blitz = false }) {
    const ids = [...new Set(players.map(p => typeof p === 'string' ? p : p.id))];
    const id = `m-${crypto.randomUUID()}`;
    const state = {
      ready: [], rounds: [], results: {}, roundWins: Object.fromEntries(ids.map(x => [x, 0])),
      deltas: {}, modeVote: { open: true, votes: {} }, skipVotes: [], skipAvailable: false,
      claims: {}, lastSeen: {}, cancelReason: null, missedLoad: false,
    };
    const match = {
      id, series_id: id, kind, status: 'ready',
      mode: mode || (kind === 'ranked' ? 'ranked' : 'friendly'),
      blitz: !!blitz, wins_required: Math.max(1, Math.min(10, Number(winsRequired) || 3)),
      seed: seed(), round_number: 0, created_at: now(), started: 0,
      ready_deadline: now() + READY_MS, load_deadline: 0, finished_at: 0,
      winner_id: null, mode_how: modeHow, custom_room: customRoom, rematch_of: rematchOf, state,
    };
    this.store.saveMatch(match);
    ids.forEach((uid, i) => this.store.addMatchPlayer(id, uid, i));
    this.runtime.set(id, { botTimer: null, botInterval: null, nextTimer: null, roundTimer: null });
    this.broadcast(id);
    const bot = ids.map(uid => this.store.userById(uid)).find(u => u?.is_bot);
    if (bot) setTimeout(() => {
      if (this.store.getMatch(id)?.status === 'ready') this.accept(id, bot.id).catch(() => {});
    }, 600).unref?.();
    return match;
  }

  get(id) { return this.store.getMatch(id); }

  view(id, userId) {
    const m = this.store.getMatch(id);
    return m ? buildMatchView(this.store, m, userId) : null;
  }

  broadcast(id) {
    const m = this.store.getMatch(id);
    if (!m) return;
    for (const p of this.store.matchPlayers(id)) {
      const v = buildMatchView(this.store, m, p.user_id);
      if (v) this.io.match(p.user_id, v);
    }
  }

  async accept(id, userId) {
    const m = this.store.getMatch(id);
    if (!m) throw Object.assign(new Error('Match not found'), { status: 404 });
    if (m.status !== 'ready') return this.view(id, userId);
    if (!m.state.ready.includes(userId)) m.state.ready.push(userId);
    this.store.saveMatch(m);
    const players = this.store.matchPlayers(id).map(p => p.user_id);
    if (players.every(uid => m.state.ready.includes(uid))) {
      return this.startRound(id, 1, userId);
    }
    this.broadcast(id);
    return this.view(id, userId);
  }

  async decline(id, userId) {
    const m = this.store.getMatch(id);
    if (!m) throw Object.assign(new Error('Match not found'), { status: 404 });
    if (m.status !== 'ready') return this.view(id, userId);
    m.status = 'cancelled';
    m.state.cancelReason = 'decline';
    m.state.ready = m.state.ready.filter(uid => uid !== userId);
    this.store.saveMatch(m);
    this.broadcast(id);
    this.cleanup(id);
    return this.view(id, userId);
  }

  vote(id, userId, vote) {
    const m = this.store.getMatch(id);
    if (!m) throw Object.assign(new Error('Match not found'), { status: 404 });
    if (m.status !== 'ready') throw Object.assign(new Error('Voting is closed'), { status: 409 });
    const v = vote === 'blitz' ? 'blitz' : 'normal';
    m.state.modeVote.votes[userId] = v;
    const vals = Object.values(m.state.modeVote.votes);
    if (vals.length >= 2) {
      m.blitz = vals.every(x => x === 'blitz');
      m.state.modeVote.open = false;
    }
    this.store.saveMatch(m);
    this.broadcast(id);
    return this.view(id, userId);
  }

  skip(id, userId) {
    const m = this.store.getMatch(id);
    if (!m) throw Object.assign(new Error('Match not found'), { status: 404 });
    if (m.status !== 'running') return this.view(id, userId);
    if (!m.state.skipVotes.includes(userId)) m.state.skipVotes.push(userId);
    const players = this.store.matchPlayers(id).map(p => p.user_id);
    if (players.every(uid => m.state.skipVotes.includes(uid))) {
      m.started = Math.min(m.started || now() + COUNTDOWN_MS, now() + 1000);
      this.scheduleBot(id);
    }
    this.store.saveMatch(m);
    this.broadcast(id);
    return this.view(id, userId);
  }

  startRound(id, roundNumber, viewerId = null) {
    const m = this.store.getMatch(id);
    if (!m) return null;
    const started = now() + COUNTDOWN_MS;
    m.status = 'running';
    m.round_number = roundNumber;
    m.started = started;
    m.load_deadline = started + LOAD_MS;
    m.seed = seed();
    m.state.results = {};
    m.state.skipVotes = [];
    m.state.skipAvailable = true;
    m.state.claims = {};
    m.state.lastSeen = {};
    m.state.modeVote.open = false;
    m.state.rounds = (m.state.rounds || []).filter(r => r.number !== roundNumber);
    m.state.rounds.push({ id: `${id}-r${roundNumber}`, number: roundNumber, status: 'running', winner: null, results: {}, seed: m.seed, blitz: !!m.blitz });
    this.store.saveMatch(m);
    this.broadcast(id);
    this.io.started?.(m);
    this.scheduleBot(id);
    const rt = this.runtime.get(id);
    if (rt) {
      clearTimeout(rt.roundTimer);
      rt.roundTimer = setTimeout(() => this.sweepMatch(id), Math.max(1000, started - now() + 1000));
      rt.roundTimer.unref?.();
    }
    return this.view(id, viewerId || this.store.matchPlayers(id)[0]?.user_id);
  }

  claim(id, userId, token) {
    const m = this.store.getMatch(id);
    if (!m) throw Object.assign(new Error('Match not found'), { status: 404 });
    if (m.status !== 'running') throw Object.assign(new Error('The round has not started'), { status: 409 });
    if (m.state.results?.[userId]) return this.view(id, userId);
    const claimed = m.state.claims?.[userId];
    if (claimed && claimed !== token) throw Object.assign(new Error('This run is already open in another tab'), { status: 409 });
    if (!claimed) {
      m.state.claims[userId] = token;
      m.state.lastSeen[userId] = now();
      this.store.updateMatchPlayer(id, userId, { claimed_token: token, claimed_at: now(), last_seen: now() });
      this.store.saveMatch(m);
    }
    return this.view(id, userId);
  }

  telemetry(id, userId, token, frames) {
    const m = this.store.getMatch(id);
    if (!m) throw Object.assign(new Error('Match not found'), { status: 404 });
    if (m.status !== 'running') throw Object.assign(new Error('Round is not running'), { status: 409 });
    if (m.state.results?.[userId]) return { ok: true, accepted: 0, meters: m.state.results[userId].meters, finished: true };
    const claimed = m.state.claims?.[userId];
    if (claimed && claimed !== token) throw Object.assign(new Error('Wrong run token'), { status: 409 });
    if (!claimed) {
      m.state.claims[userId] = token;
      this.store.updateMatchPlayer(id, userId, { claimed_token: token, claimed_at: now() });
    }
    const list = Array.isArray(frames) ? frames.slice(0, 500) : [];
    this.store.addFrames(id, m.round_number, userId, list);
    m.state.lastSeen[userId] = now();
    this.store.updateMatchPlayer(id, userId, { last_seen: now() });
    this.store.saveMatch(m);
    const meters = Math.max(0, ...list.map(f => Number(f.m) || 0));
    if (meters > 0) this.score(id, userId, list[list.length - 1]);
    return { ok: true, accepted: list.length, meters };
  }

  score(id, userId, frame) {
    const m = this.store.getMatch(id);
    if (!m) return;
    const msg = {
      type: 'score', matchId: id, playerId: userId, meters: Math.max(0, Number(frame.m) || 0),
      t: Number(frame.t) || 0, lane: Number(frame.lane) || 0, y: Number(frame.y) || 0,
    };
    this.io.room(id, msg, { except: userId });
    for (const p of this.store.matchPlayers(id)) {
      if (p.user_id !== userId) this.io.user(p.user_id, msg);
    }
  }

  finish(id, userId, token, reason = 'finished', metersOverride = null) {
    const m = this.store.getMatch(id);
    if (!m) throw Object.assign(new Error('Match not found'), { status: 404 });
    if (m.status !== 'running') return this.view(id, userId);
    if (m.state.results?.[userId] || m.state.rounds?.at(-1)?.status === 'round_complete') return this.view(id, userId);
    const claimed = m.state.claims?.[userId];
    if (claimed && claimed !== token) throw Object.assign(new Error('Wrong run token'), { status: 409 });
    const meters = Math.max(0, Number(metersOverride) || this.store.maxMeters(id, m.round_number, userId) || 0);
    m.state.results[userId] = { meters, reason, at: now(), finished: reason === 'finished' };
    m.state.claims[userId] = token || m.state.claims[userId] || '';
    m.state.lastSeen[userId] = now();
    this.store.saveMatch(m);
    this.broadcast(id);
    if (reason === 'forfeit' || reason === 'quit' || reason === 'disconnect' || reason === 'opponent_disconnect') {
      return this.finishForfeit(id, userId, reason, meters);
    }
    const players = this.store.matchPlayers(id).map(p => p.user_id);
    if (players.every(uid => m.state.results?.[uid])) this.completeRound(id);
    else this.scheduleRoundTimeout(id);
    return this.view(id, userId);
  }

  forfeit(id, userId, token) {
    return this.finish(id, userId, token, 'forfeit');
  }

  finishForfeit(id, userId, reason, meters) {
    const m = this.store.getMatch(id);
    if (!m) return null;
    const players = this.store.matchPlayers(id).map(p => p.user_id);
    const other = players.find(x => x !== userId);
    const round = m.state.rounds.at(-1);
    if (round) {
      round.status = 'round_complete';
      round.winner = other;
      round.results = { [userId]: { meters, reason }, [other]: m.state.results?.[other] || { meters: 0, reason: 'opponent_disconnect' } };
    }
    m.state.roundWins[other] = (m.state.roundWins[other] || 0) + 1;
    m.state.deltas = {};
    m.status = 'complete';
    m.winner_id = other;
    m.finished_at = now();
    this.store.saveMatch(m);
    this.broadcast(id);
    this.io.complete(m);
    this.cleanup(id);
    return this.view(id, userId);
  }

  completeRound(id) {
    const m = this.store.getMatch(id);
    if (!m) return;
    const players = this.store.matchPlayers(id).map(p => p.user_id);
    const results = m.state.results || {};
    if (!players.every(uid => results[uid])) return;
    if (m.state.rounds?.at(-1)?.status === 'round_complete') return;
    const [a, b] = players;
    const ma = Number(results[a]?.meters) || 0, mb = Number(results[b]?.meters) || 0;
    const winner = ma === mb ? null : ma > mb ? a : b;
    const round = m.state.rounds.at(-1);
    if (round) { round.status = 'round_complete'; round.winner = winner; round.results = { ...results }; }
    if (winner) m.state.roundWins[winner] = (m.state.roundWins[winner] || 0) + 1;
    const won = winner ? m.state.roundWins[winner] : 0;
    this.store.saveMatch(m);
    if (won >= m.wins_required) return this.endMatch(id, winner);
    this.broadcast(id);
    const rt = this.runtime.get(id);
    if (rt) {
      clearTimeout(rt.nextTimer);
      rt.nextTimer = setTimeout(() => {
        const cur = this.store.getMatch(id);
        if (cur?.status === 'running') this.startRound(id, m.round_number + 1);
      }, 2500);
      rt.nextTimer.unref?.();
    }
  }

  endMatch(id, winnerId) {
    const m = this.store.getMatch(id);
    if (!m) return;
    const players = this.store.matchPlayers(id).map(p => p.user_id);
    m.status = 'complete';
    m.winner_id = winnerId;
    m.finished_at = now();
    m.state.deltas = {};
    if (m.mode === 'coins') {
      const earned = {};
      for (const uid of players) {
        const user = this.store.userById(uid);
        if (!user || user.is_bot) continue;
        let coins = 0;
        for (const round of m.state.rounds || []) {
          const row = round.results?.[uid];
          if (row) coins += Math.max(0, Math.round((Number(row.meters) || 0) / 20));
        }
        if (coins > 0) { this.store.updateUser(uid, { coins: Math.max(0, Number(user.coins) || 0) + coins }); earned[uid] = coins; }
      }
      m.state.coins = earned;
    }
    if (m.kind === 'ranked' && players.length === 2 && winnerId) {
      const ua = this.store.userById(players[0]), ub = this.store.userById(players[1]);
      if (ua && ub) {
        const da = eloDelta(ua.rating, ub.rating, winnerId === ua.id ? 1 : 0);
        const db = eloDelta(ub.rating, ua.rating, winnerId === ub.id ? 1 : 0);
        m.state.deltas = { [ua.id]: da, [ub.id]: db };
        this.store.updateUser(ua.id, { rating: Math.max(0, ua.rating + da), wins: ua.wins + (winnerId === ua.id ? 1 : 0), losses: ua.losses + (winnerId === ua.id ? 0 : 1), placements: Math.min(5, (ua.placements || 0) + 1) });
        this.store.updateUser(ub.id, { rating: Math.max(0, ub.rating + db), wins: ub.wins + (winnerId === ub.id ? 1 : 0), losses: ub.losses + (winnerId === ub.id ? 0 : 1), placements: Math.min(5, (ub.placements || 0) + 1) });
      }
    }
    this.store.saveMatch(m);
    this.broadcast(id);
    this.io.complete(m);
    this.cleanup(id);
  }

  forceStart(id) {
    const m = this.store.getMatch(id);
    if (!m) return null;
    m.status = 'running';
    m.started = now();
    m.round_number = Math.max(1, Number(m.round_number) || 1);
    m.load_deadline = now() + LOAD_MS;
    if (!m.state.rounds?.length) m.state.rounds = [{ id: `${id}-r1`, number: 1, status: 'running', winner: null, results: {}, seed: m.seed, blitz: !!m.blitz }];
    else m.state.rounds[m.state.rounds.length - 1].status = 'running';
    this.store.saveMatch(m);
    this.broadcast(id);
    return m;
  }

  forceWin(id, userId) {
    const m = this.store.getMatch(id);
    if (!m) return null;
    const players = this.store.matchPlayers(id).map(p => p.user_id);
    if (!players.includes(userId)) return null;
    const other = players.find(p => p !== userId);
    m.status = 'running';
    m.started = m.started || now();
    m.load_deadline = m.load_deadline || now() + LOAD_MS;
    m.state.results = {
      [userId]: { meters: 999999, reason: 'finished', at: now(), finished: true },
      ...(other ? { [other]: { meters: 0, reason: 'disconnect', at: now(), finished: false } } : {}),
    };
    const round = { id: `${id}-r${m.round_number || 1}`, number: m.round_number || 1, status: 'round_complete', winner: userId, results: m.state.results, seed: m.seed, blitz: !!m.blitz };
    m.state.rounds = [...(m.state.rounds || []).filter(r => r.number !== round.number), round];
    m.state.roundWins[userId] = Math.max(Number(m.state.roundWins[userId]) || 0, m.wins_required || 3);
    this.store.saveMatch(m);
    this.endMatch(id, userId);
    return this.view(id, userId);
  }

  cancel(id, reason = 'cancelled', missedLoad = false) {
    const m = this.store.getMatch(id);
    if (!m || TERMINAL.has(m.status)) return m;
    m.status = reason === 'void' ? 'void' : 'cancelled';
    m.state.cancelReason = reason;
    m.state.missedLoad = missedLoad;
    m.finished_at = now();
    this.store.saveMatch(m);
    this.broadcast(id);
    this.cleanup(id);
    return m;
  }

  cleanup(id) {
    const rt = this.runtime.get(id);
    if (!rt) return;
    clearTimeout(rt.botTimer); clearInterval(rt.botInterval);
    clearTimeout(rt.nextTimer); clearTimeout(rt.roundTimer);
    this.runtime.delete(id);
  }

  scheduleBot(id) {
    const m = this.store.getMatch(id);
    if (!m || m.kind !== 'ranked') return;
    const players = this.store.matchPlayers(id).map(p => p.user_id);
    const botId = players.find(uid => this.store.userById(uid)?.is_bot);
    if (!botId) return;
    const rt = this.runtime.get(id) || {};
    this.runtime.set(id, rt);
    clearInterval(rt.botInterval);
    const start = Number(m.started) || now();
    const opts = m.state.botOptions || {};
    const speed = Math.max(0.1, Math.min(3, Number(opts.speed) || 1));
    const delay = Math.max(0, Math.min(15000, Number(opts.delay) || 0));
    const target = Math.max(0, Math.min(50000, Number(opts.target) || 0));
    const rating = this.store.userById(botId)?.rating || 800;
    const pace = (13 + rating / 180) * speed;
    const base = 28000 + Math.max(0, 1800 - rating) + (seed() % 7000);
    const duration = target ? Math.min(base / speed, (target / pace) * 1000) : base / speed;
    rt.botTimer = setTimeout(() => {
      this.botTick(id, botId, start, duration);
      rt.botInterval = setInterval(() => this.botTick(id, botId, start, duration), 1500);
    }, Math.max(1000, start + delay + 1000 - now()));
    rt.botTimer?.unref?.(); rt.botInterval?.unref?.();
  }

  botTick(id, botId, start, duration) {
    const m = this.store.getMatch(id);
    if (!m || m.status !== 'running' || m.state.results?.[botId]) return;
    const opts = m.state.botOptions || {};
    const speed = Math.max(0.1, Math.min(3, Number(opts.speed) || 1));
    const target = Math.max(0, Math.min(50000, Number(opts.target) || 0));
    const elapsed = Math.max(0, (now() - start) / 1000);
    const pace = (13 + (this.store.userById(botId)?.rating || 800) / 180) * speed;
    const meters = Math.max(0, Math.min(target || 150000, Math.round(elapsed * pace)));
    this.score(id, botId, { t: elapsed, m: meters, lane: 0, y: 0.8 });
    const crash = opts.crash === true && meters >= Math.max(1, target || 250);
    if (elapsed * 1000 >= duration || crash) {
      const rt = this.runtime.get(id);
      if (rt) { clearInterval(rt.botInterval); rt.botInterval = null; }
      try { this.finish(id, botId, 'bot', 'finished', crash ? 0 : meters); } catch {}
    }
  }

  scheduleRoundTimeout(id) {
    const rt = this.runtime.get(id) || {};
    this.runtime.set(id, rt);
    clearTimeout(rt.roundTimer);
    rt.roundTimer = setTimeout(() => {
      const m = this.store.getMatch(id);
      if (!m || m.status !== 'running') return;
      for (const p of this.store.matchPlayers(id)) {
        const uid = p.user_id;
        if (!m.state.results?.[uid]) {
          const meters = this.store.maxMeters(id, m.round_number, uid) || 0;
          m.state.results[uid] = { meters, reason: 'disconnect', at: now(), finished: false };
        }
      }
      this.store.saveMatch(m);
      this.completeRound(id);
    }, 90_000);
    rt.roundTimer.unref?.();
  }

  sweep() {
    for (const m of this.store.db.prepare("SELECT id FROM matches WHERE status IN ('ready','running')").all()) {
      const cur = this.store.getMatch(m.id);
      if (cur) this.sweepMatch(cur.id);
    }
  }

  sweepMatch(id) {
    const m = this.store.getMatch(id);
    if (!m) return;
    const players = this.store.matchPlayers(id).map(p => p.user_id);
    if (m.status === 'ready') {
      if (now() > m.ready_deadline) {
        const accepted = m.state.ready || [];
        this.cancel(id, 'decline');
        for (const p of players) {
          if (accepted.includes(p)) this.io.user(p, { type: 'notice', text: 'Opponent did not accept.' });
        }
      }
      return;
    }
    if (m.status !== 'running') return;
    const started = Number(m.started) || 0;
    const results = m.state.results || {};
    if (started && now() > started + ROUND_HARD_MS && !players.every(p => results[p])) {
      for (const p of players) {
        if (!results[p]) results[p] = { meters: this.store.maxMeters(id, m.round_number, p) || 0, reason: 'disconnect', at: now(), finished: false };
      }
      m.state.results = results;
      this.store.saveMatch(m);
      this.completeRound(id);
      return;
    }
    if (started && now() > (Number(m.load_deadline) || (started + 60_000)) + 5_000 && !Object.keys(results).length) {
      const claimed = Object.keys(m.state.claims || {});
      if (!claimed.length) return this.cancel(id, 'no-load', true);
    }
    const one = players.find(p => results[p]);
    const other = players.find(p => !results[p]);
    if (one && other && now() > (Number(results[one].at) || 0) + 90_000) {
      results[other] = { meters: this.store.maxMeters(id, m.round_number, other) || 0, reason: 'disconnect', at: now(), finished: false };
      m.state.results = results;
      this.store.saveMatch(m);
      this.completeRound(id);
      return;
    }
    const lastSeen = Object.entries(m.state.lastSeen || {});
    if (started && now() > started + 20_000 && lastSeen.length) {
      for (const [uid, seen] of lastSeen) {
        if (!results[uid] && now() - Number(seen) > DISCONNECT_MS) {
          results[uid] = { meters: this.store.maxMeters(id, m.round_number, uid) || 0, reason: 'disconnect', at: now(), finished: false };
          m.state.results = results;
          this.store.saveMatch(m);
          this.completeRound(id);
          return;
        }
      }
    }
  }
}
