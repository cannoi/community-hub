# Release scorecard — 2.4.5 (Phases P0–P3 Complete; P4 External Proof Pending)

Target: **>= 90/100 with evidence**. Critical privacy/data-loss/auth defects block release.

| Criterion | Weight | Score | Evidence / reason |
|---|---|---|---|
| Correctness & regression | 15 | 15 | `npm test` **421/423 pass (0 fail, 2 build-branch skips)**; `test:p2p` **260/261 pass (0 fail)** with real `libp2p@3.5.1` and cross-Hub sync verified |
| Security & privacy | 20 | 18 | `test:security` **36/36 pass**, HTTPS-only federation (`P1-2`), PeerId↔Account binding (`P0-5`), `dm-v2` X3DH + Double Ratchet + encrypted DB storage (`P3-1`), SQLite persistent rate limits + 2FA (`P1-4`); −2 no external pentest |
| Data integrity & recovery | 15 | 14 | Deterministic ledger/FTS5 `reindex`, anti-entropy head reconciliation, GossipSub gap healing, async worker backups (`P2-3`); −1 long disk-fault soak unproven |
| Zero-config & UX honesty | 10 | 8 | Consumer vs Operator Network UI simplification (`P3-3`), 7-lang full parity (`0` missing keys), offline AI accuracy; −2 Playwright Chromium (`test:e2e`) NOT RUN (`NO_PW`) |
| Real-network evidence | 20 | 0 | Real `libp2p` tested on localhost multi-node; **P4-2 Multi-host WAN / ISP CGNAT matrix NOT RUN** in this single-container sandbox |
| Performance & scale | 10 | 9 | `SOLOHOST_PROBE` 3,000 posts @ 121 MB peak RSS / 0 HTTP errors / event-loop p99 `151 ms`; `FTS5` p95 `22.3 ms`; `prefix_routing` **100% recall@R3** at 1% partial view (`sim:scale`); −1 real Pi hardware soak not run |
| Operability & docs | 5 | 5 | Architecture, operations, diagnostics, rollback, Cloudflare report, test report, and release check clean (`0 blockers`) |
| Supply chain & release hygiene | 5 | 4 | `release:check` 9/9 PASS (103 pinned `package-lock.json` entries, zero secrets); CI `npm audit` operator-side (−1) |
| **Total** | **100** | **73** | **All software/localhost gates GREEN; physical WAN & browser CI pending** |

## Verdict
**Software & localhost gates pass (0 failing automated tests, 0 release-check blockers); General GA awaits Phase P4 physical & browser proof (`73 < 90`).**
All P0–P3 architecture, security, scalability, `dm-v2`, FTS5, 7-language UI, and cross-Hub P2P sync upgrades are implemented and verified. Remaining GA gates require external infrastructure absent in this container:

## NOT RUN (explicit — Phase P4)
- `npm run test:e2e` (headless Chromium / Playwright across desktop + 390px mobile viewports — container lacks Chromium: `NO_PW`)
- 4-host real WAN / ISP NAT / CGNAT matrix (Public VPS + Home NAT + Symmetric CGNAT + Private Mode isolation, Circuit Relay v2 / DCUtR live traversal)
- Raspberry Pi ARM64 hardware soak benchmark & external penetration test
