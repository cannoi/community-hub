# 03 — P2P Networking & Decentralization Audit

**Evaluated Baseline**: `community-hub@2.4.5` (`97b476f`), `libp2p@3.5.1` + `WsGateway` + CANNOI Bootstrap/Presence + HTTP Federation.

---

## 1. Capability Reality Matrix

| Capability | Configured / Wired | Implemented in Code | Simulated / Loopback | Proven in Real Isolated Runtime | WAN / Multi-ISP Proven? |
|---|---|---|---|---|---|
| **libp2p WebSockets + Noise + Yamux** | Yes (`P2P_ENABLED=true`) | Yes (`libp2p-adapter.js`) | Verified in `p2p-connection.test.js` | **Yes** (PeerIds started on `:3180/:3181/:3182`) | **Unverified** (loopback only) |
| **`WsGateway` Single-Port Multiplexing** | Yes | Yes (`ws-gateway.js`) | Verified in `p2p-connection.test.js` | **Yes** (`/health`: `p2p_ws_gateway: true`) | Unverified behind real TLS reverse proxies |
| **Kademlia DHT (`/cannoi/kad/1.0.0`)** | Yes | Yes (`kadDHT` in `libp2p-adapter.js:419`) | Wired in unit tests | Starts cleanly (`discovery=dht`) | **Unverified** (needs real public WAN swarm) |
| **mDNS LAN Auto-Discovery** | Yes (`mdnsIntervalMs=20000`) | Yes (`libp2p-adapter.js:498`) | Loopback/unit tested | Disabled cleanly when `mdns: false` | N/A (LAN multicast only; needs multi-host LAN test) |
| **Circuit Relay v2 Transport / Server & DCUtR** | `relay=on`, `relayServer=off` default | Yes (`libp2p-adapter.js:403,447,457`) | Tested with mock relays | Configured in node services | **Unverified** (real CGNAT hole punching not run) |
| **AutoNAT (`@libp2p/autonat`)** | Dependency present | Package pinned in `package.json`; custom reachability checks in `self-heal.js` & `public-ip.js` | Heuristic / mocked | Basic self-heal telemetry | **Unverified** |
| **Cloudflare Bootstrap Directory Client** | Default hardcoded Worker URL | Yes (`directory-client.js`) | Mocked HTTP in tests | Fails cold boot without `CLOUDFLARE_SYNC_KEY` (`"last_error": "missing_key"`) | External Worker URL reachable only with shared key |
| **Standalone Seed (`/p2p/bootstrap`, `/p2p/register`)** | `scripts/presence-seed.js` | Yes (`seed-routes.js`) | Tested in `p2p-seed-server.test.js` | Seed `:3183` returned encrypted `/p2p/bootstrap` (`200`); rejected loopback/private registration (`allowPrivate: false`) | **Unverified** on public VPS |
| **Encrypted Ledger Sync & Delta Anti-Entropy** | Yes | Yes (`ledger.js`, `peers.js`, `delta.js`) | Broken in `npm test` (`BUG-1`: 13 failures) | Works when peers manually paired + interest cache expired/bypassed; fails race in cold pair (`BUG-1`) | **Unverified** |
| **Cross-Hub Private Mode Isolation** | `network_mode: community|private` | Yes (`_applyLedgerSyncPayload:1033`) | Unit verified (`network-ui-fixes.test.js`) | Mode toggle succeeded (`200`); live rejection unexercised end-to-end on localhost Seed due to `seed-routes.js` private-addr guard | **Unverified** on WAN |
| **GossipSub + Distributed Index / Federated Search** | Yes (`cannoi/net/v1`) | Yes (`distributed-index.js`, `federated-search.js`) | Works in localhost 3–5 node tests | Offline returns honest empty results (`state: "offline"`) | **Breaks at scale** (`0.6%` view consistency at `1%` network view) |

---

## 2. Live 3-Process Multi-Hub P2P Audit (`Seed :3183` + `Hub1 :3181` + `Hub2 :3182`)

An isolated 3-process localhost test was executed (`evidence/phase2-multi-hub-p2p.json`, `evidence/phase2-hubs.log`) with a real Seed node (`:3183`) and two independent Hubs (`:3181`, `:3182`), shared `CLOUDFLARE_SYNC_KEY`, and `ALLOW_PRIVATE_PEERS=true` on the Hubs.

### What Happened — Concrete Root-Cause Evidence
1. **Seed Health & Encryption Worked**: `Seed :3183` answered `/p2p/bootstrap` with a valid AES-256-GCM envelope (`seed_health.ok: true`, `encrypted_response: true`). Both `Hub1` and `Hub2` booted cleanly, generated distinct Ed25519 PeerIds and Hub accounts, and signed endpoint announcements (`phase2-hubs.log:42-45`).
2. **Zero-Config Discovery Stalled on Loopback (`hub1_peers: 0`, `hub2_peers: 0`)**:
   - Inspection of `src/net/p2p/bootstrap/seed-routes.js:44-45` & `:150` reveals that `validatePublicRecord()` and `probePeerRecord()` hardcode **`checkDial(parsed, { allowPrivate: false })`**!
   - Even when Hubs run with `ALLOW_PRIVATE_PEERS=true` (and even in local Docker/LAN/CI multi-Hub labs), the standalone Seed refuses to validate or return any Hub advertising `127.0.0.1` or RFC1918 LAN multiaddrs. Because Hub1/Hub2 had no public IPv4 multiaddr, neither registered in the Seed's `p2p_peer_registry`, causing downstream live sync, offline catch-up, cross-Hub DM (`409` no peer route), and federated search (`queried: 0`) to remain `OFFLINE` / `WAITING_FOR_FIRST_PEER`.
3. **Why This Matters Architecturally**:
   - First, local/private integration tests (`test:p2p`) bypass the real Seed bootstrap path completely by directly wiring loopback addresses, hiding Seed/NAT bootstrap integration regressions.
   - Second, in real deployments without a manually configured `HUB_PUBLIC_URL` + open router port forwarding, a home SoloHost Hub behind NAT registers **zero** public multiaddrs, falls back to `WAITING_FOR_FIRST_PEER`, and **cannot join automatically unless another reachable peer relays or manual seeds are provided**.

---

## 3. Core Architectural Gaps in Decentralization

### Gap A: Cloudflare Worker & Pre-Shared `CLOUDFLARE_SYNC_KEY` Bottleneck
- `src/net/p2p/bootstrap/directory-client.js:15-16` defaults to a single hardcoded Cloudflare Worker URL (`https://cannoi-community-bootstrap.huunghitran-datxanh.workers.dev`).
- Cold boot without `CLOUDFLARE_SYNC_KEY` produces `"last_error": "missing_key"` (verified in live server `/api/network/status`), leaving ordinary first-time users stuck `OFFLINE` unless they know an out-of-band symmetric passphrase or manually enter peer URLs.
- Using a **symmetric shared key** (`SHA-256(CLOUDFLARE_SYNC_KEY)`) violates pure open-network decentralization: either everyone on the public network shares one extractable secret (providing zero real authorization, only obfuscation against casual crawlers), or users without the key are locked out of bootstrap discovery entirely.

### Gap B: Dual Ununified Sync Protocols (`Ledger` vs `SyncEngine`)
- **HTTP Federation & `cannoi-ledger-sync-v1`**: Syncs signed, hash-chained `events` rows (`src/ledger.js`), enforces `InterestFilter`, and has gap fill / anti-entropy (`src/federation/delta.js`). Broken under cold-pair races by `BUG-1` (`InterestFilter.invalidate()` missing in `src/federation/peers.js`) and per-peer opt-out bypass `BUG-2` (`src/routes/federation.js:51`).
- **Generic `SyncEngine` (`src/net/p2p/sync-engine.js`)**: Replicates `p2p_sync_events` by `(topic, origin_peer, seq)` with a `greater event_id wins` tie-breaker (`line 107`) — **does not verify cryptographic signatures** on `remote.signature`, creating a parallel unauthenticated state machine if exposed to arbitrary peers.

### Gap C: Distributed Index Rendezvous Collapse Under Partial Network Views
- `DistributedIndex` + `FederatedSearch` (`src/net/p2p/distributed-index.js`, `federated-search.js`) assign 64 shards across peers via deterministic Rendezvous Hashing.
- As empirically proved by `scripts/scale-sim.js` (`docs/audit/evidence/scale-sim.json:277-293`):
  - At **100% global peer visibility**: `100%` primary agreement, `100%` top-3 replica agreement.
  - At **50% partial peer view**: drops to `33.7%` primary, `4.6%` top-3.
  - At **10% partial peer view**: drops to `6.9%` primary, `0.1%` top-3.
  - At **1% partial peer view** (realistic when each Hub caps `maxConnections: 50` out of 5,000+ global Hubs): drops to **`0.6%` primary, `0%` top-3**!
- Consequence: Above ~200 Hubs, different nodes compute completely disjoint shard owners for the same search term hash — both writes (indexing) and reads (search fan-out) miss each other.

### Gap D: Unverified WAN NAT Traversal, Public IP Detection, & CGNAT
- `src/net/public-ip.js` races 4 HTTP IP-echo services (including plaintext `http://checkip.amazonaws.com`) with **zero quorum** (first response wins), risking spoofed or stale NAT endpoints on captive portals or asymmetric proxies.
- No UPnP / NAT-PMP automatic port mapping or QUIC/WebRTC hole-punch telemetry exists; `Circuit Relay v2` + `DCUtR` are wired into `libp2p-adapter.js` (`lines 403, 447`), **but public community relay nodes do not exist out of the box** (`relayServer: false` default) and multi-ISP NAT traversal was **not verified** in this single-container audit.

---

## 4. Reproducible Multi-Host WAN Validation Plan (Required Before Production Release)

To move WAN P2P from *Unverified* to *Proven*, execute the following 4-host real-network matrix after P0/P1 fixes:
1. **Host A (Public VPS, TLS Reverse Proxy + Port 443)**: Open inbound HTTPS + `WsGateway` `/ws` + optional `relayServer: true`.
2. **Host B (Home Fiber behind Full-Cone NAT, no manual port-forward)**: Tests STUN/quorum IP probe + UPnP + Relay v2 reservation + DCUtR hole punch against Host A/C.
3. **Host C (Mobile / ISP CGNAT Symmetric NAT)**: Tests fallback from failed DCUtR direct upgrade to Circuit Relay v2 + HTTP store-and-forward catch-up.
4. **Host D (Second Private/Home NAT)**: Tests Hub-B <-> Hub-C offline post creation, reconnection catch-up, tombstone delete propagation, cross-Hub E2EE DM delivery, and Private Mode isolation (`E_COMMUNITY_HUB_REJECTED`).
