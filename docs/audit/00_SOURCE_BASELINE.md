# 00 — Source Baseline & System Inventory (`community-hub` 2.4.5)

**Audit Target**: `https://github.com/cannoi/community-hub.git`  
**Audit Date**: 2026-11-30  
**Scope**: Read-only codebase inspection, live isolated server execution, automated test/benchmark suite verification, and target architecture design. Zero product source files were altered.

---

## 1. Repository, Runtime & Build Environment

| Attribute | Verified Value | Evidence / Notes |
|---|---|---|
| Upstream Git Commit | `97b476fbdd661bff3c2c9457b192f3f937937188` | Clean clone inspected in `/tmp/hub-audit-baseline` (279 files excl. `.git` / `node_modules`) |
| Package Name / Version | `community-hub` / `2.4.5` | `package.json` (`"private": true`, `"main": "server.js"`) |
| Node.js Runtime | `v22.23.5` (constraint `>=22.13`) | Satisfies built-in `node:sqlite` (`DatabaseSync` WAL mode) & ESM dynamic `import()` for libp2p |
| Container Base | `FROM node:22-slim AS deps` / runner | Verified in upstream `Dockerfile` (note: line 1 `# syntax=docker/dockerfile:1` breaks `release:check` version parser) |
| Lockfile Integrity | `package-lock.json` (`103` entries) | Complete, exact-pinned direct dependencies; `npm ci --ignore-scripts` succeeded cleanly |
| Vulnerability Audit | `0` vulnerabilities across `102` installed packages | `evidence/npm-audit.json` (`npm audit --json`) |
| Stale Version Strings | `lib/app-adapter.js` (`'2.3.5'`), `RELEASE_NOTES.md` (`0.1.0`) | Causes `release:check` blocker on release notes and stale context fed to AI adapter |

### Pre-Existing Workspace Divergence (Read-Only Observation)
All baseline tests, benchmarks, and source audits were executed against the clean upstream clone (`97b476f`). The `/app/applet` working tree already contained 11 locally modified/untracked files prior to this audit (`bun.lock`, `.env.example`, `CHANGELOG.md`, `Dockerfile`, `.github/workflows/docker.yml`, `RELEASE_NOTES.md`, `public/app.css`, `public/i18n.js`, `public/views.js`, `src/federation/peers.js`, `tests/network-ui-fixes.test.js`). None of these files were touched during the audit, and `diff -rq` verified zero audit mutations to any workspace source/config file.

---

## 2. Exact `package.json` Dependency Inventory (libp2p Stack)

All 16 direct runtime dependencies belong to the optional/default libp2p stack; core HTTP, SQLite, Ed25519/X25519/AES-GCM crypto (`node:crypto`), and static UI have **zero third-party runtime dependencies**:

| Package | Version Pin | Role in Runtime |
|---|---|---|
| `libp2p` | `3.5.1` | Core P2P host (`src/net/p2p/libp2p-adapter.js`) |
| `@libp2p/noise` | `17.0.7` | Connection encryption (`Noise_XX_25519_ChaChaPoly_SHA256`) |
| `@libp2p/yamux` | `8.0.7` | Stream multiplexing over WebSocket connections |
| `@libp2p/websockets` | `10.1.25` | Primary libp2p transport (`/ws`) |
| `@libp2p/identify` | `4.1.18` | Peer identity/protocol/observed multiaddr exchange |
| `@libp2p/ping` | `3.1.17` | Connection liveness checks |
| `@libp2p/peer-id` | `6.0.18` | `12D3KooW...` libp2p PeerId derivation & validation |
| `@libp2p/crypto` | `5.2.0` | Ed25519 libp2p private key generation/protobuf encoding |
| `@multiformats/multiaddr` | `13.0.3` | Multiaddr parsing |
| `@libp2p/bootstrap` | `12.0.37` | Static libp2p multiaddr seed provider |
| `@libp2p/kad-dht` | `16.4.10` | Kademlia DHT (`/cannoi/kad/1.0.0`, client/server mode) |
| `@libp2p/gossipsub` | `17.2.1` | PubSub overlay (`GossipBus` on topic `cannoi/net/v1`) |
| `@libp2p/mdns` | `12.0.37` | Zero-config LAN peer discovery (`20000ms` interval) |
| `@libp2p/autonat` | `3.0.33` | Reachability probing (listed in `package.json`; adapter pairs with custom `self-heal` & `public-ip`) |
| `@libp2p/circuit-relay-v2` | `4.2.18` | Relay transport & opt-in relay reservation server |
| `@libp2p/dcutr` | `3.0.33` | Direct Connection Upgrade through Relay |

---

## 3. Database Schema & Migrations (`src/db.js`)

SQLite opens via `node:sqlite` (`DatabaseSync`) with WAL mode, `busy_timeout`, foreign keys, and 13 sequential, contiguous migrations (`scripts/release-check.js` PASS):

| ID | Migration Name | Purpose |
|---|---|---|
| `1` | `baseline-original-schema` | Core tables (`users`, `sessions`, `posts`, `media`, `follows`, `groups`, `group_members`, `meta`, etc.) |
| `2` | `accounts-posts-media-columns` | `account_id`, `pubkey`, post visibility/metadata, media columns |
| `3` | `ledger-peers-social` | `events` ledger, `peers`, `notifications`, `likes`, `bookmarks`, `blocks`, `reports`, `audit_log` |
| `4` | `media-owners` | Media ownership tracking & signed URL ownership |
| `5` | `feedback_outbox` | Outbound anonymized feedback queue |
| `6` | `presence-remote-cache` | `remote_cache` bounded remote post cache (`maxRemoteCache`) |
| `7` | `p2p-offline-outbox` | `p2p_outbox` store-and-forward queue for offline peers |
| `8` | `p2p-sync-checkpoints` | `p2p_sync_events` and `p2p_sync_checkpoints` for `(topic, origin, seq)` sync |
| `9` | `p2p-bootstrap-peer-db` | `p2p_known_peers` & `p2p_peer_registry` tables |
| `10` | `p2p-distributed-public-index` | Inverted index tables (`p2p_index_docs`, `p2p_index_terms`, shard metadata) |
| `11` | `p2p-index-replication` | Replicated shard tables & oplog (`p2p_replica_oplog`, `p2p_replica_peers`) |
| `12` | `phase7-delta-sync-self-healing` | Actor head cursors, `sync_gaps`, `quarantined_events`, `integrity_reports` |
| `13` | `x-social-threads-privacy-dm` | `direct_messages`, `dm_pub` on `users`, thread/reply metadata |

---

## 4. npm Scripts & CLI Tools

| Script | Command | Role |
|---|---|---|
| `start` | `PORT=3000 HOST=0.0.0.0 node server.js` | Production server entry point |
| `dev` | `PORT=3000 HOST=0.0.0.0 DATA_DIR=... node server.js` | Development runner |
| `build` / `lint` | `node --check server.js` | Single-file syntax check only (does not check `src/`) |
| `test` | `node --test --test-concurrency=1 ... tests/*.test.js tests/presence/*.test.js` | 16 test suites (`401` tests) |
| `test:p2p` | 24 P2P/network test files (`node --test`) | Subset focused on P2P, index, delta sync, security, load |
| `test:security` | 5 security test suites | Crypto, SSRF, auth, sync hardening (`36` tests) |
| `test:e2e` | `node tests/ui.e2e.js` | Headless browser E2E (unrunnable without Playwright/Chromium) |
| `test:adapter` | `node --test ... tests/net-adapter.test.js` | Adapter mode defaults (`4` tests) |
| `backup` / `restore` | `node scripts/backup.js` / `scripts/restore.js` | Encrypted/ZIP backup & restore CLI |
| `seed` | `node scripts/presence-seed.js` | Standalone CANNOI discovery/bootstrap seed process |
| `release:check` | `node scripts/release-check.js` | Static pre-release gate (syntax, migrations, pins, secrets, docs, versions) |
| `sim:scale` | `node scripts/scale-sim.js` | Single-process algorithmic scaling simulation (`100`..`1M` hubs) |

---

## 5. Complete Subsystem-by-Subsystem Architecture Map

| Subsystem | Primary Source Files | Entry Points / APIs | Data Flow & Protocols | Automated Coverage | Verified Status & Limitations |
|---|---|---|---|---|---|
| **Identity, Auth & Keystore** | `src/keystore.js`, `src/auth.js`, `src/identity-recovery.js`, `src/net/sensitive-store.js` | `/api/setup`, `/api/login`, `/api/logout`, `/api/session`, `/api/account/*` | Ed25519 keys (`hub1_<base32>`), X25519 DM subkey, HKDF-SHA256 at-rest keystore (`AES-256-GCM`), `scrypt` passwords, HMAC/DB sessions, double-submit CSRF | `hardening.test.js`, `reliability.test.js` | **Solid core**. No 2FA/TOTP; brute-force & rate limiters are in-memory only (reset on restart). |
| **Event Ledger & Materializer** | `src/ledger.js`, `src/materializer.js`, `src/federation/delta.js` | `Ledger.append()`, `ingestBatch()`, `reindex()`, `Audit.auditChain()`, `Repair` | Canonical JSON signed with Ed25519 + SHA-256 `prev_hash` chain per `actor_id` & `seq`; materialized into `posts`, `follows`, `likes`, `users` | `ledger.test.js`, `p2p-delta-sync-healing.test.js` | **Strong core design**, but `PeerManager.syncPeer` / `InterestFilter` race breaks trusted delta sync in tests (`BUG-1`); separate unverified `SyncEngine` exists in parallel. |
| **Social Features, Groups & Local Search** | `src/social.js`, `src/routes/social.js`, `src/net/unfurl.js` | `/api/posts`, `/api/feed`, `/api/groups/*`, `/api/search`, `/api/notifications` | SQLite queries for `public` / `followers` / `group` / `private` scopes; thread replies; likes, bookmarks, blocks, reports | `social-x-threads.test.js`, `security.test.js` | Privacy scopes verified in live test. Local `/api/search` uses unindexed `LIKE '%q%'` full table scans (`src/social.js:663`). |
| **HTTP Federation & Anti-Entropy** | `src/federation/peers.js`, `src/federation/interest.js`, `src/federation/transport.js`, `src/federation/protocol.js`, `src/routes/federation.js` | `/federation/v1/{hello,events,inbox,heads,range,dm,dm-key}` | Nonce-signed `hello`; Ed25519 request signing (`RequestVerifier` nonce+clock skew+`aud`); SSRF-guarded `HttpTransport` (`guardedLookup` + `net.BlockList`); `InterestFilter` (`20s` TTL); pull + inbox push + anti-entropy | `p2p-delta-sync-healing.test.js`, `sync-interest.test.js` | **2 verified bugs**: `InterestFilter.invalidate()` never called on handshake/trust change (`BUG-1`); `requireContentSync()` ignores per-peer `sync_content=false` (`BUG-2`); public-IPv4 HTTP allowed unencrypted (`transport.js`). |
| **libp2p Core & `WsGateway`** | `src/net/p2p/libp2p-adapter.js`, `src/net/p2p/ws-gateway.js`, `src/net/p2p/policy.js`, `src/net/p2p/network-state.js` | `/ws` / HTTP `upgrade` on Hub port; `/cannoi/{ledger,sync,msg,index,search}/1.0.0`; `cannoi/net/v1` GossipSub | `libp2p@3.5.1` over WebSockets + Noise + Yamux; `WsGateway` shares app HTTP port; `maxConnections: 50`; `AutoNAT`/DHT/DCUtR/Relay v2/mDNS | `p2p-connection.test.js`, `p2p-gossip-sync.test.js`, `p2p-nat-relay.test.js` | `WsGateway` works cleanly behind single-port hosts. `detectPublicIp()` writes into CWD `data/` (`BUG-4`); `_applyLedgerSyncPayload` lacks Hub-to-PeerId proof & allows TOFU `dm_pub` overwrite; WAN CGNAT untested. |
| **Discovery, Bootstrap & Seeds** | `src/net/p2p/bootstrap/*`, `src/presence/*`, `src/net/public-ip.js`, `src/net/public-url.js`, `src/net/access-info.js` | `/p2p/bootstrap`, `/p2p/register`, `/presence/v1/*`, Cloudflare Worker default | `BootstrapManager` (`peerDb`, `PeerRegistry`, `DirectoryClient`, mDNS, DHT, `PeerCrawler`); optional symmetric `AES-256-GCM` envelope via `CLOUDFLARE_SYNC_KEY` | `p2p-bootstrap.test.js`, `p2p-discovery.test.js`, `p2p-seed-server.test.js` | Cold boot without `CLOUDFLARE_SYNC_KEY` fails discovery with `missing_key`; symmetric pre-shared key model; `PeerRegistry.put` allows `signature: null`; `seed-routes.js` rejects private multiaddrs even when `ALLOW_PRIVATE_PEERS=true`. |
| **Distributed Index & Federated Search** | `src/net/p2p/distributed-index.js`, `distributed-index/*`, `post-indexer.js`, `index-replication.js`, `federated-search.js`, `index-governor.js` | `/api/explore`, `/api/search/network`, `/cannoi/index/1.0.0`, `/cannoi/search/1.0.0` | Rendezvous hashing across 64 shards (`R=3` replicas), HMAC blind term tokens, gossip announcements, shard query fan-out (`budget=24`) + rate-limit circuit breaker | `p2p-distributed-index.test.js`, `p2p-index-replication.test.js`, `p2p-federated-search.test.js` | Works under global peer visibility; **collapses to `0.6%–6.9%` primary agreement under 1%–10% partial peer views** (`scale-sim.json`). |
| **Sync Engine & Self-Healing** | `src/net/p2p/sync-engine.js`, `src/net/p2p/local-messaging.js`, `src/net/p2p/self-healing.js`, `src/net/p2p/self-heal.js`, `src/net/p2p/trust-engine.js` | Internal loops (`healingSupervisor`, `Outbox`, `SelfHeal`), `/api/admin/integrity` | `SyncEngine` resolves `(topic, origin, seq)` via lexicographic `event_id`; `Outbox` exponential backoff store-and-forward; `HealingSupervisor` quarantines corrupt events | `p2p-store-forward.test.js`, `p2p-delta-sync-healing.test.js` | `SyncEngine` has **no signature verification** on ingest; two separate sync stacks (`Ledger` vs `SyncEngine`) increase complexity; 3,000-post `SOLOHOST_PROBE` saw `2,440ms` event-loop lag. |
| **DM, Media, File Share & WebRTC** | `src/dm.js`, `src/media.js`, `src/routes/media.js`, `src/net/p2p/file-share.js`, `src/routes/social.js` | `/api/dm/*`, `/api/media/*`, `/api/p2p/files*`, `/api/rtc/signal*` | Static X25519 + HKDF-SHA256 + AES-256-GCM + Ed25519 (`dm-v1`); HMAC-tokenized media; scrypt-locked shared files; SQLite/SSE WebRTC signaling | `security-sync-crypto.test.js`, `social-x-threads.test.js` | **No DM forward secrecy**; recipient stores plaintext DM in DB; DM attachment grants use unindexed `meta` keys; `P2PFileShareService` is **local-Hub only**, unencrypted on disk, sync-hashes per download, increments `downloads` pre-stream; WebRTC is **local-Hub only**. |
| **AI Assistant, i18n & Telemetry** | `src/assistant.js`, `src/assistant-knowledge.js`, `lib/ai-module/*`, `lib/feedback-module/*`, `public/i18n.js`, `public/views.js` | `/api/ai/chat`, `/api/feedback/*`, UI static assets | Offline rule-based EN/VI assistant (no LLM required; cloud module is a stub); anonymized outbox feedback; 7-language `I18N` object in browser | `assistant.test.js` (skipped cloud AI test) | Assistant tells users *"Private messages are not available yet"* (`src/assistant.js:62`) & `lib/app-adapter.js` reports `'2.3.5'`; `zh/ja/ko/es/fr` miss **70.7%–71.2%** of UI strings. |
| **Backup, Restore & Operations** | `src/backup.js`, `src/backup-zip.js`, `src/restore.js`, `src/config.js`, `Dockerfile`, `docker-compose.yml` | `/api/admin/backup*`, `scripts/backup.js`, `scripts/restore.js` | ZIP export of DB + media + encrypted keystore bundle; schema-aware restore; SoloHost `240MB` heap ceiling (`NODE_OPTIONS`) | `phase8-load-solohost.test.js`, `release:check` | Backup/restore functional. `config.js` shallow `Object.assign` breaks nested `p2p` defaults when overriding (`BUG-3`); `release:check` fails (`BUG-5`). |
