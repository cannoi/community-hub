# 01 — Real Application & End-to-End Runtime Verification

**Execution Target**: Clean upstream `community-hub@2.4.5` (`97b476f`) running via `NODE_ENV=production node server.js` on `127.0.0.1:3180` against an isolated temporary `DATA_DIR` (wiped after completion).  
**Evidence Archives**: `docs/audit/evidence/phase1-app-test.json`, `docs/audit/evidence/phase1-server.log`.

---

## 1. Test Scope & Browser Gap Disclosure (`NO_PW`)

- **Executed (Live HTTP/API against real `server.js` + SQLite + libp2p + keystore)**: Full owner setup, authentication, CSRF/CORS, multi-user RBAC, social posting/threading/reactions/notifications, privacy scopes, private groups, media upload & signed delivery, local P2P file share, encrypted DM exchange, local WebRTC signaling, offline AI assistant, feedback config sanitization, ZIP backup, and cold `SIGTERM` restart persistence.
- **Not Executed (Headless Browser / Mobile Viewport UI)**: Playwright, Puppeteer, Chromium, and Firefox are absent from the audit environment (`docs/audit/screenshots/README.md`). Visual layout, DOM keyboard navigation, and live WebSocket UI reactivity were not verified in a browser engine; frontend findings rest on static inspection (`06_PRODUCT_AND_UX_AUDIT.md`).

---

## 2. Verified Runtime Results

### A. Health, Initialization & HTTP Security Headers
- `/health` returned `200 OK` (`version: "2.4.5"`, `services.presence_directory: true`, `p2p_enabled: true`, `p2p_state: "running"`, `p2p_ws_gateway: true`).
- Response headers enforced strict isolation:
  - `Content-Security-Policy`: `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src https://www.youtube-nocookie.com https://player.vimeo.com https://www.tiktok.com`
  - `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, `Referrer-Policy: same-origin`.
  - `Strict-Transport-Security`: `null` on plain HTTP (expected).
- `/api/session` reported `setup_required: true`, `net_kind: "p2p"`, and generated Ed25519 libp2p PeerId `12D3KooWGYgZQdBdEhjLMsZhVSiP2hRUr9cVnzTw8MkvqpZnxMT9`.

### B. Authentication, CSRF, Origin Checks & RBAC
- First-owner onboarding (`POST /api/setup`) succeeded (`200`), issuing an `HttpOnly` session cookie and creating `hub1_5dyzog6moledmfb3euuz4fyme6jcwbsit64qn4kw3l7kjbrjvhta`.
- CSRF / Cross-Origin Protection:
  - Mutating request with mismatched token -> `403 E_CSRF`.
  - Mutating request without CSRF token -> `403 E_CSRF`.
  - Mutating request with `Origin: https://evil.example` -> `403 E_CSRF`.
- Auth Cycle: Logout (`200`), invalid password (`401 E_BAD_CREDENTIALS`), valid re-login (`200`).
- Multi-User Registration & RBAC: Registered `bob` (`200`) and `carol` (`200`); `bob` requesting owner endpoint `/api/admin/integrity` received `403 E_FORBIDDEN`.

### C. Social Core, Groups & Privacy Enforcement
- `alice` published a public post (`201`), edited it (`200`), received a reply from `bob` (`201`), received a like (`200`) and bookmark (`200`), and saw `3` generated notifications. Post deletion succeeded (`200`).
- Privacy Boundary Checks:
  - `bob` followed `alice`, `carol` did not.
  - `alice` created a `followers` post and a `private` post.
  - `carol` saw **no** followers/private posts in her feed (`carol_sees_followers_in_feed: false`), got `0` matches in `/api/search` for secret text, and received `404` when requesting `alice`'s followers-only post ID directly.
  - `bob` (follower) read the `followers` post (`200`) and received `404` on `alice`'s `private` post.
- Private Groups: `alice` created a private group (`200`) and posted inside it (`200`); non-member `carol` received `404` when attempting to read the group.

### D. Media, P2P File Sharing, Encrypted DMs & Local WebRTC
- Media: Image/blob upload (`200`) and HMAC-authorized fetch (`200`) succeeded.
- P2P File Share (`P2PFileShareService`): `alice` created share `qGT9yccTeVbv` (`201`); `bob` downloaded it (`200`), incrementing `downloads` to `1`. Note: operational within the same Hub only; does not stream bytes over libp2p between separate Hubs.
- Direct Messages (`dm-v1`): `alice` sent an encrypted DM (`201`) to `bob`; `bob` fetched and decrypted the exact plaintext (`"Hello Bob E2EE test"` -> verified match).
- WebRTC Signaling: Local Hub offer (`200`) and poll (`200`, `1` signal delivered) worked between same-Hub users (`local` only).

### E. AI Assistant, Feedback & Operations / Cold Restart
- Offline AI (`/api/ai/chat`): Both EN (`200`) and VI (`200`) functioned without any cloud API key. **Verified Product Contradiction**: Asking EN about DMs returned:
  > *"Private messages are not available yet: they need audited end-to-end encryption and I will not pretend ordinary encryption is end-to-end. Use public or followers-only posts meanwhile."*
  even though encrypted DMs are active and just passed in the same session.
- Feedback Config: `/api/feedback/config` exposed only non-secret fields (`enabled`, `hubId`, `appId`, `appName`, `version`) with zero token leakage.
- P2P & Network on Cold Local Boot (without `CLOUDFLARE_SYNC_KEY` or LAN peers): `sync_enabled: true`, `p2p_state: "OFFLINE"`, `/api/explore` `state: "offline"`, `explore_items: 0`, and Cloudflare directory status recorded `"last_error": "missing_key"`.
- Backup & Restart Persistence: `/api/admin/backup` returned valid ZIP (`200`, `6` posts, `1` media, `10` ledger events). After `SIGTERM` shutdown and cold restart against the same temporary `DATA_DIR`, login succeeded, the edited post persisted, the deleted post remained deleted, and the DM persisted.
