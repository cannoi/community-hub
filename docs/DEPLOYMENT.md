# Deployment Guide — Community Hub 2.4.5

## Runtime Standard
- **Node.js**: `>= 22.13` (required for native `node:sqlite`, `node:crypto`, and `libp2p@3.5.1` ESM dependencies).
- **Container Base**: `node:22-slim` across `Dockerfile`, `Dockerfile.p2p`, and `Dockerfile.seed`.

## Docker Compose (SoloHost / Self-Hosted)
```bash
docker compose up -d
```
- Maps `${HOST_PORT:-8181}:8080`
- Runs as non-root `USER node` with `read_only: true`, `/tmp` `tmpfs` (`noexec,nosuid,size=64m`), `security_opt: [no-new-privileges:true]`, and `HEALTHCHECK` against `/health`.
- Stores persistent state (`community.db`, `keys/`, `uploads/`) in the named volume `hub-data:/app/data`.

## Key Environment Variables
| Variable | Default | Purpose |
|---|---|---|
| `PORT` / `HOST` | `8080` (`3000` in npm start) / `0.0.0.0` | HTTP + WebSocket gateway listen address |
| `DATA_DIR` | `./data` (`/app/data` in Docker) | SQLite database, keystore, uploads |
| `HUB_PUBLIC_URL` | empty | Public HTTPS root URL of this Hub (never set to shared seed) |
| `HUB_TRUST_PROXY` | `false` (`0` hops) | Trust `X-Forwarded-For` / `X-Forwarded-Proto` behind reverse proxy |
| `HUB_ALLOW_REGISTRATION` | `false` | Allow public account registration (`false` in shipped Compose) |
| `HUB_SETUP_TOKEN` | empty | Optional setup token required for initial owner creation |
| `P2P_ENABLED` | `true` | Enable `libp2p` adapter and bootstrap manager |
| `P2P_WS_GATEWAY` | `true` | Serve P2P WebSocket tunnels on main HTTP port |
| `P2P_DIRECTORY_SEEDS` | CANNOI Cloudflare Worker URL | Rendezvous directory endpoint |
| `CLOUDFLARE_SYNC_KEY` | empty | Pre-shared secret (`SHA-256` -> AES-256-GCM key) for Worker sync |
| `P2P_FIXED_SEEDS` | empty | Optional static Hub/libp2p seed multiaddrs or URLs |
| `PRESENCE_SERVE` | `true` | Expose `/presence/v1/*` and `/p2p/*` directory routes |
| `HUB_CONTENT_SYNC` | `trusted` (`off` in private mode) | Public ledger content sync mode |
| `HUB_SYNC_SCOPE` | `interest` | `interest` (followed/engaged accounts) or `all` |

## Reverse Proxy & HTTPS
When terminating TLS in Caddy, Nginx, Traefik, or Cloudflare Tunnel:
1. Forward `Upgrade` and `Connection` headers so WebSocket P2P tunnels (`/ws` gateway) upgrade cleanly.
2. Set `HUB_TRUST_PROXY=true` and `HUB_PUBLIC_URL=https://your-domain.example`.
3. `Strict-Transport-Security: max-age=31536000; includeSubDomains` is emitted automatically when `req.socket.encrypted` is true or `HUB_TRUST_PROXY` is enabled with `X-Forwarded-Proto: https`.

## Multi-Arch CI Build
`.github/workflows/docker.yml` builds `linux/amd64` locally for `/health` smoke verification, then publishes multi-arch `linux/amd64,linux/arm64` images to GHCR via QEMU + Buildx.
