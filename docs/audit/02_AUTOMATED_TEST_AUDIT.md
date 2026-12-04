# 02 — Automated Test Suite & Pre-Release Gate Audit

All suites below were executed verbatim against the unmodified upstream `97b476f` baseline (`Node v22.23.5`, isolated `/tmp` execution). **Zero tests or sources were patched to force passes.**

---

## 1. Execution Summary

| Command | Suites | Total Tests | Passed | Failed | Skipped | Exit | Evidence |
|---|---:|---:|---:|---:|---:|---:|---|
| `npm run test:security` | 5 files (3 suites) | 36 | **36** | 0 | 0 | `0` | `evidence/test-security.log` |
| `npm test` | 16 suites | 401 | 382 | **17** | 2 | `1` | `evidence/npm-test-summary.txt` |
| `npm run test:p2p` | 24 files | 260 | 244 | **15** | 1 | `1` | `evidence/test-p2p-summary.txt` |
| `npm run test:adapter` | 1 suite (`net-adapter.test.js`) | 4 | 3 | **1** | 0 | `1` | `evidence/test-adapter.log` |
| `npm run release:check` | 9 checks | 9 | 7 | **2 BLOCKER** | 0 | `1` | `evidence/release-check.log` |
| `npm run test:e2e` | `tests/ui.e2e.js` | — | — | — | **NOT RUN** | — | Blocked (`NO_PW`: Playwright/Chromium absent) |

---

## 2. Exact Root-Cause Analysis of All 17 Automated Failures & 2 Pre-Release Blockers

Every failure across `npm test`, `npm run test:p2p`, `npm run test:adapter`, and `npm run release:check` resolves to **5 distinct, verified defects**:

### BUG-1 (13 failures): `InterestFilter` Cache Stale + Unawaited `pushInbox` Race
- **Failing tests**:
  - `tests/p2p-delta-sync-healing.test.js` (12 failures: TAP `#73, #78, #79, #80, #81, #83, #84, #85, #86, #87, #98, #99`)
  - `tests/sync-interest.test.js` (1 failure: TAP `#347`)
- **Verified Root Cause**:
  1. `PeerManager` maintains an `InterestFilter` (`src/federation/interest.js`, `TTL_MS = 20000`) caching `actors()` allowed into the local `events` ledger vs `remote_cache`.
  2. `PeerManager.handshake()`, `setPeerSync()`, `add()`, and `setState()` in `src/federation/peers.js` **never call `this.interest.invalidate()`** (`grep -rn invalidate src/` shows zero calls in `src/federation/peers.js`).
  3. Furthermore, `PeerManager.syncPeer()` (`src/federation/peers.js:393`) launches `this.pushInbox(peer)` fire-and-forget without `await`. In `pair()` tests, `B` finishes pushing to `A`'s `/federation/v1/inbox` before `A` completes its `handshake()` storing `B.account_id` on `A.peers`. When `/federation/v1/inbox` runs `InterestFilter.actors()`, it caches `_set` *without* `B`'s `account_id` for 20 seconds. Subsequent synced events from `B` are routed to `remote_cache` instead of `events` — starving delta sync, tombstones, healing, and anti-entropy tests.

### BUG-2 (1 failure): `requireContentSync()` Ignores Per-Peer Opt-Out
- **Failing test**: `tests/presence/presence.test.js:219` (TAP `#318` — *"linking trusted peers does NOT start bulk sync by default; it is an explicit opt-in"*).
- **Verified Root Cause**: `requireContentSync()` in `src/routes/federation.js` (~line 51) checks only global `peers.contentMode() !== 'trusted'`, ignoring per-peer `sync_content: false` / opt-out flags. As a result, a remote peer with `sync_content=false` can still push posts into `/federation/v1/inbox` (`actual: 2` vs `expected: 1`).

### BUG-3 (1 failure): Shallow `config.js` Override Wipes Nested `p2p.enabled: true`
- **Failing test**: `tests/net-adapter.test.js:55` (TAP `#28` & `npm run test:adapter`).
- **Verified Root Cause**: `tests/helpers.js:107` passes `p2p: { mdns: false, ... }` (without specifying `enabled`), and `src/config.js:186` merges overrides with shallow `Object.assign(cfg, overrides)`. This overwrites the entire default `cfg.p2p` object (`{ enabled: true, ... }`), making `cfg.p2p.enabled` `undefined`, so `createNetworkAdapter()` instantiates `HttpsAdapter` (`'https'`) instead of `P2PAdapter` (`'p2p'`).

### BUG-4 (1 failure): Unscoped `detectPublicIp()` Pollutes Repo Root (`data/`)
- **Failing test**: `tests/phase8-load-solohost.test.js:23` (TAP `#295` — `"no .env / data directory in the release tree"`).
- **Verified Root Cause**: `src/net/p2p/libp2p-adapter.js:154` and `:1320` invoke `detectPublicIp()` without passing `{ dataDir: this.cfg.dataDir }`. Earlier P2P tests trigger `detectPublicIp()`, which falls back to writing `process.cwd() + '/data/public-ip.cache.json'` inside the repository tree (`/tmp/hub-audit-baseline/data` was observed immediately after `npm test`).

### BUG-5 (1 test failure + 2 release blockers): `Dockerfile` & `RELEASE_NOTES.md` Mismatches
- **Failing checks**: `tests/p2p-dependency-manifest.test.js:13` (TAP `#103`) and `scripts/release-check.js` (2 BLOCKERs).
- **Verified Root Causes**:
  1. Upstream `Dockerfile` starts with `# syntax=docker/dockerfile:1` on line 1, causing `release:check` header parser to fail version agreement against `package.json` (`2.4.5`).
  2. Upstream `Dockerfile` verifies dependencies dynamically (`Promise.all(n.map(m => import(m)))`), failing `p2p-dependency-manifest.test.js`'s literal regex `/import\('@libp2p\/gossipsub'\)/`.
  3. Upstream `RELEASE_NOTES.md` still contains template header `# community-hub 0.1.0` with no `2.4.5` entry.

### Both Legitimate Test Skips
1. `tests/assistant.test.js` #2 — Cloud AI test skipped because `lib/ai-module/ai-service.js` is an unconfigured stub in baseline.
2. `tests/assistant.test.js` #71 — Absent-libp2p graceful fallback test skipped because `libp2p` *is* installed in `node_modules`.

---

## 3. Classification of Test Realism (Real vs Local-Simulation vs Synthetic)

| Category | Test Suites | What They Actually Verify | Limitation |
|---|---|---|---|
| **Security & Crypto (Strong Real Tests)** | `hardening.test.js`, `phase8-security.test.js`, `security-sync-crypto.test.js`, `p2p-encryption-guarantee.test.js`, `reliability.test.js` | Real Ed25519 signing/verification, `scrypt`, AES-256-GCM DM & keystore encryption, CSRF, SSRF IP blocklists, DNS rebinding `guardedLookup`, nonce replay checks, SQLite durability | DNS rebinding / external endpoints mocked at lookup/transport boundary rather than public DNS |
| **Multi-Hub Loopback P2P & Federation** | `p2p-connection.test.js`, `p2p-gossip-sync.test.js`, `p2p-store-forward.test.js`, `p2p-delta-sync-healing.test.js`, `p2p-distributed-index.test.js`, `p2p-federated-search.test.js`, `p2p-index-replication.test.js`, `presence/presence.test.js` | Real multi-instance `libp2p@3.5.1` WebSocket/Noise/Yamux handshakes, `WsGateway` upgrades, GossipSub topics, ledger hash chaining, delta pull/push, shard routing across localhost ports | All run on `127.0.0.1` loopback with `allowPrivatePeers: true` & stubbed external probes — **does not prove real WAN NAT/CGNAT traversal, DCUtR hole punching, or cross-ISP latency** |
| **Mocked External Boundaries** | `p2p-bootstrap.test.js`, `p2p-nat-relay.test.js`, `p2p-seed-server.test.js`, `p2p-discovery.test.js` | Discovery pipelines, circuit relay config wiring, probe-back validation (`probeMod.probePeerRecord` seam), `PeerRegistry` persistence | External Cloudflare Worker HTTP, STUN/WAN public IP checks, and LAN multicast routers are mocked or loopback-only |
| **Synthetic Stress / Benchmark** | `phase8-load-solohost.test.js`, `scripts/scale-sim.js`, `scripts/index-replication-bench.js` | SoloHost `240MB` RSS + `240` concurrent HTTP probe, 1,000-doc SQLite shard replication, `100`–`1M` simulated rendezvous planning | `scale-sim.js` (`100k`–`1M`) is pure in-memory math simulation with synthetic failure distributions (`5%`/`30%`), **not** a distributed cluster benchmark |
| **UI E2E** | `tests/ui.e2e.js` | Intended Playwright UI flow coverage | **Unverified** (`NO_PW` — no browser binary available) |
