# Community Hub 2.4.5 — Status & Known Gaps

## Verified Capabilities
- **Accounts & Identity (`src/auth.js`, `src/keystore.js`, `src/ledger.js`)**: Scrypt-hashed passwords, HttpOnly cookie + CSRF sessions, Ed25519 `hub1_…` identities, append-only hash-chained event ledger, deterministic `reindex`.
- **Social Core (`src/social.js`, `src/routes/legacy.js`, `src/routes/social.js`)**: Public/followers/group posts, threaded replies, edits/deletions (tombstones), reactions, bookmarks, notifications, groups (discovery, search, invite codes, group avatars).
- **Direct Messages (`src/dm.js`)**: End-to-end encrypted (`X25519` ECDH + `HKDF-SHA256` + `AES-256-GCM` + `Ed25519` signature) for same-Hub, P2P `/cannoi/msg/1.0.0`, and federated `/federation/v1/dm` delivery, including attachments and WebRTC signaling helpers.
- **P2P & Federation (`src/net/p2p/*`, `src/federation/*`)**: `libp2p` v3.5.1 stack (`Noise XX`, `Yamux`, `GossipSub`, `Kademlia DHT`, `mDNS`, `Circuit Relay v2`, `DCUtR`), same-port WebSocket gateway (`WsGateway`), AES-256-GCM encrypted Cloudflare Worker directory sync, delta cursor sync, anti-entropy, bounded self-healing, federated search, and private-network isolation mode.
- **Secured P2P File Sharing (`src/net/p2p/file-share.js`)**: SHA-256 + Ed25519 signed file shares on the local Hub with optional passcode, expiry, and download cap.
- **UI & Languages (`public/*`)**: Responsive bilingual/7-language frontend (`en`, `vi`, `zh`, `ja`, `ko`, `es`, `fr`), strict CSP (`script-src 'self'`), no external runtime assets.

## Honest Gaps (Targeted in Upcoming Phases)
1. **Hub↔Hub HTTP Fallback Encryption (Phase 1)**: `validateEndpoint()` permits `http://` to public IPs; without TLS or libp2p Noise, payloads carry Ed25519 request signatures without transport encryption.
2. **DM Forward Secrecy**: `src/dm.js` uses static per-identity X25519 keys without ephemeral ratcheting.
3. **Inter-Hub P2P File Sharing**: `src/net/p2p/file-share.js` currently serves signed-in users on a single Hub, hashes files per download, and lacks cross-Hub streaming / E2EE share links.
4. **Public IP Discovery (`src/net/public-ip.js`)**: Queries external reflectors without multi-source quorum, UPnP/tunnel helpers, or CGNAT handling.
5. **Account Lockout & 2FA**: Brute-force protection currently relies on IP/username rate limiting without permanent lockout alerts or TOTP 2FA.
6. **Unexercised Environments**: Multi-machine WAN (`8181↔8182`), Raspberry Pi hardware benchmarks, Docker container smoke tests, and Playwright headless browser UI tests remain `NOT RUN` inside the sandbox (see `docs/PHASE_0_REPORT.md`).
