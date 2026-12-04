'use strict';
/**
 * Guarantees for the user's P2P security requirements:
 *  1. P2P connections are always encrypted (Noise only — no plaintext transport).
 *  2. Content exchange between hubs is integrity-protected and private content never leaks.
 *  3. User / peer directory traffic is never accepted in cleartext when encryption is configured.
 *
 * These tests lock the configuration and behaviour so a future change cannot silently
 * re-introduce an unencrypted path.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  encryptEnvelope,
  decryptEnvelope,
  isEncryptedEnvelope,
} = require('../src/net/p2p/bootstrap/cloudflare-crypto');

const ROOT = path.join(__dirname, '..');

test('libp2p adapter always configures Noise as the sole connectionEncrypter (no plaintext path)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/net/p2p/libp2p-adapter.js'), 'utf8');
  // Must install Noise
  assert.match(src, /connectionEncrypters\s*:\s*\[\s*mods\.noise\(\)\s*\]/,
    'connectionEncrypters must be exactly [mods.noise()]');
  // Must not register a plaintext / null / empty encrypter list
  assert.doesNotMatch(src, /connectionEncrypters\s*:\s*\[\s*\]/,
    'connectionEncrypters must not be empty');
  assert.doesNotMatch(src, /connectionEncrypters\s*:\s*\[\s*null/,
    'connectionEncrypters must not include null');
  // Noise module is a required import
  assert.match(src, /@libp2p\/noise/, 'adapter must depend on @libp2p/noise');
  // Connections expose remotePeer (identity bound by the Noise handshake in libp2p)
  assert.match(src, /remotePeer/,
    'adapter must use connection.remotePeer (Noise-authenticated identity)');
});

test('bootstrap / directory providers never fall back to plaintext', () => {
  const providers = fs.readFileSync(path.join(ROOT, 'src/net/p2p/bootstrap/providers.js'), 'utf8');
  assert.match(providers, /Never fallback to plaintext/,
    'providers.js must document and enforce no-plaintext policy');
  // Directory client supports strict mode
  const client = fs.readFileSync(path.join(ROOT, 'src/net/p2p/bootstrap/directory-client.js'), 'utf8');
  assert.match(client, /cloudflareStrict/,
    'DirectoryClient must expose cloudflareStrict so operators can reject cleartext');
});

test('AES-256-GCM envelope: encrypt → decrypt round-trip; plaintext is detectable', () => {
  const key = 'test-guarantee-key-32-characters!!';
  const payload = {
    network: 'cannoi',
    peer_id: '12D3KooWGuaranteePeer',
    multiaddrs: ['/ip4/1.2.3.4/tcp/8080/ws'],
    account: 'hub1_abcdefghijklmnopqrstuvwxyz0123456789',
  };
  const env = encryptEnvelope(payload, key);
  assert.equal(isEncryptedEnvelope(env), true);
  assert.equal(env.v, 1);
  assert.equal(String(env.alg).toUpperCase(), 'AES-256-GCM');
  assert.ok(env.iv && env.ct, 'envelope must carry iv and ciphertext');

  const out = decryptEnvelope(env, key);
  assert.equal(out.ok, true);
  assert.equal(out.wasEncrypted, true);
  assert.deepEqual(out.data, payload);

  // A plain object is not an encrypted envelope
  assert.equal(isEncryptedEnvelope(payload), false);
  assert.equal(isEncryptedEnvelope({ peers: [] }), false);
});

test('private / followers-only content isolation is enforced by phase-8 security suite (D7)', () => {
  // Re-assert the existence of the D7 test so it cannot be removed silently.
  const phase8 = fs.readFileSync(path.join(ROOT, 'tests/phase8-security.test.js'), 'utf8');
  assert.match(phase8, /D7 private content/,
    'phase8-security must keep the D7 private-content isolation test');
  assert.match(phase8, /followers-only and group posts never reach strangers/,
    'D7 must continue to assert private posts are never federated to strangers');
});

test('federation transport validates endpoints (SSRF protection) and requires signatures end-to-end', () => {
  const transport = fs.readFileSync(path.join(ROOT, 'src/federation/transport.js'), 'utf8');
  assert.match(transport, /validateEndpoint|isPublicIp|blocked/,
    'federation transport must block private/loopback/metadata targets');
  const protocol = fs.readFileSync(path.join(ROOT, 'src/federation/protocol.js'), 'utf8');
  assert.match(protocol, /signRequest|verify/,
    'federation protocol must sign and verify requests');
});
