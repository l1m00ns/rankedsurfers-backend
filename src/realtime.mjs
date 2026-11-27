import crypto from 'node:crypto';
import { SESSION_COOKIE } from './config.mjs';
import { cookieValue, readWsTicket } from './security.mjs';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 6 * 1024 * 1024;

function encodeFrame(value, opcode = 1) {
  const data = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
  let head;
  if (data.length < 126) {
    head = Buffer.from([0x80 | opcode, data.length]);
  } else if (data.length < 65536) {
    head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(data.length, 2);
  } else {
    head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127;
    head.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([head, data]);
}
function closeFrame(code = 1000, reason = '') {
  const r = Buffer.from(String(reason).slice(0, 120));
  const p = Buffer.alloc(2 + r.length); p.writeUInt16BE(code, 0); r.copy(p, 2);
  return encodeFrame(p, 8);
}

export class RealtimeHub {
  constructor(store) {
    this.store = store;
    this.lobby = new Map();      // userId -> Set(conn)
    this.rooms = new Map();      // matchId -> Set(conn)
    this.conns = new Set();
    this.onMessage = () => {};
    this.onClose = () => {};
    this.heartbeat = setInterval(() => this.ping(), 30_000);
    this.heartbeat.unref?.();
  }

  attach(server) {
    server.on('upgrade', (req, socket) => this.upgrade(req, socket));
  }

  sessionUser(req, url) {
    const byCookie = this.store.sessionUser(cookieValue(req, SESSION_COOKIE));
    if (byCookie) return byCookie;
    // Cross-origin socket (Vercel page -> Render): the page sends a 60 s ticket
    // from /api/ws-ticket because the session cookie is first-party to Vercel.
    const id = readWsTicket(url?.searchParams?.get('ticket'));
    return id ? this.store.userById(id) : null;
  }

  upgrade(req, socket) {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const key = req.headers['sec-websocket-key'];
      if (!key) return this.reject(socket, 400, 'Bad WebSocket request');
      const user = this.sessionUser(req, url);
      if (!user) return this.reject(socket, 401, 'Sign in first');
      let kind = null, matchId = null;
      if (url.pathname === '/ws') kind = 'lobby';
      else {
        const m = url.pathname.match(/^\/match-ws\/([^/]+)$/);
        if (m) { kind = 'room'; matchId = decodeURIComponent(m[1]); }
      }
      if (!kind) return this.reject(socket, 404, 'Unknown socket');
      if (kind === 'room' && !this.store.matchPlayer(matchId, user.id)) return this.reject(socket, 403, 'Not in this match');
      const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.setNoDelay?.(true);
      const conn = { socket, user, kind, matchId, alive: true, buffer: Buffer.alloc(0), fragments: [], fragmentOpcode: 1 };
      this.conns.add(conn);
      if (kind === 'lobby') {
        const old = this.lobby.get(user.id);
        if (old) for (const c of old) this.close(c, 4000, 'Elsewhere');
        this.lobby.set(user.id, new Set([conn]));
        this.send(conn, { type: 'connected', serverNow: Date.now() });
      } else {
        if (!this.rooms.has(matchId)) this.rooms.set(matchId, new Set());
        this.rooms.get(matchId).add(conn);
        this.send(conn, { type: 'connected', matchId, serverNow: Date.now() });
      }
      socket.on('data', (chunk) => this.data(conn, chunk));
      socket.on('error', () => this.drop(conn));
      socket.on('close', () => this.drop(conn));
      socket.on('end', () => this.drop(conn));
    } catch {
      try { socket.destroy(); } catch {}
    }
  }

  reject(socket, code, message) {
    const body = Buffer.from(message);
    socket.write(`HTTP/1.1 ${code} ${message}\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`);
    socket.end(body);
  }

  data(conn, chunk) {
    if (!conn.alive) return;
    conn.buffer = Buffer.concat([conn.buffer, chunk]);
    while (conn.buffer.length >= 2) {
      const b0 = conn.buffer[0], b1 = conn.buffer[1];
      const fin = !!(b0 & 0x80), opcode = b0 & 0x0f, masked = !!(b1 & 0x80);
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (conn.buffer.length < 4) return; len = conn.buffer.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (conn.buffer.length < 10) return; const n = conn.buffer.readBigUInt64BE(2); if (n > BigInt(MAX_FRAME)) return this.close(conn, 1009, 'Too large'); len = Number(n); off = 10; }
      if (len > MAX_FRAME) return this.close(conn, 1009, 'Too large');
      const need = off + (masked ? 4 : 0) + len;
      if (conn.buffer.length < need) return;
      let mask = null;
      if (masked) { mask = conn.buffer.subarray(off, off + 4); off += 4; }
      let payload = Buffer.from(conn.buffer.subarray(off, off + len));
      conn.buffer = conn.buffer.subarray(need);
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      if (opcode === 0x8) { this.close(conn, 1000, ''); return; }
      if (opcode === 0x9) { this.sendRaw(conn, encodeFrame(payload, 0xA)); continue; }
      if (opcode === 0xA) { conn.alive = true; continue; }
      if (opcode === 0x1 || opcode === 0x2) {
        conn.fragments = [payload]; conn.fragmentOpcode = opcode;
        if (fin) this.deliver(conn, opcode, payload);
      } else if (opcode === 0x0) {
        conn.fragments.push(payload);
        if (fin) this.deliver(conn, conn.fragmentOpcode, Buffer.concat(conn.fragments));
      }
    }
  }

  deliver(conn, opcode, payload) {
    if (opcode !== 0x1) return;
    let msg;
    try { msg = JSON.parse(payload.toString('utf8')); } catch { return; }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
    try { this.onMessage(conn, msg); } catch (e) { console.warn('ws message', e.message); }
  }

  send(conn, obj) { this.sendRaw(conn, encodeFrame(JSON.stringify(obj), 1)); }
  sendRaw(conn, frame) { try { if (conn.alive && conn.socket.writable) conn.socket.write(frame); } catch {} }

  userSockets(userId) {
    const out = [];
    for (const c of this.conns) if (c.user.id === userId && c.kind === 'lobby') out.push(c);
    return out;
  }
  roomSockets(matchId) {
    return [...(this.rooms.get(matchId) || [])];
  }
  user(userId, obj) {
    for (const c of this.conns) if (c.user.id === userId) this.send(c, obj);
  }
  lobbyUser(userId, obj) { for (const c of this.userSockets(userId)) this.send(c, obj); }
  room(matchId, obj, { except = null } = {}) {
    for (const c of this.roomSockets(matchId)) if (c.user.id !== except) this.send(c, obj);
  }
  ack(conn, requestId, result, error = null, status = 200) {
    this.send(conn, { type: 'ack', requestId, ...(error ? { error, status } : { result }) });
  }
  close(conn, code = 1000, reason = '') {
    if (!conn.alive) return;
    conn.alive = false;
    try { conn.socket.write(closeFrame(code, reason)); } catch {}
    setTimeout(() => { try { conn.socket.destroy(); } catch {} }, 20);
    this.drop(conn);
  }
  drop(conn) {
    if (!conn || conn.dropped) return;
    conn.dropped = true; conn.alive = false;
    this.conns.delete(conn);
    if (conn.kind === 'lobby') {
      const set = this.lobby.get(conn.user.id);
      if (set) { set.delete(conn); if (!set.size) this.lobby.delete(conn.user.id); }
    } else if (conn.kind === 'room') {
      const set = this.rooms.get(conn.matchId);
      if (set) { set.delete(conn); if (!set.size) this.rooms.delete(conn.matchId); }
    }
    try { this.onClose(conn); } catch {}
  }
  ping() {
    for (const c of this.conns) {
      if (!c.alive) continue;
      try { c.socket.write(encodeFrame(Buffer.alloc(0), 0x9)); } catch { this.drop(c); }
    }
  }
}
