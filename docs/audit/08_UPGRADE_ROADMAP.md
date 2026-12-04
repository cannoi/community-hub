# 08 — Phased Upgrade Roadmap (`2.4.5` -> `3.0`)

**Epistemic Legend**:  
- `[VERIFIED]` = Directly observed in source code & runtime execution/tests.  
- `[PARTIAL]` = Works in constrained scope (e.g. local/loopback) but breaks or incomplete under real usage.  
- `[UNVERIFIED]` = Untested in real infrastructure (`NO_PW` browser, real multi-ISP WAN/CGNAT).  
- `[MISSING]` = Required capability does not exist yet in baseline.  
- `[RISK]` = Architectural or security hazard observed in design/simulation.  
- `[OPTIONAL]` = Nice-to-have / non-blocking enhancement.

---

## Phase P0 — Integrity, Security Blockers & Green CI (Target: `2.4.6`)

| ID | Status | Gap & Exact Root Cause | Target Modules | Dependencies | Acceptance Criteria & Verification | Rollback |
|---|---|---|---|---|---|---|
| **P0-1** | `[VERIFIED]` | Fix 13 `BUG-1` delta/healing/interest failures: invalidate `InterestFilter` on handshake/sync-toggle/state changes & await handshake before `pushInbox()` | `src/federation/peers.js`, `src/federation/interest.js` | None | `p2p-delta-sync-healing.test.js` & `sync-interest.test.js` pass 100%; cold-paired trusted Hubs sync posts & deletes reliably | Revert commit in `peers.js` |
| **P0-2** | `[VERIFIED]` | Fix `BUG-2` per-peer opt-out bypass in `requireContentSync()` | `src/routes/federation.js` | None | `presence/presence.test.js` #318 passes (`403/401` rejected when `peer.sync_content === false`) | Single-function revert |
| **P0-3** | `[VERIFIED]` | Fix `BUG-3` shallow config merge wiping `p2p.enabled` & `BUG-4` `detectPublicIp()` writing to CWD `data/` | `src/config.js`, `src/net/p2p/libp2p-adapter.js` | None | `npm run test:adapter` 4/4 pass; `phase8-load-solohost.test.js` release-hygiene passes with clean repo root | Revert 2 merge/path edits |
| **P0-4** | `[VERIFIED]` | Fix `BUG-5` (`Dockerfile` + `RELEASE_NOTES.md`), stale `lib/app-adapter.js` (`2.3.5`), & false AI `"DM not available"` copy (`src/assistant.js`) | `Dockerfile`, `RELEASE_NOTES.md`, `lib/app-adapter.js`, `src/assistant.js`, `src/assistant-knowledge.js` | None | `npm run release:check` exits `0` (`0 blockers`); `npm test` reaches **0 failures** | Git revert doc/version patches |
| **P0-5** | `[RISK]` | Stop libp2p identity spoofing & TOFU `dm_pub` poisoning in `_applyLedgerSyncPayload` + unsigned `/federation/v1/dm-key` | `src/net/p2p/libp2p-adapter.js`, `src/dm.js`, `src/routes/federation.js` | None | Require Ed25519 challenge binding `account_id <-> PeerId`; require Ed25519 signature over `dm_pub` before trusting remote DM keys; add negative spoofing tests | Feature-flag fallback during transition window only (`peer-bind-v2`) |
| **P0-6** | `[VERIFIED]` | Fix `P2PFileShareService` pre-stream download counter & blocking `fileSha256` on event loop | `src/net/p2p/file-share.js`, `src/routes/media.js` | None | Hash computed asynchronously/cached at creation; `downloads` incremented cleanly on stream completion (`close/finish`) | Revert `file-share.js` |

---

## Phase P1 — Zero-Gate Trustless Discovery & Mandatory Wire Security (Target: `2.5.0`)

| ID | Status | Gap & Root Cause | Target Modules | Dependencies | Acceptance Criteria & Verification | Rollback |
|---|---|---|---|---|---|---|
| **P1-1** | `[RISK]` | Eliminate mandatory `CLOUDFLARE_SYNC_KEY` gate on public network; mandate Ed25519-signed `PeerRecord`s; support multi-seed default list + PEX; update `seed-routes.js` test-lab opt-in flag (`ALLOW_PRIVATE_PEERS`) | `src/net/p2p/bootstrap/*`, `src/net/seed-defaults.js`, `src/net/p2p/policy.js` | P0 | Fresh Hub cold-boots to public swarm **with zero `CLOUDFLARE_SYNC_KEY`**; forged/unsigned peer records rejected (`signature === null` dropped); 3-process Seed+Hub1+Hub2 auto-discovers & syncs | Retain legacy `cloudflareStrict` env toggle for private closed groups |
| **P1-2** | `[RISK]` | Disallow cleartext `http://` federation on public WAN endpoints; upgrade `public-ip.js` to HTTPS quorum (≥2 agreeing probes) + UPnP/NAT-PMP attempt | `src/federation/transport.js`, `src/net/public-ip.js`, `src/net/p2p/self-heal.js` | P1-1 | Public HTTP federation URLs rejected unless TLS or libp2p Noise (`ALLOW_INSECURE_HTTP_FEDERATION` opt-out for lab); IP quorum unit + mock tests pass | Env override flag during migration |
| **P1-3** | `[PARTIAL]` | Unify/verify signatures in `SyncEngine` or deprecate unverified write path in favor of signed `Ledger` | `src/net/p2p/sync-engine.js`, `src/ledger.js` | P0-5 | Zero unauthenticated/unsigned replication path accepts remote state; existing sync tests remain green | Keep read compatibility |
| **P1-4** | `[MISSING]` | Persistent SQLite rate-limiter/brute-force state + optional TOTP 2FA for owner/sensitive admin actions | `src/auth.js`, `src/routes/core.js`, `src/db.js` (migration 14) | P0 | Lockouts survive `SIGTERM` restart; TOTP enrollment/login tested | Disable TOTP check via CLI recovery command |

---

## Phase P2 — Global Scalability, FTS5 Search & Worker Performance (Target: `2.7.0`)

| ID | Status | Gap & Root Cause | Target Modules | Dependencies | Acceptance Criteria & Verification | Rollback |
|---|---|---|---|---|---|---|
| **P2-1** | `[PARTIAL]` | Replace SQL `LIKE '%q%'` with maintained `posts_fts` (`FTS5`) virtual table | `src/db.js` (migration), `src/materializer.js`, `src/social.js` | P1 | Local search p95 `< 25ms` on 50,000 posts; privacy scope filter unit tests verify zero leakage | Fall back query flag to `LIKE` |
| **P2-2** | `[RISK]` | Replace global-view Rendezvous search routing with Kademlia DHT prefix-bucket provider routing + compact neighborhood summaries (fixes `0.6%` view split-brain) | `src/net/p2p/distributed-index.js`, `src/net/p2p/federated-search.js`, `scripts/scale-sim.js` | P1-1 | Modified `scale-sim` shows `>85%` recall even at `1%` partial peer visibility; replica storage reduced `< 3 KB/doc` | Dual-mode search protocol version negotiation |
| **P2-3** | `[VERIFIED]` | Offload bulk indexing, `reindex`, ZIP backups & hashing to Node `worker_threads` | `src/net/p2p/post-indexer.js`, `src/backup-zip.js`, `src/net/p2p/file-share.js` | P2-1 | `SOLOHOST_PROBE` (3,000 posts + 240 concurrent HTTP) reduces max event-loop lag from **`2,440 ms` -> `< 150 ms`** while keeping peak RSS `<= 200 MB` | Run inline via config flag |

---

## Phase P3 — Forward-Secure DM (`dm-v2`), Cross-Hub Sharing, UX & 7-Lang Parity (Target: `2.9.0`)

| ID | Status | Gap & Root Cause | Target Modules | Dependencies | Acceptance Criteria & Verification | Rollback |
|---|---|---|---|---|---|---|
| **P3-1** | `[RISK]` | Implement X3DH + Double Ratchet (`dm-v2`), ciphertext-at-rest storage in `direct_messages`, indexed `dm_media_grants` table | `src/dm.js`, `src/keystore.js`, `src/db.js` | P0-5, P1-3 | Key rotation/compromise test proves old ciphertexts stay undecryptable; DB inspection shows no plaintext DM content at rest; `dm-v1` legacy read intact | Negotiated protocol version `dm-v2` / fallback to `dm-v1` read |
| **P3-2** | `[MISSING]` | Real cross-Hub encrypted file streaming (`/cannoi/file/1.0.0`) or honest UI relabeling ("Hub Shared Files") + WebRTC cross-Hub/federated signaling (if in scope) | `src/net/p2p/file-share.js`, `src/routes/social.js`, `public/views.js` | P1-1 | Two separate Hubs transfer encrypted file chunks over libp2p verified by SHA-256 | Keep local-Hub HTTP file sharing cleanly labeled |
| **P3-3** | `[PARTIAL]` | Complete `zh`, `ja`, `ko`, `es`, `fr` translations (`446–449` missing keys -> `0` missing), localize offline AI for all 7 langs, simplify Network UI (Consumer vs Operator mode) | `public/i18n.js`, `public/views.js`, `src/assistant.js` | None (parallelizable after P0) | Automated parity check asserts `0` missing keys across all 7 langs; Playwright UI suite tests all views at 390px mobile & desktop | Static bundle revert |

---

## Phase P4 — Real Infrastructure Proof (`NO_PW` CI + Multi-Host WAN/CGNAT) (Target: `3.0.0`)

| ID | Status | Gap & Root Cause | Target Modules | Dependencies | Acceptance Criteria & Verification | Rollback |
|---|---|---|---|---|---|---|
| **P4-1** | `[UNVERIFIED]` | Install headless Chromium/Playwright in CI and run full `npm run test:e2e` across desktop + 390px mobile viewports (`screenshots/` populated) | CI workflow, `tests/ui.e2e.js` | P3-3 | All UI flows pass in real Chromium with console-error=0 assertion | CI gate only |
| **P4-2** | `[UNVERIFIED]` | Execute 4-host real WAN/CGNAT matrix (Public VPS + Full-Cone Home NAT + Symmetric ISP CGNAT + Private Mode Hub) | Infra test harness | P1-P3 | Proven real peer discovery, Circuit Relay v2 / DCUtR connectivity, offline catch-up, tombstone sync, `dm-v2`, & Private Mode isolation across real NAT routers | Release candidate hold until pass |
