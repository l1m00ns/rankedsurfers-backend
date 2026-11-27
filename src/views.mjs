import crypto from 'node:crypto';
import { BUILD } from './config.mjs';
import { publicUser } from './security.mjs';

export function integrity6(matchId, userId, round = 1) {
  const h = crypto.createHash('sha256').update(`${matchId}:${userId}:${round}:reverse-surfers`).digest('hex');
  return { v: 1, id: h.slice(0, 32), key: h.slice(32, 64), matchId, playerId: userId, build: BUILD };
}

export function buildMatchView(store, match, viewerId) {
  if (!match) return null;
  const state = match.state || {};
  const rows = store.matchPlayers(match.id);
  const accepted = (state.ready || []).includes(viewerId);
  const reveal = accepted || match.status !== 'ready';
  const players = rows.map((p) => {
    const u = store.userById(p.user_id);
    if (!u) return null;
    const pub = publicUser(u);
    if (!reveal && u.id !== viewerId) {
      return {
        ...pub, name: '???', rating: 0, rank: 'Unranked', position: null,
        wins: 0, losses: 0, anonymous: true,
      };
    }
    return pub;
  }).filter(Boolean);
  const vote = state.modeVote || { open: false, votes: {} };
  return {
    id: match.id,
    seriesId: match.series_id,
    status: match.status,
    mode: match.mode,
    kind: match.kind,
    modeHow: match.mode_how || null,
    customRoom: match.custom_room || null,
    players,
    ready: state.ready || [],
    ready_deadline: Number(match.ready_deadline) || 0,
    started: Number(match.started) || 0,
    load_deadline: Number(match.load_deadline) || 0,
    roundNumber: Number(match.round_number) || 0,
    seed: Number(match.seed) || 0,
    blitz: !!match.blitz,
    winsRequired: Number(match.wins_required) || 3,
    roundWins: state.roundWins || {},
    rounds: state.rounds || [],
    results: state.results || {},
    deltas: state.deltas || {},
    coins: state.coins || {},
    winner: match.winner_id || null,
    skipVotes: state.skipVotes || [],
    skipAvailable: !!state.skipAvailable,
    modeVote: { open: !!vote.open, mine: vote.votes?.[viewerId] || null },
    matchSocket: `/match-ws/${encodeURIComponent(match.id)}`,
    integrity6: match.status === 'running' && !(state.results || {})[viewerId]
      ? integrity6(match.id, viewerId, match.round_number) : null,
    cancelReason: state.cancelReason || null,
    missedLoad: state.missedLoad || false,
    serverNow: Date.now(),
    created: Number(match.created_at) || 0,
    finished: Number(match.finished_at) || 0,
  };
}

export function eloDelta(a, b, score, k = 32) {
  const expected = 1 / (1 + 10 ** ((Number(b) - Number(a)) / 400));
  let d = Math.round(k * (score - expected));
  if (d === 0) d = score > 0.5 ? 1 : -1;
  return d;
}
