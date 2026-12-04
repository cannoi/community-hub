# Changes and Deviations from Upstream

This document tracks architectural changes and intentional deviations from the original Community Hub `0.1.0` single-node prototype up to `2.4.5` (Phase 0).

## Core Evolution (0.1.0 → 2.4.5)
1. **Cryptographic Ledger & Identity (`src/keystore.js`, `src/ledger.js`, `src/materializer.js`)**: Replaced plain database-only accounts/posts with Ed25519-signed, hash-chained per-actor event ledgers and deterministic materialized views. Old `0.1.x` users are preserved as unclaimed legacy profiles until claimed by the owner during setup.
2. **Built-in SQLite (`node:sqlite`) & Node >= 22.13 Standard**: Replaced external runtime DB bindings and stale Bun references (`bun.lock`) with Node 22 built-in `node:sqlite` (`node:22-slim` across all Dockerfiles).
3. **Optional P2P Stack Enabled by Default**: Added pinned `libp2p@3.5.1` (`Noise`, `Yamux`, `GossipSub`, `Kademlia DHT`, `mDNS`, `AutoNAT`, `Circuit Relay v2`, `DCUtR`) behind `src/net/adapter/` with graceful fallback when packages are absent.
4. **Encrypted Cloudflare Directory & Removal of Plaintext Public Seed IP**: Removed the hardcoded plaintext seed `http://14.176.78.46:8181` in favor of AES-256-GCM sealed Cloudflare Worker bootstrap (`CLOUDFLARE_SYNC_KEY`), keeping peer exchange, known peers, mDNS, and DHT intact.
5. **Feature Additions**: Added encrypted Direct Messages (`src/dm.js`), secured local P2P File Sharing (`src/net/p2p/file-share.js`), group discovery/invite codes/avatars, 7-language UI dictionary (`en`, `vi`, `zh`, `ja`, `ko`, `es`, `fr`), sensitive meta encryption (`src/net/sensitive-store.js`), and private-network isolation checks.

## Phase 0 Deviations & Stabilizations
- `package.json`: Removed dead `tests/regression-2.1.4/*.test.js` test glob (directory never existed in repo), increased test timeout from 60s to 240s, and added `test:security` and `test:e2e` scripts.
- `Dockerfile`, `Dockerfile.p2p`, `Dockerfile.seed`: Unified on `node:22-slim` (instead of `alpine` or `oven/bun`) and aligned `P2P_ENABLED=true` default across images.
- `src/http.js`: Tightened COOP/CORP to `same-origin`, added `X-Frame-Options: DENY`, and added conditional `Strict-Transport-Security` over HTTPS.
- `docs/archive/`: Moved ~46 historical point-release and phase worklogs out of root and `docs/` top level to keep operational documentation clean.
