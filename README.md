# Reverse Surfers — backend

Authoritative multiplayer service for the Reverse Surfers web client: queue, 1v1 series,
rounds, telemetry, Elo, replays, friends/challenges, custom rooms, WebRTC voice signalling
and the local SFX library. No runtime dependencies; SQLite comes from `node:sqlite`.

The frontend lives in **`rankedsurfers-games`** and is deployed on Vercel. This service is
deployed on Render.

## Deploy on Render

### Blueprint (recommended)

1. Push this repository to GitHub.
2. In Render: **New → Blueprint**, pick the repo, apply `render.yaml`.
3. Set `RS_PUBLIC_ORIGIN` to the Vercel URL (e.g. `https://rankedsurfers-games.vercel.app`)
   when Render asks for the value marked `sync: false`.
4. After the first deploy, copy the service URL (`https://rankedsurfers-backend.onrender.com`
   unless it was taken) and set `RS_API_BASE` to it in Vercel.

### Manual web service

- Runtime: **Node**
- Build command: `npm ci --omit=dev`
- Start command: `node server.mjs`
- Health check path: `/healthz`
- Node version: **24.22.1** (`NODE_VERSION` or `.node-version`)

The service reads `PORT` from Render automatically and listens on `0.0.0.0`.

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8123` | HTTP port (Render sets it). |
| `HOST` | `0.0.0.0` | Bind address. |
| `RS_CROSS_SITE` | off | Only for a direct cross-origin API client: the cookie becomes `SameSite=None; Secure`. The Vercel deployment proxies `/api`, so it leaves this off. |
| `RS_ALLOWED_ORIGINS` | `*` | Comma-separated allowlist (`https://game.example.com,*.vercel.app`). `*` reflects any origin, which keeps Vercel previews working. |
| `RS_PUBLIC_ORIGIN` | empty | Frontend URL, shown on `GET /`. |
| `RS_SECRET` | random per process | Signs the 60 s WebSocket tickets. Set the same value on every instance if you scale past one. |
| `RS_DATA_DIR` | `./.local-data` | Folder for the SQLite file. Point it at a mounted disk for persistence. |
| `RS_DB` | `$RS_DATA_DIR/reverse-surfers.sqlite` | Exact database path. |
| `RS_WAV_DIR` | `./wav` | Root folder served by `GET /sfx/*`. |
| `RS_SITE` | `./site` | Optional static copy of the frontend (not present in this repo). |
| `RS_COOKIE_SECURE` | follows `RS_CROSS_SITE` | Force `Secure` on the session cookie. |

### Persistence

Free Render web services have an ephemeral disk: accounts, matches and replays reset on
deploy/restart. The seeded `Surfer` account and its session survive because the demo salt is
fixed and the session token is signed with the account; custom accounts and match history do
not. For durable data use a plan with disks, mount one (e.g. `/var/data`) and set
`RS_DATA_DIR=/var/data`. The commented block in `render.yaml` shows the exact configuration.

## API surface

- `GET /healthz` — liveness probe.
- `POST /api/auth/register`, `/api/auth/login`, `/api/auth/logout` — HttpOnly session cookie `rs_session`.
- `GET /api/me`, `/api/profile`, `/api/config`, `/api/season`.
- `GET /api/online` — the players with an open lobby socket right now (`players`, `list`: id, name, rating, rank); bots never connect, so an empty lobby is `0`.
- `GET /api/ws-ticket` — 60 s ticket for the direct Render WebSocket.
- `POST /api/queue`, `GET /api/queue`, `DELETE /api/queue` — ranked queue (real players only; no bot fallback, an unfilled queue waits).
- `POST /api/matches/:id/ready|claim|finish|forfeit|mode-vote|telemetry|chat`.
- `GET|POST /api/custom*`, `/api/friends*`, `/api/challenges*`, `/api/trades*`.
- `GET /api/ghosts`, `GET /api/shared-replays/:code`, `POST /api/matches/:id/replay-share`.
- `POST /api/cheats` and `GET /api/cheats/state` — local cheat menu actions.
- `GET /sfx/*.wav` — 187-file SFX library with `Range` support.
- `GET /ws` — lobby socket; `GET /match-ws/:id` — room socket (RFC 6455, cookie or `?ticket=` authenticated).

Protocol identifiers used by the Unity build are unchanged: `storm-20261117`,
`rs-20261117`, header `X-Ranked-Release`, cookie `rs_session`.

## Split-origin behaviour

The deployed frontend proxies `/api/*` through Vercel, so the browser sees same-origin
requests; the session cookie is `SameSite=Lax`, HttpOnly and first-party. `RS_CROSS_SITE=1`
is only needed for a direct cross-origin client.

- `OPTIONS` preflights answer `204` with `Access-Control-Allow-Origin` echoed,
  `Access-Control-Allow-Credentials: true`, and the `X-Ranked-Release` / `X-Ranked-Shop`
  headers allowed.
- Every API, `/sfx` and `/healthz` response carries
  `Cross-Origin-Resource-Policy: cross-origin` so the Unity page can keep
  `Cross-Origin-Embedder-Policy: require-corp`.
- WebSockets are opened directly on Render (Vercel does not relay `Upgrade`); the page
  gets a 60 s ticket from `GET /api/ws-ticket` and appends `?ticket=...`.

## Keep the free Render service awake

Render free web services spin down after 15 minutes without traffic, and the next request
pays a 30–60 s cold start. `.github/workflows/keep-render-awake.yml` runs every 5 minutes
(GitHub's minimum schedule) and calls `GET /healthz`, accepting only an HTTP 200 whose JSON
contains `"ok":true`; it is independent of the frontend and needs no secret. Trigger it once
from **Actions → Keep Render awake → Run workflow** after
the first push to `main`, so the schedule is registered immediately.

Scheduled workflows run only on the default branch, can be delayed a few minutes under
GitHub load, and are paused after 60 days of repository inactivity. The 5-minute interval
leaves margin below Render's 15-minute idle timer.

## Local run

```bash
npm ci
npm start                 # http://localhost:8123 (API only; GET / returns service info)
RS_CROSS_SITE=1 RS_DB=/tmp/rs.sqlite npm start
```

## Licence

Archive/reconstruction project. Game assets and the original game belong to their authors.
Do not redistribute publicly without permission.
