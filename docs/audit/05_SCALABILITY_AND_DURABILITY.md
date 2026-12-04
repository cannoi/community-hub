# 05 — Scalability, Performance & Data Durability Audit

**All metrics below were measured directly on this machine against unmodified `97b476f` (`Node v22.23.5`).**  
**Evidence**: `docs/audit/evidence/scale-sim.json`, `docs/audit/evidence/index-replication-bench.json`, `tests/phase8-load-solohost.test.js`.

---

## 1. Empirical Performance & Resource Benchmarks

### A. SoloHost Constrained-Memory Probe (`240MB` Heap Cap, `3,000` Posts, `240` Concurrent HTTP Requests)
- Executed via `SOLOHOST_PROBE` (`node:sqlite` + Ed25519 Ledger + `Materializer` + `HealingSupervisor`):
  - **Idle RSS**: `127 MB` -> **Peak RSS**: `184 MB` (fits inside Pi SoloHost `240 MB` budget with `56 MB` headroom).
  - **Write Throughput**: `3,000` signed ledger posts written in `2,238 ms` (`~1,340 posts/s`).
  - **Index Build Time**: `17,461 ms` (`~172 docs/s` — **CPU/SQLite synchronous bottleneck**).
  - **Self-Healing Cycle Latency**: `p50 = 606 ms`, `max = 625 ms`.
  - **HTTP Load (`240` concurrent requests)**: `218 req/s`, `p95 = 196 ms`.
  - **CRITICAL LATENCY SPIKE**: **Max event-loop lag reached `2,440 ms`** (`2.44 seconds` UI/P2P stall) during synchronous SQLite indexing + crypto work on the main Node.js thread.

### B. Multi-Hub Load & Search Backpressure (`5` Hubs x `4,000` Docs, `150` Concurrent Sessions)
- `p50 = 1,649 ms`, `p95 = 3,608 ms`, `max = 4,228 ms`.
- **Rate-Limit Circuit Breaker**: `142` sessions returned `partial`, `8` completed full shard fan-out (governor protects CPU/RAM under surge, at the cost of incomplete search under load).
- Memory delta: `+62 MB` RSS.

### C. Distributed Index Replication Benchmark (`scripts/index-replication-bench.js 1000`)
- `1,000` documents replicated across shard peers in `8,789 ms` (**`114 docs/s`**), `replicas_identical: true`, `187 MB` RSS.
- **Storage Footprint**: `10.4 MB` primary SQLite DB / `9.4 MB` replica SQLite DB (**`9,837 bytes/doc`**, nearly `10 KB` per short post in replica index overhead!).
- **Snapshot Join**: Catching up a newly joining replica with `1,000` docs took `2,580 ms` (`catchup_ms: 41 ms`, `identical: true`).

---

## 2. Large-Scale Network Simulation (`scripts/scale-sim.js`: `100` to `1,000,000` Synthetic Hubs)

> **Methodology Warning**: `scale-sim.js` is a **single-machine algorithmic simulation** modeling Rendezvous Hashing, peer coverage budgets, and synthetic `5%` / `30%` network failure rates — **not** a distributed multi-host benchmark.

| Simulated Hubs | Eligible Index Hosts | Plan Compute Time | Peers Needed to Cover 64 Shards | Fits `24`-Peer Query Budget? | Primary Shard Agreement (100% / 50% / 10% / 1% View) |
|---:|---:|---:|---:|:---:|---|
| `100` | `28` | `15 ms` | `5` | Yes | `100%` / `33.7%` / `6.9%` / `0.6%` |
| `1,000` | `283` | `66 ms` | `23` | Barely (`23 <= 24`) | *(same structural decay with view %)* |
| `10,000` | `2,805` | `425 ms` | **`49`** | **NO (`49 > 24`)** | — |
| `100,000` | `27,880` | `3,797 ms` | **`61`** | **NO (`61 > 24`)** | — |
| `1,000,000` | `279,751` | **`40,562 ms`** *(extrapolated x8)* | Up to `192` (`64 x 3`) | **NO** | Top-3 agreement drops to **`0%` at `1%` view** |

### Key Scalability Bottlenecks Diagnosed
1. **Rendezvous Global-View Assumption Fails Above `~1,000` Hubs**:
   - Because `maxConnections` defaults to `50` (`src/net/p2p/libp2p-adapter.js:363`) while `PeerRegistry` caps at `20,000`, at `100,000+` Hubs each node sees `< 1%` of the network. Under a `1%` view, primary shard agreement collapses to **`0.6%`** (`0%` for all 3 replicas), rendering global Rendezvous shard routing ineffective.
   - At `>= 10,000` Hubs, covering all 64 shards requires `49–61` peers, exceeding the `24`-peer federated search query fan-out budget (`cover_fits_in_24_peer_budget: false`).
   - Computing the shard plan itself hits `3.8s` at `100k` Hubs and `~40.6s` on the main event loop at `1M` Hubs.
2. **Unindexed Local SQL Search (`src/social.js:663`)**:
   - Local search executes `LIKE '%query%'` full-table scans (`COLLATE NOCASE`) without SQLite `FTS5` virtual tables. Acceptable at `1k–3k` local posts, but degrades linearly (`O(N)`) into multi-second stalls on busy archival Hubs.
3. **Synchronous Main-Thread Blocking**:
   - Bulk indexing (`17.4s` for `3,000` docs, `2,440ms` event-loop lag), replica storage bloat (`~9.8 KB/doc`), and synchronous `fileSha256` per download (`src/net/p2p/file-share.js:38-52`) starve concurrent HTTP/WebSocket traffic on single-core Pi hardware.

---

## 3. Data Durability, Backup & Fault Recovery

### Verified Durable Mechanics
- **SQLite WAL + Transaction Integrity**: Survives unclean/SIGTERM restarts (`phase1-app-test.json`: edited post, tombstone deletion, and DM all survived cold restart).
- **Tamper-Evident Ledger + Healing Quarantine**: `Audit.auditChain()` detects tampered or missing predecessors without discarding evidence (`quarantined_events` table retains corrupted rows cleanly instead of destructive deletion).
- **Tombstone Propagation**: Deletions append signed `post.delete` events into the ledger rather than merely running `DELETE FROM posts`, preventing stale peer sync from resurrecting deleted posts (verified locally; note HTTP peer-pair tests currently hit `BUG-1` `InterestFilter` race).
- **Encrypted Backup & CLI Restore**: `/api/admin/backup` and `scripts/{backup,restore}.js` bundle DB snapshots, media files, and encrypted keystore metadata into downloadable ZIP archives.

### Durability Gaps
- **Inconsistent Sync Paths**: `SyncEngine` (`src/net/p2p/sync-engine.js`) prunes events above `20,000` rows or `30 days` (`lines 32-33`) with no cryptographic signature checks, whereas `Ledger` (`events`) keeps full append-only actor chains. Using both risks divergent durability expectations.
- **Single-Host Media Persistence**: Uploaded media blobs and `P2PFileShareService` files are not content-addressed/replicated across Hubs — if an author's Hub goes offline permanently, followers can keep cached text posts (within bounded `remote_cache`) but lose access to un-downloaded media/file shares.
- **In-Memory Outbox/Transient Queues**: Rate limits and ephemeral WebRTC signaling states reset cleanly on restart (safe for signaling, minor weakness for brute-force protection).
