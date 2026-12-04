'use strict';
/**
 * Signed CANNOI Peer Record + lightweight registration (Phase 6).
 * Never publishes private keys, tokens, or private LAN addrs to public registries.
 */
const crypto = require('crypto');
const { NETWORK_ID, PROTOCOL_VERSION } = require('./types');
const { parseMultiaddr, checkDial } = require('../policy');

const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const B58_MAP = (() => {
  const m = new Int16Array(128).fill(-1);
  for (let i = 0; i < B58_ALPHABET.length; i++) m[B58_ALPHABET.charCodeAt(i)] = i;
  return m;
})();
const ED25519_ID_PREFIX = Buffer.from([0x00, 0x24, 0x08, 0x01, 0x12, 0x20]);
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function b58encode(buf) {
  const b = Buffer.from(buf);
  let zeros = 0;
  while (zeros < b.length && b[zeros] === 0) zeros++;
  const digits = [];
  for (let i = zeros; i < b.length; i++) {
    let carry = b[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = '1'.repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) out += B58_ALPHABET[digits[i]];
  return out;
}

function b58decode(str) {
  if (typeof str !== 'string' || !str.length) return null;
  let zeros = 0;
  while (zeros < str.length && str[zeros] === '1') zeros++;
  const bytes = [];
  for (let i = zeros; i < str.length; i++) {
    const code = str.charCodeAt(i);
    const val = code < 128 ? B58_MAP[code] : -1;
    if (val < 0) return null;
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = Buffer.alloc(zeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) out[zeros + i] = bytes[bytes.length - 1 - i];
  return out;
}

function peerIdFromEd25519RawPub(rawPub) {
  const pub = Buffer.from(rawPub);
  if (pub.length !== 32) throw new Error('Ed25519 public key must be 32 bytes');
  return b58encode(Buffer.concat([ED25519_ID_PREFIX, pub]));
}

function extractEd25519PubFromPeerId(peerId) {
  const raw = b58decode(String(peerId || ''));
  if (!raw || raw.length !== 38) return null;
  if (!raw.subarray(0, 6).equals(ED25519_ID_PREFIX)) return null;
  return raw.subarray(6);
}

function verifyPeerIdSignature(peerId, payloadStr, signatureStr) {
  try {
    if (typeof signatureStr !== 'string' || !signatureStr.length || signatureStr.length > 512) return false;
    const rawPub = extractEd25519PubFromPeerId(peerId);
    if (!rawPub) return false;
    const spki = Buffer.concat([ED25519_SPKI_PREFIX, rawPub]);
    const keyObj = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
    const sigEnc = /[-_]/.test(signatureStr) ? 'base64url' : 'base64';
    const sigBuf = Buffer.from(signatureStr.trim(), sigEnc);
    if (sigBuf.length !== 64) return false;
    return crypto.verify(null, Buffer.from(String(payloadStr), 'utf8'), keyObj, sigBuf);
  } catch {
    return false;
  }
}

function createPeerRecord({
  peerId,
  multiaddrs = [],
  capabilities = [],
  reachability = 'unknown',
  protocol = PROTOCOL_VERSION,
  ttlMs = 24 * 60 * 60 * 1000,
  privateLanOk = false,
}) {
  const now = Date.now();
  const publicAddrs = (multiaddrs || []).filter((a) => {
    if (privateLanOk) return true;
    return !isPrivateMultiaddr(a);
  });
  return {
    peer_id: String(peerId),
    network: NETWORK_ID,
    protocol,
    multiaddrs: publicAddrs.slice(0, 8),
    capabilities: (capabilities || []).slice(0, 16),
    reachability: String(reachability).slice(0, 32),
    registered_at: now,
    expires_at: now + ttlMs,
    signature: null, // filled by signPeerRecord
  };
}

function signPeerRecord(record, signFn) {
  if (typeof signFn !== 'function') return record;
  const payload = canonicalPayload(record);
  try {
    const sig = signFn(payload);
    return { ...record, signature: typeof sig === 'string' ? sig : Buffer.from(sig).toString('base64') };
  } catch {
    return record;
  }
}

function verifyPeerRecord(record, verifyFnOrOpts) {
  if (!record || typeof record !== 'object' || !record.peer_id) return { ok: false, reason: 'malformed' };
  if (record.network && record.network !== NETWORK_ID) return { ok: false, reason: 'wrong-network' };
  if (record.expires_at && Number(record.expires_at) < Date.now()) return { ok: false, reason: 'expired' };

  const customVerifyFn = typeof verifyFnOrOpts === 'function'
    ? verifyFnOrOpts
    : (verifyFnOrOpts && typeof verifyFnOrOpts.verifyFn === 'function' ? verifyFnOrOpts.verifyFn : null);
  const requireSignature = !!(verifyFnOrOpts && typeof verifyFnOrOpts === 'object' && verifyFnOrOpts.requireSignature);

  if (requireSignature && !record.signature) {
    return { ok: false, reason: 'missing-signature' };
  }
  if (record.signature) {
    const payload = canonicalPayload(record);
    try {
      if (customVerifyFn) {
        if (!customVerifyFn(payload, record.signature, record.peer_id)) {
          return { ok: false, reason: 'bad-signature' };
        }
      } else if (!verifyPeerIdSignature(record.peer_id, payload, record.signature)) {
        return { ok: false, reason: 'bad-signature' };
      }
    } catch {
      return { ok: false, reason: 'verify-error' };
    }
  }
  return { ok: true };
}

function canonicalPayload(record) {
  return JSON.stringify({
    peer_id: record.peer_id,
    network: record.network || NETWORK_ID,
    protocol: record.protocol,
    multiaddrs: record.multiaddrs || [],
    capabilities: record.capabilities || [],
    reachability: record.reachability,
    registered_at: record.registered_at,
    expires_at: record.expires_at,
  });
}

function isPrivateMultiaddr(ma) {
  try {
    const parsed = parseMultiaddr(String(ma || ''));
    checkDial(parsed, { allowPrivate: false });
    return false;
  } catch {
    // Fail closed: malformed, LAN, loopback, link-local and non-public endpoints
    // must never enter a public peer directory.
    return true;
  }
}

/**
 * In-memory + optional DB local registry of known CANNOI peer records.
 * Not a central authority — just a discovery cache.
 */

function hostPortKey(ma) {
  try {
    const parts = String(ma).split('/').filter(Boolean);
    let host = null, port = null;
    for (let i = 0; i < parts.length; i++) {
      if ((parts[i] === 'ip4' || parts[i] === 'dns4' || parts[i] === 'dns' || parts[i] === 'ip6') && parts[i + 1]) host = parts[i + 1];
      if (parts[i] === 'tcp' && parts[i + 1]) port = parts[i + 1];
    }
    return host && port ? host + ':' + port : null;
  } catch { return null; }
}
class PeerRegistry {
  constructor({ db = null, log = null } = {}) {
    this.db = db;
    this.log = log || { debug() {}, info() {}, warn() {} };
    this._mem = new Map();
  }

  put(record, verifyOpts) {
    const v = verifyPeerRecord(record, verifyOpts);
    if (!v.ok) return v;
    // host:port uniqueness — keep newest verified (or newest claim)
    const keys = new Set();
    for (const ma of (record.multiaddrs || [])) {
      const k = hostPortKey(ma);
      if (k) keys.add(k);
    }
    if (keys.size) {
      for (const [pid, existing] of [...this._mem.entries()]) {
        if (pid === record.peer_id) continue;
        const eKeys = (existing.multiaddrs || []).map(hostPortKey).filter(Boolean);
        if (eKeys.some((k) => keys.has(k))) {
          // prefer verified over unverified; else replace older
          if (record.verified || !existing.verified) {
            this._mem.delete(pid);
            if (this.db) {
              try { this.db.run('DELETE FROM p2p_peer_registry WHERE peer_id=?', pid); } catch { /* ignore */ }
            }
          } else {
            return { ok: false, reason: 'host_port_conflict' };
          }
        }
      }
    }
    this._mem.set(record.peer_id, { ...record, cached_at: Date.now() });
    if (this.db) {
      try {
        this.db.run(
          `INSERT INTO p2p_peer_registry(peer_id, record, expires_at, updated_at)
           VALUES(?,?,?,?)
           ON CONFLICT(peer_id) DO UPDATE SET record=excluded.record, expires_at=excluded.expires_at, updated_at=excluded.updated_at`,
          record.peer_id, JSON.stringify(record), record.expires_at || 0, Date.now()
        );
      } catch (e) {
        this.log.debug('registry put: ' + (e && e.message));
      }
    }
    return { ok: true };
  }

  get(peerId) {
    const m = this._mem.get(peerId);
    if (m && (!m.expires_at || m.expires_at > Date.now())) return m;
    if (this.db) {
      try {
        const row = this.db.get('SELECT record FROM p2p_peer_registry WHERE peer_id=? AND (expires_at=0 OR expires_at>?)', peerId, Date.now());
        if (row) return JSON.parse(row.record);
      } catch { /* ignore */ }
    }
    return null;
  }

  list(limit = 100) {
    const now = Date.now();
    const out = [];
    for (const r of this._mem.values()) {
      if (!r.expires_at || r.expires_at > now) out.push(r);
    }
    if (this.db && out.length < limit) {
      try {
        const rows = this.db.all(
          'SELECT record FROM p2p_peer_registry WHERE expires_at=0 OR expires_at>? ORDER BY updated_at DESC LIMIT ?',
          now, limit
        );
        for (const row of rows) {
          try {
            const r = JSON.parse(row.record);
            if (!out.find((x) => x.peer_id === r.peer_id)) out.push(r);
          } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }
    return out.slice(0, limit);
  }

  size() { return this.list(1000).length; }
}

module.exports = { hostPortKey, 
  createPeerRecord,
  signPeerRecord,
  verifyPeerRecord,
  PeerRegistry,
  isPrivateMultiaddr,
  canonicalPayload,
  peerIdFromEd25519RawPub,
  extractEd25519PubFromPeerId,
  verifyPeerIdSignature,
};
