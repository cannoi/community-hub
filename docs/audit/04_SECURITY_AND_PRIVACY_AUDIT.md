# 04 — Security, Cryptography & Privacy Boundaries Audit

**Scope**: Static review + `npm run test:security` (`36/36` pass) + `npm audit` (`0` vulnerabilities across 102 packages) + live isolated HTTP verification (`evidence/phase1-app-test.json`).  
**Baseline**: `community-hub@2.4.5` (`97b476f`).

---

## 1. Security Strengths Verified in Baseline

1. **Identity & At-Rest Keystore (`src/keystore.js`, `src/auth.js`)**:
   - Account identities are deterministic Ed25519 keys (`hub1_<base32>`). Private keys are encrypted at rest via HKDF-SHA256 + AES-256-GCM inside SQLite `sensitive` store (`src/net/sensitive-store.js`).
   - Passwords hashed with `crypto.scryptSync` (`N=16384, r=8, p=1`); verified with `crypto.timingSafeEqual`.
2. **Session, CSRF & HTTP Header Hygiene (`src/http.js`, `src/auth.js`)**:
   - Sessions set `HttpOnly`, `SameSite=Lax`, and strict CSP (`default-src 'self'`, `object-src 'none'`, `base-uri 'none'`).
   - Double-submit CSRF token + `Origin`/`Referer` validation cleanly rejected missing token, wrong token, and cross-origin `https://evil.example` with `403 E_CSRF` in live runtime.
3. **SSRF & DNS Rebinding Protection (`src/federation/transport.js`, `src/net/unfurl.js`)**:
   - `HttpTransport` pairs `net.BlockList` IP range filtering with custom `guardedLookup()` at socket connect time, blocking loopback, RFC1918, link-local, carrier-grade NAT (`100.64.0.0/10`), cloud metadata (`169.254.169.254`), and IPv4-mapped IPv6 bypasses, while disabling HTTP redirects (`E_REDIRECT`).
4. **Federation Replay & Timestamp Protection (`src/federation/protocol.js`)**:
   - Signed HTTP federation requests include method, path, body SHA-256, nonce replay cache, clock-skew bounding, and `aud` audience check.
5. **Zero Known Dependency CVEs**: `npm audit --json` reported `0` vulnerabilities across all `102` dependency entries.

---

## 2. Verified Security & Privacy Vulnerabilities (Prioritized)

### CRITICAL-1: Unauthenticated Account-to-PeerId Binding & TOFU DM Key Poisoning (`src/net/p2p/libp2p-adapter.js`)
- **Verified Code (`src/net/p2p/libp2p-adapter.js:1030-1046`)**:
  In `_applyLedgerSyncPayload(fromPeerId, msg)`:
  1. `this._peerAccounts.set(String(fromPeerId), msg.account)` binds `msg.account` (`hub1_...`) to `fromPeerId` **with zero Ed25519 signature proving `fromPeerId` controls `msg.account`**. Any malicious libp2p peer can impersonate a victim's `account_id` in the handshake envelope.
  2. Line `1042` runs:
     ```js
     UPDATE users SET dm_pub=COALESCE(dm_pub,?) WHERE account_id=? AND status='remote'
     ```
     If a remote user exists locally (or is created via `ensureRemoteUser`) with `dm_pub = NULL`, **any libp2p peer claiming that `msg.account` permanently plants an attacker-controlled X25519 `dm_pub` via Trust-On-First-Use (TOFU)**, allowing subsequent DMs sent from this Hub to be encrypted to the attacker instead of the real recipient!
  3. Compounding factor: `/federation/v1/dm-key/:accountId` serves `dm_pub` with `auth: 'none'` (`src/routes/federation.js`) and `src/dm.js:115-120` caches the returned `dm_pub` without verifying an Ed25519 signature from `accountId` over `(dm_pub, timestamp/seq)` (and falls back to querying up to 5 unrelated peers on lines `105-110`!). A single compromised third-party peer answering `/federation/v1/dm-key/:acct` can substitute an attacker's X25519 key unless `dm_pub` is signed by the recipient's `hub1_` identity key!

### HIGH-1: Lack of Forward Secrecy & Plaintext Recipient Storage in Direct Messaging (`src/dm.js`)
- **Verified Behavior**: `dm-v1` uses static X25519 ECDH (`sender_enc_priv x recipient_enc_pub`) + HKDF-SHA256 + AES-256-GCM + Ed25519 signature.
- **Security Gaps**:
  1. **Zero Forward Secrecy / Post-Compromise Security**: Compromise of either party's static X25519 private key at any future date decrypts **all** archived DM ciphertexts.
  2. **Plaintext DB Persistence**: Receiving Hubs decrypt messages on ingest and write plaintext `content` into `direct_messages`, meaning any Hub host compromise or unencrypted DB snapshot exposes full message history.
  3. **Slow/Unindexed Media Authorization**: `_grantDmMediaAccess` (`src/dm.js:132-140`) stores JSON account arrays per file in `meta` (`dm_media:<hash>`), which grows without bound on shared attachments.

### HIGH-2: Plaintext HTTP Allowed for Public Federation & Unauthenticated Plaintext IP Probes
- **Verified Code**: `src/federation/transport.js` `validateEndpoint()` permits `http://` (not just `https://`) for public IPv4 endpoints, and `src/net/public-ip.js` constructs default public URLs using `http://<ip>:<port>` and queries a plaintext `http://checkip.amazonaws.com` probe.
- **Impact**: On raw HTTP federation without a TLS proxy or libp2p Noise transport, passive network observers can read/correlate traffic metadata, session probes, and plaintext payloads in transit (signatures preserve integrity, not confidentiality). Additionally, `/api/p2p/files/:id/download` (`src/net/p2p/file-share.js`) transfers unencrypted files over HTTP.

### HIGH-3: Symmetric Shared Gate (`CLOUDFLARE_SYNC_KEY`) & Unsigned `PeerRegistry` Records
- **Verified Code (`src/net/p2p/bootstrap/cloudflare-crypto.js`, `seed-routes.js`, `manager.js:131-142`)**:
  1. Directory sync confidentiality/authenticity relies on a single global pre-shared secret (`SHA-256(CLOUDFLARE_SYNC_KEY)`), which cannot provide sender non-repudiation or multi-operator isolation.
  2. `decryptEnvelope()` (`cloudflare-crypto.js:73-79`) returns `{ ok: true, wasEncrypted: false }` on non-encrypted JSON unless callers pass strict enforcement; plaintext tampering by a compromised proxy is indistinguishable from unencrypted responses.
  3. `BootstrapManager.syncDirectoryNow()` (`manager.js:131-142`) inserts peer descriptors into `PeerRegistry` with `signature: null` (calling `verifyPeerRecord` without a `verifyFn`), allowing unsigned/forged multiaddr poisoning if a directory endpoint is malicious.

### MEDIUM-1: Unverified Signature Ingestion in `SyncEngine` & Rate-Limit Volatility
- `src/net/p2p/sync-engine.js:91-123` accepts remote events without verifying `remote.signature`, resolving `(topic, origin, seq)` conflicts solely via `remote.event_id > existing.event_id`. Only `Ledger` verifies Ed25519 signatures.
- **In-Memory Security Controls**: Login brute-force throttling and per-IP/peer rate limits live purely in process memory (`src/http.js` / route limiters) — restarting the Hub clears all active lockouts.
- **No 2FA / WebAuthn**: Owner and user logins rely solely on username + password (`scrypt`), with no second-factor option despite owner accounts holding sovereign server backup/rekey privileges.

### MEDIUM-2: `P2PFileShareService` Integrity Race & Availability Risk (`src/net/p2p/file-share.js`)
- Increments `downloads` counter *before* streaming completes (aborted downloads exhaust `max_downloads`).
- Executes synchronous blocking `fileSha256(absPath)` on Node's main event loop on every download request, allowing large shared files to stall HTTP/P2P responsiveness for all users.
- Files are stored and delivered unencrypted on the Hub (`local` only; not cross-Hub P2P).

---

## 3. Privacy & Threat-Model Matrix

| Attack Vector | Baseline Protection | Verified Gap / Residual Risk |
|---|---|---|
| **Stranger reads `followers` / `group` / `private` posts** | **Effective** (`404` & `0` search hits verified live in `phase1-app-test.json`) | Relies on SQL `WHERE` scope checks; future schema/search changes must keep scope filters mandatory. |
| **CSRF & Cross-Origin Hijacking** | **Effective** (`403 E_CSRF` verified live on missing/wrong token & evil `Origin`) | Safe provided reverse proxies preserve `Host` safely and `TRUST_PROXY` is set accurately. |
| **SSRF / DNS Rebinding to LAN/Cloud Metadata** | **Effective** (`HttpTransport` `net.BlockList` + `guardedLookup`) | Applies cleanly to federation & unfurl fetches; ensure `ALLOW_PRIVATE_PEERS` stays `false` in production. |
| **XSS / Script Injection** | **Strong** (strict CSP `script-src 'self'`, `X-Content-Type-Options: nosniff`, escaped DOM helpers in `public/`) | Browser execution unverified (`NO_PW`); inspect dynamic HTML builders whenever adding rich formatting. |
| **Impersonation / Key Poisoning over P2P** | **Weak on DM Key & Account Binding** | Attacker can spoof `msg.account` -> `PeerId` and poison `NULL` `dm_pub` via `_applyLedgerSyncPayload` or rogue `/federation/v1/dm-key` responder. |
| **Bootstrap Eclipse / Poisoning** | **Weak without Asymmetric Peer Record Signatures** | `PeerRegistry` accepts `signature: null` records (`manager.js:140`); single default Cloudflare URL creates central availability/view choke point. |
| **Offline Brute Force / Password Spraying** | `scrypt` + in-memory rate limit | Restart wipes rate-limiter state; no 2FA for owner account. |
| **Network Traffic Interception** | libp2p connections use Noise encryption (`Noise_XX_25519_ChaChaPoly_SHA256`) | HTTP federation allows plaintext `http://` on public IPv4 (`validateEndpoint`); Cloudflare sync secret shared globally. |
