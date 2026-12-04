# 07 — Final Long-Term Target Architecture Blueprint (`Community Hub 3.0`)

**Design Mandate**: Evolve `Community Hub 2.4.5` into a globally scalable, genuinely decentralized social network without tearing down its proven SoloHost core (`Node >=22.13`, `node:sqlite`, Ed25519 hash-chained `events` ledger, `Materializer`, libp2p + Noise + Yamux + `WsGateway`, SSRF-hardened `HttpTransport`).

---

## 1. End-to-End Target Architecture Diagram

```
+-----------------------------------------------------------------------------------+
|                                CLIENT / BROWSER UI                                |
| Zero-Config 1st-Run | Simple Mode vs Operator Mode | Full 7-Lang Parity + Local AI |
+-----------------------------------------^-----------------------------------------+
                                          | HTTPS / WSS + CSRF + HttpOnly Session
+-----------------------------------------v-----------------------------------------+
|                           AUTONOMOUS HUB CORE (Node >=22)                         |
|                                                                                   |
|  +-----------------------+    +-------------------------+    +-----------------+  |
|  |   Social & Privacy    |    |  Unified Signed Ledger  |    | Worker Pool     |  |
|  |  SQLite FTS5 Search   |<-+-|  Hash-Chained Events    |--->| (Indexing, Hash |  |
|  |  Local/Follower/Group |  | |  Tombstones & Quarantine|    |  Shard Compact) |  |
|  +-----------------------+  | +-------------------------+    +-----------------+  |
|                             |               ^                                     |
|  +-----------------------+  |               | Authenticated Pull / Push           |
|  | E2EE DM (X3DH +       |  |    +----------+----------+                          |
|  | Double Ratchet)       |  |    | Authenticated Peer  |                          |
|  | Signed Prekey Bundles |  |    | Manager + Invalidated|                         |
|  | Sealed Keystore Vault |  |    | InterestFilter      |                          |
|  +-----------------------+  |    +----------+----------+                          |
+-----------------------------+---------------|-------------------------------------+
                                              |
                 +----------------------------+----------------------------+
                 |                                                         |
+----------------v-----------------------+       +-------------------------v-------------------+
|    LIBP2P NOISE OVERLAY (Primary)      |       |     HTTPS FEDERATION FALLBACK (TLS)        |
| - WebSockets (/ws WsGateway)           |       | - TLS Required in Community Mode           |
| - Signed Account <-> PeerId Challenge  |       | - Quorum Public-IP Probe + UPnP/NAT-PMP    |
| - Kademlia DHT + PEX + Multi-Seed      |       | - Gap Repair & Anti-Entropy Range Pull     |
| - Circuit Relay v2 + DCUtR Hole Punch  |       |                                            |
| - DHT-Routed Topic/Prefix Search Index |       |                                            |
+----------------------------------------+       +--------------------------------------------+
                 |                                                         |
                 +----------------------------+----------------------------+
                                              |
+---------------------------------------------v-----------------------------------------------+
|                 REPLACEABLE ZERO-AUTHORITY RENDEZVOUS INFRASTRUCTURE                        |
| - Multi-Seed Directory List + Gossip Peer Exchange (PEX) + LAN mDNS + DHT Walk              |
| - NO Pre-Shared Symmetric Gate for Public Discovery (`Signed PeerRecord` Only)              |
| - Optional Community Relay Nodes (Anonymous Transport Only — Zero Identity/Content Power)   |
+---------------------------------------------------------------------------------------------+
```

---

## 2. Core Architectural Choices, Trade-Offs & Self-Challenges

For each major pillar, this blueprint specifies **what stays vs changes**, evaluates alternatives, and explains behavior under real failure modes.

---

### Pillar 1: Trustless Multi-Seed Discovery & NAT Connectivity (Eliminating the `CLOUDFLARE_SYNC_KEY` Bottleneck)

1. **Problem Being Solved**: Cold boots fail `"missing_key"` on the single default Cloudflare URL; `PeerRegistry` stores `signature: null` records; `seed-routes.js` blocks private/LAN test topologies even under explicit opt-in; public IP discovery relies on an unverified plaintext HTTP race.
2. **Preserve vs Redesign**:
   - **Preserve**: Multi-provider `BootstrapManager` architecture (`peerDb`, `mdns`, `kad-dht`, `PeerCrawler`, replaceable Worker/HTTP seeds), `WsGateway` sharing HTTP port `3000`.
   - **Redesign**: Remove symmetric shared-key gating for the public `cannoi` network. Require **asymmetric Ed25519 self-signed `PeerRecord`s** (`signature` mandatory over `peer_id + account_id + multiaddrs + seq + expires_at`). Maintain a hardcoded **multi-operator seed list** (≥3 independent HTTP/libp2p bootstrap URLs) plus automatic **Peer Exchange (PEX)** over Noise streams so any Hub with ≥1 cached historical peer rejoins even if every Cloudflare/HTTP seed vanishes. Upgrade `detectPublicIp` to require ≥2 HTTPS probes with consensus and add optional UPnP/NAT-PMP (`@leichtgewicht/ip-codec` or pure Node SSDP/UDP socket) alongside AutoNAT + Circuit Relay v2 reservations. Keep `cloudflare-crypto` strictly opt-in for *Private Closed Networks*.
3. **Why This Approach Over Alternatives**: Public P2P networks cannot keep a secret symmetric key confidential inside open-source client code (`CLOUDFLARE_SYNC_KEY` provides obscurity, not authorization). Self-signed peer descriptors + bounded Sybil quotas give verifiable authenticity without any central authority.
4. **Failure & Partition Behavior**:
   - *All seed servers offline*: Hubs bootstrap from local `p2p_known_peers` SQLite DB + PEX + Kademlia DHT walk + LAN mDNS.
   - *Directory compromised / poisoned*: Invalid or missing Ed25519 signatures on `PeerRecord`s are rejected immediately; eclipse risk bounded by IP `/24` / ASN diversity buckets in `PeerCrawler`.
   - *Symmetric CGNAT Home Hub*: Reserves slot on volunteer `Circuit Relay v2` peer; if all relays fail, falls back cleanly to outbound polling over HTTPS/WSS (`store-and-forward`).
5. **SoloHost Cost**: Minimal — <2 MB memory overhead, zero permanent central server cost.
6. **Self-Challenge**: *Does multi-seed + PEX reintroduce a central directory?* Only if PEX/DHT fail simultaneously; once a Hub learns 3+ long-lived peers, seeds are never contacted again unless all known peers churn out simultaneously.

---

### Pillar 2: Authenticated Identity Binding & Wire Confidentiality

1. **Problem Being Solved**: `_applyLedgerSyncPayload` trusts unauthenticated `msg.account` -> `fromPeerId` and TOFU-overwrites `dm_pub` (`src/net/p2p/libp2p-adapter.js:1030-1046`); `/federation/v1/dm-key/:accountId` has unauthenticated responses; HTTP federation permits unencrypted `http://` on public IPv4 (`src/federation/transport.js`).
2. **Preserve vs Redesign**:
   - **Preserve**: Ed25519 `hub1_` identity root keys, encrypted `sensitive` keystore, `RequestVerifier` replay protection, SSRF `HttpTransport` (`net.BlockList` + `guardedLookup`).
   - **Redesign**:
     1. Require cryptographic cross-signing in `hello` & `cannoi-ledger-sync-v2`: `Account_PrivKey.sign("peer-bind:" + libp2pPeerId + ":" + nonce + ":" + expires_at)` verified before adding `fromPeerId -> msg.account`. Reject mismatches immediately.
     2. **Remove unauthenticated `dm_pub` TOFU**: Anchor `dm_pub` exclusively inside an Ed25519-signed `profile.keys` / `prekey_bundle` ledger event authored by `hub1_` itself. `/federation/v1/dm-key/:acct` returns the signed bundle, never raw unsigned JSON.
     3. **Deprecate cleartext HTTP federation on WAN**: Require libp2p Noise (`WsGateway` works over plain HTTP port even before user configures TLS!) or `https://` for remote federation (`ALLOW_INSECURE_HTTP_FEDERATION=false` default outside `allowPrivatePeers`).
3. **Why Over mTLS or Central PKI**: Cross-signing `hub1_` Ed25519 root keys to `libp2p PeerId` requires **zero Certificate Authority**, preserves single-command self-hosting, and binds transport encryption (Noise) directly to social identity (`hub1_`).
4. **Failure Behavior**: Spoofed `msg.account` or unsigned `dm_pub` packets are dropped at protocol parse time and penalize peer trust score in `TrustEngine`.
5. **SoloHost Cost**: 1 extra Ed25519 signature verification per new peer handshake (~0.08 ms).
6. **Self-Challenge**: *Will forcing TLS on HTTP break home Hubs without domains?* No — because inter-Hub P2P traffic uses libp2p Noise over TCP/WebSocket (`WsGateway`) by default, which encrypts traffic *without needing domain TLS certificates*, while HTTPS remains required only for browser web UI on untrusted networks or HTTP federation endpoints.

---

### Pillar 3: Forward-Secure End-to-End Encrypted Direct Messaging (`dm-v2`)

1. **Problem Being Solved**: `dm-v1` uses static X25519 ECDH (zero forward secrecy), recipient Hub stores plaintext `direct_messages.content`, DM attachment ACLs sit in unindexed `meta` blobs, and P2P file sharing is mislabeled local-only HTTP.
2. **Preserve vs Redesign**:
   - **Preserve**: Store-and-forward offline delivery (`p2p_outbox` + `/federation/v1/dm`), Ed25519 sender envelopes, backward compatibility to read legacy `dm-v1` history.
   - **Redesign (`dm-v2`)**:
     1. Implement **X3DH + Symmetric/Double Ratchet** (`HKDF-SHA256` + `X25519` ephemeral one-time prekeys signed by `hub1_` Ed25519 identity) so compromising future keys cannot decrypt past sessions, and ephemeral ratcheting isolates post-compromise bursts.
     2. Store **ciphertext blobs at rest** in `direct_messages` (decrypted on-session using the user's unlocked `keystore` key rather than persisting cleartext in SQLite).
     3. Move DM media ACLs into a proper indexed `dm_media_grants(media_hash, account_id)` table and encrypt shared files client/hub-side before upload. Rename same-Hub `/api/p2p/files` or implement true chunked libp2p stream transfer (`/cannoi/file/1.0.0`).
3. **Why Over Keeping Static X25519**: A social network advertising E2EE DMs cannot responsibly expose multi-year history from a single key extract or unencrypted SQLite backup leak.
4. **Failure Behavior**: If recipient Hub has exhausted one-time prekeys while offline, fall back gracefully to signed medium-term prekey X3DH with immediate ratchet advance on first reply.
5. **SoloHost Cost**: ~20 prekeys stored per local account (<8 KB SQLite).
6. **Self-Challenge**: *Does keeping decryption keys in unlocked Hub server session memory mean compromised server admin still sees active sessions?* Yes — true browser-side keys (WebCrypto) are the ideal endgame (Phase 3B/4 optional client key vault), while Hub-unlocked `dm-v2` immediately solves **wire, relay, backup, and offline compromise** without forcing single-browser device lock-in.

---

### Pillar 4: Unified Event Replication & Worker-Isolated Storage/Search

1. **Problem Being Solved**:
   - Rendezvous search collapses to `0.6%` primary agreement under realistic `1%` partial peer views (`scale-sim.json`).
   - Synchronous bulk indexing causes `2,440ms` event-loop stalls (`SOLOHOST_PROBE`) and `9.8 KB/doc` replica bloat.
   - Local search uses unindexed SQL `LIKE '%q%'`.
   - Two parallel sync engines exist (`Ledger` vs unsigned `SyncEngine`), while `InterestFilter` race breaks trusted HTTP delta sync (`BUG-1`).
2. **Preserve vs Redesign**:
   - **Preserve**: Append-only signed `events` ledger + `Materializer` + `HealingSupervisor` quarantine (`quarantined_events`), bounded `remote_cache`, `p2p_outbox`.
   - **Redesign**:
     1. **Immediate P0 Sync Fixes**: Invalidate `InterestFilter` on every peer handshake/trust/sync mutation, await/order handshake before inbox push, enforce per-peer `sync_content` in `requireContentSync()`, and retire or unify unsigned `SyncEngine` writes behind verified signed ledger/capability adapters.
     2. **Local Search -> SQLite `FTS5`**: Replace `LIKE '%q%'` with maintained `posts_fts` (`FTS5`, unicode61 tokenizer) inside `Materializer` for sub-10ms local search across 100k+ posts.
     3. **Global Federated Search -> Prefix/Term DHT Routing (Two-Tier Lookup)**: Instead of asking all hubs to agree on global membership for 64 Rendezvous shards, route public index shards by **blinded token prefix buckets via Kademlia DHT provider records** (`PROVIDE / GET_PROVIDERS` on `H(normalized_term_prefix)`), paired with compact **Bloom-filter / roaring summary exchanges** among connected neighborhood peers. Hubs never need global membership views (`100%` view assumption eliminated!).
     4. **Worker Thread Offload**: Move bulk indexing, `reindex`, ZIP backup assembly, and streaming `fileSha256` off the main event loop into Node `worker_threads` (`< 50ms` max event-loop lag target).
3. **Why DHT Prefix Buckets Over Rendezvous Hashing**: Rendezvous hashing degrades proportionally whenever peer view `< 50%`; Kademlia routing scales logarithmically (`O(log N)` hops) across `1,000,000+` partially connected Hubs.
4. **Failure Behavior**: If DHT lookup times out (`>1500ms`), `/api/explore` & `/api/search/network` return immediate local FTS5 results + 1-hop connected-peer results cleanly tagged `partial: true`.
5. **SoloHost Cost**: FTS5 + DHT provider records fit cleanly in `<= 180 MB` RSS by capping hosted shard storage via `IndexGovernor` disk quotas (dropping `9.8 KB/doc` bloat to `~1.5 KB/doc` compact postings).

---

### Pillar 5: Global UX, 7-Language Parity & Truthful Local AI

1. **Preserve vs Redesign**: Keep zero-build vanilla HTML/JS/CSS SPA (tiny footprint, fast on Pi SoloHost) + local offline rule-based assistant + optional AI adapter.
2. **Redesign**:
   - Fix false `"DMs not available yet"` responses and `version: '2.3.5'` mismatch immediately (`P0`).
   - Split Network UI cleanly into **Simple Zero-Config Status** (Public Community vs Private Network toggle + plain status: *Connected / Finding Peers / Blocked behind Router*) vs **Collapsible Advanced Diagnostics**.
   - Reach `100%` key parity (`644/644`+) across `en`, `vi`, `zh`, `ja`, `ko`, `es`, `fr` plus localized offline assistant knowledge templates for all 7 languages.
   - Make `ui.e2e.js` Playwright checks a required CI gate.
