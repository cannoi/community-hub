# Installation Guide for Community Hub (v2.4.5)

Deploy via SoloHost using `Dockerfile`, `docker-compose.yml`, and `config_options.yml` (Node.js >= 22.13 on `node:22-slim`).

## Quick Start (Docker Compose)
```bash
docker compose up -d
# Open http://127.0.0.1:8181 and create the owner account
```
Data persists in the `hub-data` volume (`/app/data`). Container runs as non-root `USER node` with `read_only: true`, `/tmp` `tmpfs`, and `no-new-privileges:true`.

## Running Without Docker
1. Install Node.js `>= 22.13` (required for built-in `node:sqlite`).
2. Install exact pinned dependencies: `npm ci --ignore-scripts`
3. Start the server: `npm start` (listens on `HOST=0.0.0.0`, `PORT=3000`; `GET /health`).

## Upgrading from 0.1.x / 2.x
1. Back up first: `npm run backup` (or copy the `/app/data` volume).
2. Keep existing identity keys (`keys/keystore.json`), SQLite database (`community.db`), and uploads (`uploads/`). Migrations run automatically on startup and are strictly additive.
3. Never copy one Hub's `/app/data` directory to a second Hub; each Hub must have its own Ed25519 identity and Peer ID.

## First Run & Federation
- Set `HUB_SETUP_TOKEN` if exposing a fresh uninitialized Hub directly on the Internet before owner setup.
- Set `HUB_PUBLIC_URL=https://your.hub.example` and `HUB_TRUST_PROXY=true` when running behind an HTTPS reverse proxy or tunnel so federation links, WebSocket upgrades, and HSTS headers work cleanly.
- Full environment reference: see `docs/DEPLOYMENT.md`.

## Automatic CANNOI P2P Bootstrap
- P2P (`P2P_ENABLED=true`), same-port WebSocket gateway (`P2P_WS_GATEWAY=true`), and bounded Presence service (`PRESENCE_SERVE=true`) are enabled by default.
- By default, `P2P_DIRECTORY_SEEDS` points to the CANNOI Cloudflare Worker directory (`https://cannoi-community-bootstrap.huunghitran-datxanh.workers.dev`), requiring `CLOUDFLARE_SYNC_KEY` for AES-256-GCM sealed registration/discovery.
- `HUB_PUBLIC_URL` / `PUBLIC_URL` must identify THIS Hub's own reachable root URL, never the shared directory URL.
- For a standalone directory/presence seed node without social UI, build and run `Dockerfile.seed`.
