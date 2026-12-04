# Test report — 2.4.5 (Phases P0–P3 + Cross-Hub P2P Sync Verified)

Totals (automated on Node `v22.23.5`, real `libp2p@3.5.1` installed and exercised):
- **Full suite (`npm test`)**: **423 tests: 421 pass / 0 fail / 2 skipped** (16 suites, 231.6s).
- **P2P suite (`npm run test:p2p`)**: **261 tests: 260 pass / 0 fail / 1 skipped** (143.0s).
- **Security suite (`npm run test:security`)**: **36 tests: 36 pass / 0 fail / 0 skipped** (3 suites, 22.7s).
- **Release gate (`npm run release:check`)**: **9/9 checks PASS, 0 blockers** (174 JS files parsed, 16 contiguous migrations, 103 pinned `package-lock.json` entries).

The 2 skipped subtests are explicit build-branch guards:
1. `tests/assistant.test.js` (`lib/ai-module` is a stub in this build; external OpenAI adapter ships separately).
2. `tests/net-adapter.test.js` (`libp2p is installed here; this test covers the absent-package path`).

## Test classes (never mix them up)
| Class | What it is | Used for |
|---|---|---|
| Unit | one module, in process | tokenizer, ranking, crypto, backoff, peer-record Ed25519, TOTP |
| Integration | real Hubs (HTTP federation + real `libp2p@3.5.1`, SQLite WAL, signed ledger) on localhost | delta sync, GossipSub gap healing, cross-Hub post sync, `dm-v2` X3DH/Double Ratchet, `/cannoi/file/1.0.0`, FTS5, security matrix |
| Multi-process simulation | separate OS processes over 127.0.0.1 TCP (signed envelopes) | replication failover (SIGKILL), cross-region search, SoloHost probe |
| Algorithmic simulation | real algorithms (`scripts/scale-sim.js`) over synthetic populations | scale 100 … 1,000,000 Hubs, prefix-bucket routing |
| Browser E2E (`npm run test:e2e`) | headless Chromium via Playwright (`tests/ui.e2e.js`) | **NOT RUN** (Chromium/Playwright absent in container: `NO_PW`) |
| Multi-machine / Public WAN test | several physical hosts across real NAT/CGNAT routers | **NOT RUN** (single-container sandbox) |
A simulation or loopback test is never reported as a real WAN network result.

## Phase P0–P3 & Sync Verification Highlights
- **P0 (`tests/p0-security-fixes.test.js`, `tests/p2p-delta-sync-healing.test.js`, `tests/sync-interest.test.js`)**: Ledger interest-scope cache invalidation, `PeerManager.pushInbox()` cursor + handshake handling, per-peer `requireContentSync()` enforcement, cryptographic PeerId↔AccountId binding (`p2p-peer-bind-v1`) and signed `dm_pub` validation, async `P2PFileShareService` hashing/counters.
- **P1 (`tests/p1-upgrade.test.js`)**: Trustless multi-seed + PEX discovery without mandatory `CLOUDFLARE_SYNC_KEY`, HTTPS-only federation (`HttpTransport({ allowPrivate: false })`) & >=2-probe HTTPS public IP quorum, unified signed ledger sync, persistent SQLite rate-limiting + TOTP 2FA.
- **P2 (`tests/p2-upgrade.test.js`, `npm run sim:scale`)**: SQLite `posts_fts` (`FTS5`) search with Vietnamese diacritic folding and strict privacy filtering; Kademlia prefix-bucket routing (**100% recall@R3**, **100% primary recall**, **3.7 avg hops** at `1%` partial view); `worker_threads` offloading for indexing/ZIP backups.
- **P3 (`tests/p3-upgrade.test.js`, `tests/bugfixes-logs-dm-nav.test.js`)**: Forward-secure `dm-v2` (`X3DH` + `Double Ratchet`, ciphertext-at-rest `direct_messages`, `dm_media_grants`), cross-Hub libp2p streaming `/cannoi/file/1.0.0`, 7-language full i18n parity (`en`, `vi`, `zh`, `ja`, `ko`, `es`, `fr`), simplified Consumer/Operator Network UI.
- **Cross-Hub P2P Sync Fixes (`tests/p2p-sync-fixes.test.js`)**: Fixed `libp2p-adapter` protocol registration order before dialing, bidirectional `wantAfterLid` cursor catch-up, independent `gaps > 0` gap recovery, `_runHealthCheck()` periodic pull (preventing outbound `syncedAt` from blocking pulls), pinned peer pre-handshake `/inbox` auth via `pin`, GossipSub `summary.gap` recovery trigger, and public `remote_cache` post visibility/engagement under `syncScope='interest'`.

## Measured results (single machine; NOT WAN)
- **SoloHost probe (`192 MB` JS heap cap / `240 MB` effective limit, 3,000 posts, 240 concurrent HTTP)**: 0 HTTP errors, `208 rps`, HTTP `p95 = 208 ms`, peak RSS `121 MB`, FTS query `p95 = 22.3 ms`, healing cycle max `623 ms`, event-loop lag `p99 = 151 ms` (max `227 ms`), `0` integrity findings.
- **Search load (`5 Hubs x 4,000 docs`, 150 concurrent federated sessions)**: `p50 = 1,777 ms`, `p95 = 3,762 ms`, `0` failed requests, `0` breaker trips from self-load, RSS delta `+62 MB` (`142 partial` under honest backpressure, `8 complete`).

## Not tested (explicit — Phase P4 remaining)
- Headless Chromium/Playwright browser E2E (`npm run test:e2e`, `NO_PW` in this container).
- Multi-machine real WAN / ISP NAT / CGNAT hardware matrix (Public VPS + Full-Cone NAT + Symmetric CGNAT + Private Mode isolation, Circuit Relay v2 / DCUtR live traversal).
- Raspberry-Pi ARM64 hardware soak benchmark, external penetration test, and live online `npm audit`.
