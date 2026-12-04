# Security Architecture — Community Hub 2.4.5

## Identity, Authentication & Data Safety
- **Cryptographic Account Keys**: Ed25519 identity keypair (`hub1_…` account ID) stored in `data/keys/keystore.json` (`0o600`), optionally protected by `HUB_KEY_PASSPHRASE` (`scrypt` + AES-256-GCM).
- **Password Storage**: Per-user random salt + Node `crypto.scrypt` (`N=16384` default; constant-time verification).
- **Sessions & CSRF**: Random bearer/cookie session tokens (`HttpOnly; SameSite=Lax`, `Secure` when HTTPS), paired with CSRF token checks and `Origin`/`Host` validation on mutations.
- **SQL & Input Bounds**: Parameterized queries on `node:sqlite`, prototype-pollution key stripping (`sanitizeJsonValue`), strict body byte/nesting caps, streaming multipart parser with SHA-256 hashing and magic-byte sniffing.

## HTTP Security Headers (`src/http.js`)
Every response includes:
- `Content-Security-Policy`: `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src https://www.youtube-nocookie.com https://player.vimeo.com https://www.tiktok.com`
- `X-Frame-Options`: `DENY`
- `X-Content-Type-Options`: `nosniff`
- `X-DNS-Prefetch-Control`: `off`
- `X-Permitted-Cross-Domain-Policies`: `none`
- `Referrer-Policy`: `same-origin`
- `Permissions-Policy`: `camera=(), microphone=(), geolocation=(), payment=()`
- `Cross-Origin-Opener-Policy`: `same-origin`
- `Cross-Origin-Resource-Policy`: `same-origin`
- `Strict-Transport-Security`: `max-age=31536000; includeSubDomains` (emitted on HTTPS / trusted `X-Forwarded-Proto: https` requests only)

## SSRF & P2P Network Guards
- `validateEndpoint()` and `guardedLookup()` in `src/federation/transport.js` resolve DNS and block loopback, RFC1918 private networks, CGNAT `100.64.0.0/10`, link-local metadata (`169.254.0.0/16`), and ULA IPv6 unless `HUB_ALLOW_PRIVATE_PEERS=true` (local testing only).
- `checkDial()` in `src/net/p2p/policy.js` enforces equivalent protections on multiaddrs before libp2p dials.
- `probePeerRecord()` verifies `/p2p/register` records before admitting them into `p2p_peer_registry` (directory poisoning mitigation).

## Bootstrap & Storage Encryption
- **Cloudflare Worker Sync (`src/net/p2p/bootstrap/crypto.js`)**: AES-256-GCM envelope (`iv` 12 bytes, 16-byte tag, key = `SHA-256(utf8(CLOUDFLARE_SYNC_KEY))`), strict on `DirectoryClient` and `createFixedSeedProvider` with no plaintext fallback.
- **Sensitive Meta (`src/net/sensitive-store.js`)**: Encrypts stored override URLs, custom seeds, intro peer hints, and group metadata with the Hub KEK.

## Known Residual Security Gaps (Targeted in Phase 1+)
- Public IP `http://` federation fallback lacks transport confidentiality without TLS or Sealed Channel (Phase 1).
- Static X25519 keys in `src/dm.js` lack per-message forward secrecy.
- Application rate limiting does not mitigate volumetric L3/L4 DDoS.
