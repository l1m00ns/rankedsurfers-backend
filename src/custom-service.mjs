import crypto from 'node:crypto';

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export class CustomService {
  constructor(store, hub, app) {
    this.store = store;
    this.hub = hub;
    this.app = app;
    this.timer = setInterval(() => this.sweep(), 10_000);
    this.timer.unref?.();
  }

  code() {
    for (let i = 0; i < 20; i++) {
      let s = '';
      for (let k = 0; k < 5; k++) s += ALPHABET[crypto.randomInt(ALPHABET.length)];
      if (!this.store.customGet(s)) return s;
    }
    throw Object.assign(new Error('Could not create a room code.'), { status: 500 });
  }

  player(id) { return this.store.userById(id); }

  roomView(room, user) {
    const other = room.guestId === user.id ? room.hostId : room.guestId;
    const p = other ? this.player(other) : null;
    return {
      code: room.code, wins: room.wins, mode: room.mode,
      role: room.hostId === user.id ? 'host' : 'guest',
      stage: room.stage,
      with: p ? { id: p.id, name: p.name } : null,
      seriesId: room.seriesId || null, matchId: room.matchId || null,
      again: room.hostId === user.id ? !!room.againHost : !!room.againGuest,
      theirAgain: room.hostId === user.id ? !!room.againGuest : !!room.againHost,
      expiresAt: room.expiresAt,
    };
  }

  send(room, closed = null, why = '') {
    if (!room) return;
    for (const id of [room.hostId, room.guestId].filter(Boolean)) {
      this.hub.user(id, closed
        ? { type: 'custom', room: null, closed, why }
        : { type: 'custom', room: this.roomView(room, this.player(id)) });
    }
  }

  notify(room, why = '') {
    if (!room) return;
    this.send(room, null, why);
  }

  get(user) {
    const room = this.store.customForUser(user.id);
    if (!room) return { room: null };
    if (room.expiresAt < Date.now() || room.stage === 'closed') {
      this.store.customDelete(room.code);
      this.send(room, room.code, 'Room expired');
      return { room: null };
    }
    if (room.stage === 'accept' && room.matchId) {
      const m = this.store.getMatch(room.matchId);
      if (!m || ['complete', 'void', 'cancelled'].includes(m.status)) {
        if (m?.status === 'cancelled') {
          room.stage = 'open'; room.guestId = null; room.matchId = null; room.seriesId = null;
          room.expiresAt = Date.now() + 10 * 60_000;
          this.store.customSave(room);
        } else if (m?.status === 'complete' || m?.status === 'void') {
          room.stage = 'over';
          this.store.customSave(room);
        }
      } else if (m.status === 'running') {
        room.stage = 'playing';
        this.store.customSave(room);
      }
    }
    room.expiresAt = Math.max(room.expiresAt, Date.now() + 2 * 60_000);
    this.store.customSave(room);
    return { room: this.roomView(room, user) };
  }

  create(user, wins, mode) {
    const existing = this.store.customForUser(user.id);
    if (existing && existing.expiresAt > Date.now()) throw Object.assign(new Error('You already have a room.'), { status: 409 });
    const room = {
      code: this.code(), hostId: user.id, guestId: null, wins: Math.max(1, Math.min(10, Number(wins) || 3)),
      mode: mode === 'blitz' ? 'blitz' : 'normal', stage: 'open', seriesId: null, matchId: null,
      againHost: false, againGuest: false, expiresAt: Date.now() + 10 * 60_000, createdAt: Date.now(),
    };
    this.store.customSave(room);
    this.send(room);
    return { room: this.roomView(room, user) };
  }

  join(user, code) {
    const room = this.store.customGet(String(code || '').toUpperCase());
    if (!room || room.expiresAt < Date.now()) throw Object.assign(new Error('Room not found.'), { status: 404 });
    if (room.hostId === user.id) return { room: this.roomView(room, user) };
    if (room.guestId && room.guestId !== user.id) throw Object.assign(new Error('This room is full.'), { status: 409 });
    room.guestId = user.id;
    room.stage = 'accept';
    const match = this.app.matches.create({
      players: [room.hostId, user.id], kind: 'custom', mode: 'friendly',
      winsRequired: room.wins, modeHow: 'custom', customRoom: room.code, blitz: room.mode === 'blitz',
    });
    room.matchId = match.id; room.seriesId = match.id; room.expiresAt = Date.now() + 10 * 60_000;
    this.store.customSave(room);
    this.send(room);
    return { room: this.roomView(room, user), match: this.app.matches.view(match.id, user.id) };
  }

  again(user) {
    const room = this.store.customForUser(user.id);
    if (!room || room.stage !== 'over') throw Object.assign(new Error('No finished room to rematch.'), { status: 409 });
    if (room.hostId === user.id) room.againHost = true; else room.againGuest = true;
    if (room.againHost && room.againGuest) {
      const match = this.app.matches.create({
        players: [room.hostId, room.guestId], kind: 'custom', mode: 'friendly',
        winsRequired: room.wins, modeHow: 'custom', customRoom: room.code, blitz: room.mode === 'blitz',
      });
      room.matchId = match.id; room.seriesId = match.id; room.stage = 'accept';
      room.againHost = false; room.againGuest = false; room.expiresAt = Date.now() + 10 * 60_000;
      this.store.customSave(room);
      this.send(room);
      return { room: this.roomView(room, user), match: this.app.matches.view(match.id, user.id) };
    }
    this.store.customSave(room);
    this.send(room);
    return { room: this.roomView(room, user) };
  }

  leave(user) {
    const room = this.store.customForUser(user.id);
    if (!room) return { ok: true };
    if (room.hostId === user.id) {
      this.store.customDelete(room.code);
      this.send(room, room.code, 'The host closed the room');
    } else {
      room.guestId = null; room.stage = 'open'; room.matchId = null; room.seriesId = null;
      room.againHost = false; room.againGuest = false; room.expiresAt = Date.now() + 10 * 60_000;
      this.store.customSave(room);
      this.hub.user(room.hostId, { type: 'custom', room: this.roomView(room, this.player(room.hostId)) });
      this.hub.user(user.id, { type: 'custom', room: null, closed: room.code, why: 'You left the room' });
    }
    return { ok: true };
  }

  onComplete(match) {
    if (match.kind !== 'custom' || !match.custom_room) return;
    const room = this.store.customGet(match.custom_room);
    if (!room || room.matchId !== match.id) return;
    room.stage = 'over'; room.againHost = false; room.againGuest = false;
    this.store.customSave(room);
    this.send(room);
  }

  sweep() {
    const codes = this.store.db.prepare('SELECT code FROM custom_rooms').all();
    for (const { code } of codes) {
      const room = this.store.customGet(code);
      if (room && room.expiresAt < Date.now()) {
        this.store.customDelete(room.code);
        this.send(room, room.code, 'Room expired');
      }
    }
  }
}
