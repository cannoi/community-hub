# 06 — Product, UX, Multilingual (`i18n`) & Offline AI Audit

**Inspection Basis**: Live API verification (`phase1-app-test.json`) + static source audit of `public/index.html`, `public/views.js`, `public/app.js`, `public/app.css`, `public/i18n.js`, `src/assistant.js`, `src/assistant-knowledge.js`, and `lib/app-adapter.js`.  
**Browser Caveat (`NO_PW`)**: Visual rendering, responsive breakpoints, and live DOM accessibility focus order were inspected statically only (headless Chromium/Playwright unavailable).

---

## 1. Zero-Config Onboarding & Everyday Usability

### What Works Well
- **Low-Friction First Setup**: First boot opens an immediate owner creation flow (`setup_required: true`) generating both login credentials and cryptographic Ed25519/X25519 keys invisibly — users do not manage raw hex keys or PEM files manually.
- **Core Social Completeness**: Feed, thread replies, likes, bookmarks, followers/public/private scopes, groups, notifications, DMs, media upload, shared files, backup ZIP, and Hub health diagnostics all exist behind a unified interface.

### Verified UX Barriers & Jargon Leaks
1. **Unexplained `CLOUDFLARE_SYNC_KEY` Cold-Start Blocker**:
   - On baseline `2.4.5`, a fresh Hub connected to the Internet without `CLOUDFLARE_SYNC_KEY` configured stays `OFFLINE` (`"last_error": "missing_key"` on the default Cloudflare directory).
   - An ordinary non-technical user does not know what a "Cloudflare Sync Key" is, where to obtain it, or why their freshly deployed public Hub shows zero federated peers.
2. **Network Jargon Exposure & Settings Overload**:
   - Network views and diagnostics surface raw distributed-systems concepts (`multiaddrs`, `CID`, `Circuit Relay v2`, `AutoNAT`, `Kademlia DHT`, `Bootstrap states`, `Rendezvous shards`) directly to non-technical operators without a clean separation between *"Automatic / Working"* one-line status and *"Advanced Operator Diagnostics"*.
   - Unclear distinction in UI copy between local same-Hub **P2P File Share** (`/api/p2p/files`, misnamed "P2P" despite only serving users on the same Hub HTTP server) and cross-Hub federation.
3. **WebRTC Calling Expectation Mismatch**:
   - `/api/rtc/signal` works only between users registered on the **same Hub** (`local` signaling); no federated/TURN WebRTC signaling exists across separate Hubs, which is not clearly surfaced before a user attempts cross-Hub calls.

---

## 2. Multilingual (`i18n.js`) Parity Audit

Inspected key counts across all 7 languages in unmodified `97b476f` `public/i18n.js` relative to the `en` baseline (`644` keys):

| Language | Keys Defined | Missing vs `en` | Completion Rate | Audit Verdict |
|---|---:|---:|---:|---|
| **`en` (English)** | `644` | `0` | `100.0%` | Complete baseline |
| **`vi` (Tiếng Việt)** | `644` | `0` | `100.0%` | Complete & idiomatic |
| **`zh` (中文)** | `198` | **`446`** | **`30.7%`** | Severely incomplete — falls back to English for `69.3%` of UI |
| **`ja` (日本語)** | `195` | **`449`** | **`30.3%`** | Severely incomplete — mixed EN/JA UI (`69.7%` missing) |
| **`ko` (한국어)** | `195` | **`449`** | **`30.3%`** | Severely incomplete — mixed EN/KO UI (`69.7%` missing) |
| **`es` (Español)** | `195` | **`449`** | **`30.3%`** | Severely incomplete — mixed EN/ES UI (`69.7%` missing) |
| **`fr` (Français)** | `195` | **`449`** | **`30.3%`** | Severely incomplete — mixed EN/FR UI (`69.7%` missing) |

**Impact**: Any non-EN/non-VI user immediately encounters a jarring half-translated UI across Network, DMs, Groups, File Share, Threading, and Admin panels.

---

## 3. Offline AI Assistant Consistency Audit (`src/assistant.js`, `src/assistant-knowledge.js`, `lib/app-adapter.js`)

- **Core Positive**: Works **100% locally offline** without any external LLM key or paid API, matching the product's decentralization constraint cleanly (`phase1-app-test.json`: `200 OK` for both EN and VI queries).
- **Verified Inaccuracies & Gaps**:
  1. **False DM Denial (`src/assistant.js:56, 62`)**: Hardcoded `en` and `vi` knowledge explicitly tells users *"Private messages are not available yet: they need audited end-to-end encryption..."*, directly contradicting live `dm-v1` E2EE Direct Messaging that ships enabled in `2.4.5`.
  2. **Stale Version String (`lib/app-adapter.js:6-7`)**: Injects `version: '2.3.5'` instead of `2.4.5` into AI product context.
  3. **Limited Multilingual Coverage**: Only `en` and `vi` curated intent responses exist in `src/assistant.js`; `zh/ja/ko/es/fr` users asking questions fall back to English or stubbed cloud adapter (`lib/ai-module/ai-service.js`).
- *(Note: User-facing Hub branding should also ensure AI helper copy stays aligned strictly with actual live security posture rather than stale roadmap disclaimers.)*

---

## 4. Responsive / Mobile Layout Static Assessment (`NO_PW` Partial)

- Static check of `public/app.css` and `public/views.js` shows clean CSS variables, mobile viewport meta tags, responsive media queries, and touch-friendly button sizing targets, without reliance on heavy JS UI frameworks.
- **Unverified Gap**: Because Chromium/Playwright could not run in this container, zero pixel-level verification was performed for 360px/390px overflow, dark-mode contrast ratios, keyboard tab traps in modals, or SSE/WebSocket DOM updates. Real browser testing (`npm run test:e2e`) remains mandatory before release sign-off.
