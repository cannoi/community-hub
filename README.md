# Community Hub 2.4.5

Lightweight, self-hosted **community + P2P federated social network** built on Node.js `>= 22.13` (zero external runtime deps in core; pinned `libp2p` stack for optional P2P). Bilingual English / Tiếng Việt UI (plus 5 additional selectable UI languages).

Mạng xã hội cộng đồng tinh gọn, tự lưu trữ, hỗ trợ liên kết P2P giữa các Hub. Chạy chuẩn trên Node.js `>= 22.13` với khóa phiên bản `libp2p` cố định.

## Features
- **Social Hub UI**: Home, Explore (Local + Federated Network), Notifications, Bookmarks, Groups (discovery, search, invite codes, group avatars, file sharing), P2P File Sharing, Direct Messages, Network, Assistant, Settings.
- **Cryptographic Identity & Signed Ledger**: Ed25519 account identity (`hub1_…`) with append-only, hash-chained event ledger; views (`posts`, `users`) can be rebuilt via `POST /api/admin/reindex`.
- **P2P & Federation**: HTTPS federation (`/federation/v1/*`) + `libp2p` (`Noise XX`, `Yamux`, `GossipSub`, `Kademlia DHT`, `mDNS`, `Circuit Relay v2` / `DCUtR`), WebSocket gateway on the app HTTP port, and AES-256-GCM sealed Cloudflare directory bootstrap.
- **Direct Messages**: Encrypted end-to-end between Hub keys via `X25519 + HKDF-SHA256 + AES-256-GCM` with `Ed25519` envelope signatures (same-Hub + P2P/federated relay).
- **Security Hardened**: Scrypt passwords, HttpOnly SameSite=Lax cookies + CSRF tokens, strict CSP (`script-src 'self'`), `X-Frame-Options: DENY`, `COOP`/`CORP: same-origin`, conditional `HSTS` over HTTPS, SSRF-guarded outbound requests, bounded parsing & rate limits.

## Honest Current Limits
- Direct Messages do not yet implement forward-secrecy ratcheting (planned for later phases).
- HTTP federation fallback permits `http://` to public IPs without transport-layer encryption unless fronted by HTTPS/TLS or replaced by mandatory Sealed Channel / libp2p Noise (Phase 1 target).
- Followers-only posts and group content stay on the local Hub; public post deletion emits tombstones but cannot force-erase copies already stored on remote Hubs.

## Quick Start
```bash
# Docker (SoloHost / self-hosted)
docker compose up -d
# Open http://127.0.0.1:8181 and create the owner account
```
Local Node (`>= 22.13`):
```bash
npm ci --ignore-scripts
npm start   # http://0.0.0.0:3000 (GET /health)
```

## Documentation
- `INSTALL.md` — Install & upgrade steps
- `docs/STATUS.md` — Feature status & known gaps
- `docs/DEPLOYMENT.md` — Environment variables, Docker, reverse proxy & ports
- `docs/SECURITY.md` — Security controls, headers & threat scope
- `docs/FEDERATION.md` — Federation, P2P bootstrap & AES-256-GCM sync
- `docs/CHANGES_AND_DEVIATIONS.md` — Changes from upstream & runtime alignment
- `docs/ARCHITECTURE.md`, `docs/OPERATIONS.md`, `docs/NETWORK_DIAGNOSTICS.md`, `docs/TEST_REPORT.md`, `docs/MIGRATION_ROLLBACK.md`
- `docs/PHASE_0_REPORT.md` — Phase 0 baseline, fixes, and verification report

## Tests
- `npm test` — Full automated unit + integration test suite
- `npm run test:p2p` — P2P discovery, replication, federated search & SoloHost load suite
- `npm run test:security` — Security, hardening, crypto & reliability checks
- `npm run release:check` — Release hygiene & lockfile verification
- `npm run test:e2e` — Playwright browser E2E suite (requires Playwright + headless Chromium)
