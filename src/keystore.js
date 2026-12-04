'use strict';
// Cryptographic identity: Ed25519 keys (node:crypto / OpenSSL). Private keys never leave this module
// except through exportKey() which re-encrypts them under a caller-supplied export passphrase.
//
// Account ID format "hub1": 'hub1_' + base32lower(SHA-256(raw 32-byte Ed25519 public key))  (52 chars).
// The ID is bound to the key, so it does not change when the network endpoint (IP/URL) changes.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { base32, b64u, fromB64u, sha256 } = require('./util');

const ACCOUNT_RE = /^hub1_[a-z2-7]{52}$/;
const SIG_DOMAIN = Buffer.from('hub-sig-v1\0');

function rawPubFromKeyObject(pub) { return fromB64u(pub.export({ format: 'jwk' }).x); }
function accountIdFromPub(rawPub) { return 'hub1_' + base32(sha256(rawPub)); }
function publicKeyObject(pubB64u) {
  const raw = fromB64u(pubB64u);
  if (raw.length !== 32) throw new Error('bad public key length');
  return crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: b64u(raw) }, format: 'jwk' });
}
/** Verify `sig` over `msg` with domain separation. Returns boolean, never throws. */
function verify(pubB64u, domain, msg, sigB64u) {
  try {
    const sig = fromB64u(sigB64u);
    if (sig.length !== 64) return false;
    return crypto.verify(null, Buffer.concat([Buffer.from(domain + '\0'), Buffer.from(msg)]), publicKeyObject(pubB64u), sig);
  } catch { return false; }
}
const isAccountId = (s) => typeof s === 'string' && ACCOUNT_RE.test(s);

function aesEncrypt(key, plaintext, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return { iv: b64u(iv), tag: b64u(c.getAuthTag()), ct: b64u(ct) };
}
function aesDecrypt(key, enc, aad) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, fromB64u(enc.iv));
  d.setAAD(Buffer.from(aad)); d.setAuthTag(fromB64u(enc.tag));
  return Buffer.concat([d.update(fromB64u(enc.ct)), d.final()]);
}
const scrypt = (pass, salt, n = 16384) => crypto.scryptSync(pass, salt, 32, { N: n, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });

class Keystore {
  /**
   * @param {string} dir directory for keystore.json (+ master.key when no passphrase is configured)
   * @param {string} passphrase optional HUB_KEY_PASSPHRASE; if set the key-encryption key is derived from it
   */
  constructor(dir, passphrase = '') {
    this.dir = dir; this.file = path.join(dir, 'keystore.json');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
    this.data = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : { version: 1, mode: passphrase ? 'passphrase' : 'file', salt: b64u(crypto.randomBytes(16)), keys: {} };
    const mode = passphrase ? 'passphrase' : 'file';
    if (this.data.mode !== mode) throw new Error(`Keystore was created in "${this.data.mode}" mode; HUB_KEY_PASSPHRASE ${passphrase ? 'is set' : 'is not set'} now. Restore the previous setting.`);
    this.kek = passphrase ? scrypt(passphrase, fromB64u(this.data.salt)) : this._masterKey();
    this.cache = new Map();
    // fail fast on a wrong passphrase / corrupted master key
    const first = Object.keys(this.data.keys)[0];
    if (first) { try { this._priv(first); } catch { throw new Error('Cannot decrypt keystore: wrong HUB_KEY_PASSPHRASE or corrupted master key'); } }
    this._save();
  }
  _masterKey() {
    const f = path.join(this.dir, 'master.key');
    if (fs.existsSync(f)) return Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'base64url');
    const k = crypto.randomBytes(32);
    fs.writeFileSync(f, b64u(k), { mode: 0o600 });
    return k;
  }
  _save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  _priv(accountId) {
    let k = this.cache.get(accountId);
    if (k) return k;
    const e = this.data.keys[accountId];
    if (!e) throw new Error('unknown local key');
    k = crypto.createPrivateKey({ key: aesDecrypt(this.kek, e.enc, accountId), format: 'der', type: 'pkcs8' });
    this.cache.set(accountId, k);
    return k;
  }
  has(accountId) { return !!this.data.keys[accountId]; }
  list() { return Object.keys(this.data.keys); }
  publicKey(accountId) { return this.data.keys[accountId]?.pub; }
  _store(privKeyObj) {
    const pubRaw = rawPubFromKeyObject(crypto.createPublicKey(privKeyObj));
    const accountId = accountIdFromPub(pubRaw);
    if (this.data.keys[accountId]) throw new Error('key already present');
    const der = privKeyObj.export({ format: 'der', type: 'pkcs8' });
    this.data.keys[accountId] = { pub: b64u(pubRaw), created_at: Date.now(), enc: aesEncrypt(this.kek, der, accountId) };
    this._save();
    return { accountId, pub: b64u(pubRaw) };
  }
  generate() { return this._store(crypto.generateKeyPairSync('ed25519').privateKey); }
  sign(accountId, domain, msg) {
    return b64u(crypto.sign(null, Buffer.concat([Buffer.from(domain + '\0'), Buffer.from(msg)]), this._priv(accountId)));
  }
  /**
   * Read the private keys of a backup's `keys/` folder WITHOUT touching this keystore. The backup is decrypted with its own
   * key-encryption material (its master.key, or HUB_KEY_PASSPHRASE for passphrase-mode keystores).
   * Never throws: problems are reported in `error` so a restore can still bring back posts and profile.
   * @returns {{ keys: {accountId:string, pub:string, der:Buffer}[], error: string|null }}
   */
  static readBackup(dir, passphrase = '') {
    const out = { keys: [], error: null };
    const file = path.join(dir, 'keystore.json');
    if (!fs.existsSync(file)) return out;
    let data;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { out.error = 'keystore_unreadable'; return out; }
    if (!data || typeof data.keys !== 'object' || !data.keys) { out.error = 'keystore_unreadable'; return out; }
    let kek;
    try {
      if (data.mode === 'passphrase') {
        if (!passphrase) { out.error = 'passphrase_required'; return out; }
        kek = scrypt(passphrase, fromB64u(data.salt));
      } else {
        const mf = path.join(dir, 'master.key');
        if (!fs.existsSync(mf)) { out.error = 'master_key_missing'; return out; }
        kek = Buffer.from(fs.readFileSync(mf, 'utf8').trim(), 'base64url');
      }
    } catch { out.error = 'keystore_unreadable'; return out; }
    for (const [accountId, e] of Object.entries(data.keys)) {
      try {
        if (!isAccountId(accountId) || !e || !e.enc) continue;
        const der = aesDecrypt(kek, e.enc, accountId);
        const priv = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
        const pubRaw = rawPubFromKeyObject(crypto.createPublicKey(priv));
        if (accountIdFromPub(pubRaw) !== accountId) continue; // key does not belong to its label: never adopt
        out.keys.push({ accountId, pub: b64u(pubRaw), der });
      } catch { out.error = out.error || 'key_decrypt_failed'; }
    }
    return out;
  }
  /** Re-encrypt keys read by readBackup() under THIS keystore's key-encryption key. Existing keys are never replaced. */
  adopt(list) {
    const adopted = []; const skipped = [];
    for (const k of list || []) {
      if (this.data.keys[k.accountId]) { skipped.push(k.accountId); continue; }
      this.data.keys[k.accountId] = { pub: k.pub, created_at: Date.now(), enc: aesEncrypt(this.kek, k.der, k.accountId) };
      adopted.push(k.accountId);
    }
    if (adopted.length) { this._save(); this.cache.clear(); }
    return { adopted, skipped };
  }
  /** Password-protected export of one private key (caller must have authenticated the owner first). */
  exportKey(accountId, exportPassphrase) {
    if (!exportPassphrase || exportPassphrase.length < 10) throw new Error('export passphrase must be at least 10 characters');
    const der = this._priv(accountId).export({ format: 'der', type: 'pkcs8' });
    const salt = crypto.randomBytes(16);
    const key = scrypt(exportPassphrase, salt);
    return { format: 'community-hub-key-export', version: 1, account_id: accountId, pub: this.data.keys[accountId].pub, salt: b64u(salt), kdf: 'scrypt-N16384-r8-p1', enc: aesEncrypt(key, der, accountId) };
  }
  importKey(blob, exportPassphrase) {
    if (!blob || blob.format !== 'community-hub-key-export' || blob.version !== 1 || !isAccountId(blob.account_id)) throw new Error('unsupported key export');
    let der;
    try { der = aesDecrypt(scrypt(exportPassphrase, fromB64u(blob.salt)), blob.enc, blob.account_id); } catch { throw new Error('wrong export passphrase or corrupted file'); }
    const priv = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    const res = this._store(priv);
    if (res.accountId !== blob.account_id) { delete this.data.keys[res.accountId]; this._save(); throw new Error('key export does not match its account id'); }
    return res;
  }

  // ---------- E2EE Direct Messaging (X25519 ECDH + HKDF-SHA256 + AES-256-GCM) ----------
  ensureEncKey(accountId) {
    if (!this.data.enc_keys) this.data.enc_keys = {};
    if (this.data.enc_keys[accountId]) return this.data.enc_keys[accountId].pub;
    if (!this.has(accountId)) throw new Error('unknown local account');
    const kp = crypto.generateKeyPairSync('x25519');
    const pubRaw = fromB64u(kp.publicKey.export({ format: 'jwk' }).x);
    const der = kp.privateKey.export({ format: 'der', type: 'pkcs8' });
    this.data.enc_keys[accountId] = { pub: b64u(pubRaw), created_at: Date.now(), enc: aesEncrypt(this.kek, der, 'dm:' + accountId) };
    this._save();
    return this.data.enc_keys[accountId].pub;
  }
  encPublicKey(accountId) {
    return (this.data.enc_keys && this.data.enc_keys[accountId] && this.data.enc_keys[accountId].pub) || null;
  }
  _encPriv(accountId) {
    this.ensureEncKey(accountId);
    const e = this.data.enc_keys[accountId];
    return crypto.createPrivateKey({ key: aesDecrypt(this.kek, e.enc, 'dm:' + accountId), format: 'der', type: 'pkcs8' });
  }
  encryptDM(senderAccountId, recipientEncPubB64u, plaintext, aad = '') {
    const recipientRaw = fromB64u(recipientEncPubB64u);
    if (recipientRaw.length !== 32) throw new Error('invalid recipient encryption key');
    const recipientPub = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: b64u(recipientRaw) }, format: 'jwk' });
    const priv = this._encPriv(senderAccountId);
    const shared = crypto.diffieHellman({ privateKey: priv, publicKey: recipientPub });
    const salt = crypto.randomBytes(16);
    const sym = Buffer.from(crypto.hkdfSync('sha256', shared, salt, Buffer.from('cannoi-dm-v1'), 32));
    const enc = aesEncrypt(sym, Buffer.from(String(plaintext), 'utf8'), aad);
    return { v: 1, s: b64u(salt), ...enc, spub: this.encPublicKey(senderAccountId) };
  }
  decryptDM(recipientAccountId, senderEncPubB64u, box, aad = '') {
    const pubB64u = (box && box.spub) || senderEncPubB64u;
    const senderRaw = fromB64u(pubB64u);
    if (senderRaw.length !== 32) throw new Error('invalid sender encryption key');
    const senderPub = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: b64u(senderRaw) }, format: 'jwk' });
    const priv = this._encPriv(recipientAccountId);
    const shared = crypto.diffieHellman({ privateKey: priv, publicKey: senderPub });
    const salt = fromB64u(box.s);
    const sym = Buffer.from(crypto.hkdfSync('sha256', shared, salt, Buffer.from('cannoi-dm-v1'), 32));
    return aesDecrypt(sym, box, aad).toString('utf8');
  }

  // ---------- Local At-Rest AES-256-GCM Sealing ----------
  sealLocal(aad, value) {
    const str = typeof value === 'string' ? value : JSON.stringify(value);
    const enc = aesEncrypt(this.kek, Buffer.from(str, 'utf8'), String(aad));
    return JSON.stringify({ __dm_enc: 1, ...enc });
  }
  openLocal(aad, raw) {
    if (raw === null || raw === undefined) return '';
    const s = String(raw);
    if (s.startsWith('{"__dm_enc":1,')) {
      try {
        const obj = JSON.parse(s);
        if (obj && obj.__dm_enc === 1 && obj.iv && obj.tag && obj.ct) {
          return aesDecrypt(this.kek, obj, String(aad)).toString('utf8');
        }
      } catch {
        throw new Error('Cannot decrypt stored DM record');
      }
    }
    return s;
  }

  // ---------- X3DH Signed Prekey + Double Ratchet (dm-v2) ----------
  ensureSpkKey(accountId) {
    if (!this.data.spk_keys) this.data.spk_keys = {};
    if (this.data.spk_keys[accountId] && this.data.spk_keys[accountId].cur) {
      return this.data.spk_keys[accountId].cur.pub;
    }
    if (!this.has(accountId)) throw new Error('unknown local account');
    return this.rotateSpkKey(accountId);
  }
  spkPublicKey(accountId) {
    return (this.data.spk_keys && this.data.spk_keys[accountId] && this.data.spk_keys[accountId].cur && this.data.spk_keys[accountId].cur.pub) || null;
  }
  rotateSpkKey(accountId) {
    if (!this.has(accountId)) throw new Error('unknown local account');
    if (!this.data.spk_keys) this.data.spk_keys = {};
    const prev = this.data.spk_keys[accountId] ? this.data.spk_keys[accountId].cur : null;
    const kp = crypto.generateKeyPairSync('x25519');
    const pubRaw = fromB64u(kp.publicKey.export({ format: 'jwk' }).x);
    const der = kp.privateKey.export({ format: 'der', type: 'pkcs8' });
    const cur = { pub: b64u(pubRaw), created_at: Date.now(), enc: aesEncrypt(this.kek, der, 'dm-spk:' + accountId) };
    this.data.spk_keys[accountId] = { cur, prev: prev || null };
    this._save();
    return cur.pub;
  }
  _spkEntry(accountId, expectedPub = null) {
    this.ensureSpkKey(accountId);
    const slot = this.data.spk_keys[accountId];
    if (!expectedPub || (slot.cur && slot.cur.pub === expectedPub)) {
      return {
        pub: slot.cur.pub,
        priv: crypto.createPrivateKey({ key: aesDecrypt(this.kek, slot.cur.enc, 'dm-spk:' + accountId), format: 'der', type: 'pkcs8' }),
      };
    }
    if (slot.prev && slot.prev.pub === expectedPub) {
      return {
        pub: slot.prev.pub,
        priv: crypto.createPrivateKey({ key: aesDecrypt(this.kek, slot.prev.enc, 'dm-spk:' + accountId), format: 'der', type: 'pkcs8' }),
      };
    }
    return null;
  }

  _x25519Pair() {
    const kp = crypto.generateKeyPairSync('x25519');
    const pubRaw = fromB64u(kp.publicKey.export({ format: 'jwk' }).x);
    const der = kp.privateKey.export({ format: 'der', type: 'pkcs8' });
    return { pub: b64u(pubRaw), priv: b64u(der) };
  }
  _x25519Pub(pubB64u) {
    const raw = fromB64u(pubB64u);
    if (raw.length !== 32) throw new Error('invalid X25519 public key');
    return crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: b64u(raw) }, format: 'jwk' });
  }
  _x25519PrivFromDer(privOrDer) {
    if (typeof privOrDer === 'string') {
      return crypto.createPrivateKey({ key: fromB64u(privOrDer), format: 'der', type: 'pkcs8' });
    }
    return privOrDer;
  }
  _dh(privOrDer, pubB64u) {
    return crypto.diffieHellman({
      privateKey: this._x25519PrivFromDer(privOrDer),
      publicKey: this._x25519Pub(pubB64u),
    });
  }
  _kdfRk(rkB64u, dhOut) {
    const okm = Buffer.from(crypto.hkdfSync('sha256', dhOut, fromB64u(rkB64u), Buffer.from('cannoi-dr-rk-v2'), 64));
    return { rk: b64u(okm.subarray(0, 32)), ck: b64u(okm.subarray(32, 64)) };
  }
  _kdfCk(ckB64u) {
    const ck = fromB64u(ckB64u);
    const mk = crypto.createHmac('sha256', ck).update(Buffer.from([0x01])).digest();
    const nextCk = crypto.createHmac('sha256', ck).update(Buffer.from([0x02])).digest();
    return { mk, nextCk: b64u(nextCk) };
  }
  _skipKeys(state, until) {
    const nr = state.nr || 0;
    if (!state.recv_chain) return;
    if (until - nr > 100) throw new Error('Too many skipped DM messages');
    if (!state.skipped || typeof state.skipped !== 'object') state.skipped = {};
    while (state.nr < until) {
      const { mk, nextCk } = this._kdfCk(state.recv_chain);
      state.skipped[`${state.remote_ratchet_pub}:${state.nr}`] = b64u(mk);
      state.recv_chain = nextCk;
      state.nr += 1;
    }
    const keys = Object.keys(state.skipped);
    if (keys.length > 200) {
      for (const k of keys.slice(0, keys.length - 200)) delete state.skipped[k];
    }
  }
  _dhRatchetStep(state, remoteRpub) {
    const dhIn = this._dh(state.local_ratchet_priv, remoteRpub);
    const stepIn = this._kdfRk(state.root_key, dhIn);
    state.root_key = stepIn.rk;
    state.recv_chain = stepIn.ck;
    state.remote_ratchet_pub = remoteRpub;
    state.pn = state.ns || 0;
    state.ns = 0;
    state.nr = 0;
    // Generate fresh ephemeral ratchet keypair; previous private key is dropped immediately
    const fresh = this._x25519Pair();
    const dhOut = this._dh(fresh.priv, remoteRpub);
    const stepOut = this._kdfRk(state.root_key, dhOut);
    state.root_key = stepOut.rk;
    state.send_chain = stepOut.ck;
    state.local_ratchet_priv = fresh.priv;
    state.local_ratchet_pub = fresh.pub;
  }

  initDmV2Session(senderAccountId, recipientAccountId, recipientDmPub, recipientSpkPub = null) {
    const ikSenderPriv = this._encPriv(senderAccountId);
    const ikSenderPub = this.ensureEncKey(senderAccountId);
    const ek = this._x25519Pair(); // ephemeral private key is NOT persisted
    const pairTag = [senderAccountId, recipientAccountId].sort().join('|');

    let dhConcat;
    let initRemoteRatchetPub;
    if (recipientSpkPub) {
      const dh1 = this._dh(ikSenderPriv, recipientSpkPub);
      const dh2 = this._dh(ek.priv, recipientDmPub);
      const dh3 = this._dh(ek.priv, recipientSpkPub);
      dhConcat = Buffer.concat([dh1, dh2, dh3]);
      initRemoteRatchetPub = recipientSpkPub;
    } else {
      const dh1 = this._dh(ikSenderPriv, recipientDmPub);
      const dh2 = this._dh(ek.priv, recipientDmPub);
      dhConcat = Buffer.concat([dh1, dh2]);
      initRemoteRatchetPub = recipientDmPub;
    }

    const sk = Buffer.from(crypto.hkdfSync('sha256', dhConcat, Buffer.alloc(32, 0), Buffer.from('cannoi-x3dh-v2|' + pairTag), 32));
    const localRatchet = this._x25519Pair();
    const dhInit = this._dh(localRatchet.priv, initRemoteRatchetPub);
    const step = this._kdfRk(b64u(sk), dhInit);
    const initMeta = {
      ik_pub: ikSenderPub,
      ek_pub: ek.pub,
      ...(recipientSpkPub ? { spk_pub: recipientSpkPub } : {}),
    };
    return {
      v: 2,
      root_key: step.rk,
      send_chain: step.ck,
      recv_chain: null,
      local_ratchet_pub: localRatchet.pub,
      local_ratchet_priv: localRatchet.priv,
      remote_ratchet_pub: initRemoteRatchetPub,
      ns: 0,
      nr: 0,
      pn: 0,
      has_recv: false,
      init_meta: initMeta,
      skipped: {},
    };
  }

  acceptDmV2Session(recipientAccountId, senderAccountId, initMeta) {
    if (!initMeta || !initMeta.ik_pub || !initMeta.ek_pub) {
      throw new Error('Missing X3DH handshake parameters');
    }
    const ikRcptPriv = this._encPriv(recipientAccountId);
    const pairTag = [senderAccountId, recipientAccountId].sort().join('|');

    let dhConcat;
    let initLocalPub;
    let initLocalPrivDer;
    if (initMeta.spk_pub) {
      const spk = this._spkEntry(recipientAccountId, initMeta.spk_pub);
      if (!spk) throw new Error('Unknown or expired recipient signed prekey');
      const dh1 = this._dh(spk.priv, initMeta.ik_pub);
      const dh2 = this._dh(ikRcptPriv, initMeta.ek_pub);
      const dh3 = this._dh(spk.priv, initMeta.ek_pub);
      dhConcat = Buffer.concat([dh1, dh2, dh3]);
      initLocalPub = spk.pub;
      initLocalPrivDer = b64u(spk.priv.export({ format: 'der', type: 'pkcs8' }));
    } else {
      const dh1 = this._dh(ikRcptPriv, initMeta.ik_pub);
      const dh2 = this._dh(ikRcptPriv, initMeta.ek_pub);
      dhConcat = Buffer.concat([dh1, dh2]);
      initLocalPub = this.ensureEncKey(recipientAccountId);
      initLocalPrivDer = b64u(ikRcptPriv.export({ format: 'der', type: 'pkcs8' }));
    }

    const sk = Buffer.from(crypto.hkdfSync('sha256', dhConcat, Buffer.alloc(32, 0), Buffer.from('cannoi-x3dh-v2|' + pairTag), 32));
    return {
      v: 2,
      root_key: b64u(sk),
      send_chain: null,
      recv_chain: null,
      local_ratchet_pub: initLocalPub,
      local_ratchet_priv: initLocalPrivDer,
      remote_ratchet_pub: null,
      ns: 0,
      nr: 0,
      pn: 0,
      has_recv: false,
      init_meta: null,
      skipped: {},
    };
  }

  ratchetEncrypt(state, plaintext, aad = '') {
    if (!state || !state.send_chain || !state.local_ratchet_pub) {
      throw new Error('DM v2 send session not initialized');
    }
    const { mk, nextCk } = this._kdfCk(state.send_chain);
    state.send_chain = nextCk;
    const h = {
      rpub: state.local_ratchet_pub,
      n: state.ns || 0,
      pn: state.pn || 0,
      ...(!state.has_recv && state.init_meta ? { init: state.init_meta } : {}),
    };
    state.ns = (state.ns || 0) + 1;
    const fullAad = `${aad}|${h.rpub}|${h.n}|${h.pn}`;
    const enc = aesEncrypt(mk, Buffer.from(String(plaintext), 'utf8'), fullAad);
    return { v: 2, h, ...enc };
  }

  ratchetDecrypt(state, box, aad = '') {
    if (!state || !box || box.v !== 2 || !box.h || !box.h.rpub) {
      throw new Error('Invalid DM v2 ciphertext');
    }
    const h = box.h;
    const fullAad = `${aad}|${h.rpub}|${h.n}|${h.pn}`;
    const skipKey = `${h.rpub}:${h.n}`;
    if (state.skipped && state.skipped[skipKey]) {
      const mk = fromB64u(state.skipped[skipKey]);
      delete state.skipped[skipKey];
      state.has_recv = true;
      return aesDecrypt(mk, box, fullAad).toString('utf8');
    }
    if (h.rpub !== state.remote_ratchet_pub) {
      if (state.recv_chain) this._skipKeys(state, Number(h.pn) || 0);
      this._dhRatchetStep(state, h.rpub);
    }
    this._skipKeys(state, Number(h.n) || 0);
    const { mk, nextCk } = this._kdfCk(state.recv_chain);
    state.recv_chain = nextCk;
    state.nr = (state.nr || 0) + 1;
    state.has_recv = true;
    state.init_meta = null;
    return aesDecrypt(mk, box, fullAad).toString('utf8');
  }
}

module.exports = { Keystore, accountIdFromPub, isAccountId, verify, publicKeyObject, ACCOUNT_RE };
