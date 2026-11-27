import { newId } from './security.mjs';
import { publicUser, inventoryOf } from './security.mjs';

export class SocialService {
  constructor(store, hub, app) {
    this.store = store;
    this.hub = hub;
    this.app = app;
  }

  player(id) {
    const u = this.store.userById(id);
    return u ? publicUser(u) : null;
  }

  social(userIds) {
    for (const id of new Set(userIds)) this.hub.user(id, { type: 'social' });
  }

  notify(userId, kind, payload) {
    const id = this.store.addNotification(userId, kind, payload);
    const n = { id, user_id: userId, kind, payload, read: false, created_at: Date.now() };
    this.hub.user(userId, { type: 'notification', notification: n });
    return n;
  }

  friends(user) {
    const rows = this.store.friendsFor(user.id);
    const friends = [];
    for (const r of rows) {
      const otherId = r.from_id === user.id ? r.to_id : r.from_id;
      const p = this.player(otherId);
      if (!p) continue;
      friends.push({
        id: r.id, player: p, status: r.status, incoming: r.to_id === user.id,
        created: r.created_at, mine: r.from_id === user.id,
      });
    }
    const challenges = this.store.challengesFor(user.id)
      .filter(c => c.status === 'pending')
      .map(c => ({
        id: c.id, from: this.player(c.from_id), to: this.player(c.to_id),
        mode: c.mode, winsRequired: c.wins_required, status: c.status, created: c.created_at,
      })).filter(c => c.from && c.to);
    return { friends, challenges };
  }

  addFriend(user, playerId) {
    if (!playerId || playerId === user.id) throw Object.assign(new Error('Pick another player.'), { status: 400 });
    const target = this.store.userById(playerId);
    if (!target) throw Object.assign(new Error('Player not found.'), { status: 404 });
    const existing = this.store.friendshipBetween(user.id, playerId);
    if (existing) {
      if (existing.status === 'accepted') return { ok: true, already: true };
      if (existing.from_id === user.id) return { ok: true, pending: true };
      this.store.updateFriend(existing.id, 'accepted');
      this.social([user.id, playerId]);
      return { ok: true, accepted: true };
    }
    const f = this.store.addFriend(user.id, playerId);
    this.notify(playerId, 'friend-request', { from: publicUser(user), requestId: f.id });
    this.social([user.id, playerId]);
    return { ok: true, friend: f };
  }

  respondFriend(user, id, accept) {
    const f = this.store.friendship(id);
    if (!f || f.to_id !== user.id) throw Object.assign(new Error('Request not found.'), { status: 404 });
    if (f.status !== 'pending') return { ok: true };
    this.store.updateFriend(id, accept ? 'accepted' : 'declined');
    this.notify(f.from_id, 'friend-answer', { accepted: !!accept, by: publicUser(user), requestId: id });
    this.social([f.from_id, f.to_id]);
    return { ok: true };
  }

  removeFriend(user, id) {
    const f = this.store.friendship(id);
    if (!f || (f.from_id !== user.id && f.to_id !== user.id)) throw Object.assign(new Error('Friend not found.'), { status: 404 });
    this.store.deleteFriend(id);
    this.social([f.from_id, f.to_id]);
    return { ok: true };
  }

  challenge(user, playerId, mode = 'normal', winsRequired = 3) {
    if (!playerId || playerId === user.id) throw Object.assign(new Error('Pick another player.'), { status: 400 });
    const target = this.store.userById(playerId);
    if (!target) throw Object.assign(new Error('Player not found.'), { status: 404 });
    const m = mode === 'blitz' ? 'blitz' : 'normal';
    const wins = Math.max(1, Math.min(10, Number(winsRequired) || 3));
    const c = this.store.addChallenge(user.id, playerId, m, wins);
    this.notify(playerId, 'challenge', {
      from: publicUser(user), challenge: { id: c.id, mode: m, winsRequired: wins, status: 'pending' },
    });
    this.social([user.id, playerId]);
    return { ok: true, challenge: { ...c, from: publicUser(user), to: publicUser(target) } };
  }

  respondChallenge(user, id, decision) {
    const c = this.store.challenge(id);
    if (!c) throw Object.assign(new Error('Challenge not found.'), { status: 404 });
    if (decision === 'cancel') {
      if (c.from_id !== user.id) throw Object.assign(new Error('Not your challenge.'), { status: 403 });
      this.store.updateChallenge(id, 'cancelled');
      this.social([c.from_id, c.to_id]);
      return { ok: true };
    }
    if (c.to_id !== user.id) throw Object.assign(new Error('Not your challenge.'), { status: 403 });
    if (c.status !== 'pending') throw Object.assign(new Error('This challenge is closed.'), { status: 409 });
    if (decision !== 'accept') {
      this.store.updateChallenge(id, 'declined');
      this.notify(c.from_id, 'challenge-answer', { accepted: false, by: publicUser(user), challengeId: id });
      this.social([c.from_id, c.to_id]);
      return { ok: true };
    }
    const match = this.app.matches.create({
      players: [c.from_id, c.to_id], kind: 'friendly', mode: 'friendly',
      winsRequired: c.wins_required, modeHow: c.mode === 'blitz' ? 'blitz' : 'normal',
      blitz: c.mode === 'blitz',
    });
    this.store.updateChallenge(id, 'accepted', match.id);
    this.notify(c.from_id, 'challenge-answer', {
      accepted: true, by: publicUser(user), challengeId: id, matchId: match.id,
    });
    this.social([c.from_id, c.to_id]);
    return { ok: true, match: this.app.matches.view(match.id, user.id) };
  }

  notifications(user) { return this.store.notificationsFor(user.id); }
  readNotification(user, id) { this.store.readNotification(user.id, id); return { ok: true }; }

  trades(user) {
    return {
      trades: this.store.tradesFor(user.id).map(t => ({
        id: t.id, from: this.player(t.from_id), to: this.player(t.to_id),
        give: t.give, ask: t.ask, status: t.status, mine: t.from_id === user.id, created: t.created_at,
      })),
    };
  }
  trade(user, to, give, ask) {
    const target = this.store.userById(to);
    if (!target || target.id === user.id) throw Object.assign(new Error('Player not found.'), { status: 404 });
    const t = this.store.addTrade(user.id, to, give || [], ask || []);
    this.notify(to, 'trade-offer', { from: publicUser(user), tradeId: t.id });
    this.social([user.id, to]);
    return { ok: true, trade: t };
  }
  tradeAction(user, id, action) {
    const t = this.store.trade(id);
    if (!t || (t.from_id !== user.id && t.to_id !== user.id)) throw Object.assign(new Error('Trade not found.'), { status: 404 });
    if (t.status !== 'pending') throw Object.assign(new Error('This trade is closed.'), { status: 409 });
    const status = action === 'accept' ? 'accepted' : action === 'cancel' ? 'cancelled' : 'declined';
    if (action !== 'cancel' && t.to_id !== user.id) throw Object.assign(new Error('Not your offer.'), { status: 403 });
    this.store.updateTrade(id, status);
    this.notify(t.from_id, 'trade-result', { tradeId: id, status, by: publicUser(user) });
    this.social([t.from_id, t.to_id]);
    return { ok: true, status };
  }
  tradeInventory(user) {
    const inv = inventoryOf(user);
    return { copies: inv.copies, held: {}, promised: {} };
  }
}
