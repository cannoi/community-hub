'use strict';
// End-to-End Encrypted Direct Messaging service:
//  - Confidentiality & Forward Secrecy (v2): X3DH + Double Ratchet (X25519 + HKDF-SHA256 + HMAC-SHA256 + AES-256-GCM)
//  - Legacy Read Compatibility (v1): X25519 ECDH + HKDF-SHA256 + AES-256-GCM
//  - Authenticity: Ed25519 signature over sender/recipient/msg_id/ciphertext
//  - At-Rest Storage: direct_messages.content & dm_sessions sealed with Keystore AES-256-GCM KEK
//  - Transport: Same-Hub direct delivery OR P2P /cannoi/msg/1.0.0 + HTTP /federation/v1/dm fallback
const crypto = require('crypto');
const { HttpError, sha256hex, fromB64u } = require('./util');
const { isAccountId, accountIdFromPub, verify } = require('./keystore');
const { toIso } = require('./social');

const DM_ENVELOPE_TAG = '__hub_dm';

function decodeDmContent(raw) {
  const s = raw === null || raw === undefined ? '' : String(raw);
  if (s.startsWith('{')) {
    try {
      const obj = JSON.parse(s);
      if (obj && obj[DM_ENVELOPE_TAG] === 1) {
        return {
          text: obj.text ? String(obj.text) : '',
          attachments: Array.isArray(obj.attachments) ? obj.attachments : [],
        };
      }
    } catch { /* normal text */ }
  }
  return { text: s, attachments: [] };
}

class DirectMessages {
  constructor(hub) {
    this.hub = hub;
    this.db = hub.db;
    this.ks = hub.ks;
    this.cfg = hub.cfg;
    this.bus = hub.bus;
    this.log = hub.log;
    this._spkCache = new Map();
  }

  ensureUserDmKey(user) {
    if (!user || !user.account_id || !this.ks.has(user.account_id)) return null;
    try {
      const pub = this.ks.ensureEncKey(user.account_id);
      if (typeof this.ks.ensureSpkKey === 'function') this.ks.ensureSpkKey(user.account_id);
      if (pub && user.dm_pub !== pub) {
        this.db.run('UPDATE users SET dm_pub=? WHERE id=?', pub, user.id);
        user.dm_pub = pub;
      }
      return pub;
    } catch {
      return null;
    }
  }

  _canDM(sender, targetAcct) {
    if (!sender || !sender.account_id) throw new HttpError(403, 'E_NO_KEY', 'Account key required');
    if (!isAccountId(targetAcct)) throw new HttpError(400, 'E_INVALID', 'Invalid account id');
    if (targetAcct === sender.account_id) throw new HttpError(400, 'E_INVALID', 'Cannot message yourself');
    if (this.db.get('SELECT 1 x FROM blocks WHERE user_id=? AND account_id=?', sender.id, targetAcct)) {
      throw new HttpError(403, 'E_BLOCKED', 'You blocked this account');
    }
  }

  _p2pPeerIdFor(peer, targetAcct) {
    try {
      const rows = this.db.all('SELECT peer_id, record FROM p2p_peer_registry WHERE expires_at > ? LIMIT 100', Date.now());
      const ep = peer && peer.endpoint ? String(peer.endpoint).replace(/\/+$/, '') : '';
      for (const r of rows) {
        if (!r || !r.peer_id || /^hub1_/.test(r.peer_id)) continue;
        try {
          const rec = JSON.parse(r.record || '{}');
          const recEp = rec.http_endpoint || rec.endpoint || '';
          if ((targetAcct && rec.account_id === targetAcct) ||
              (peer && peer.account_id && rec.account_id === peer.account_id) ||
              (ep && recEp && String(recEp).replace(/\/+$/, '') === ep)) {
            return r.peer_id;
          }
        } catch { /* ignore malformed row */ }
      }
    } catch { /* table optional */ }
    return null;
  }

  _loadSession(userId, peerAcct) {
    const row = this.db.get('SELECT * FROM dm_sessions WHERE user_id=? AND peer_account_id=?', userId, peerAcct);
    if (!row || !row.state_enc) return null;
    try {
      const json = this.ks.openLocal(`dm-sess:${userId}:${peerAcct}`, row.state_enc);
      const state = JSON.parse(json);
      return { state, peer_identity_dm_pub: row.peer_identity_dm_pub || null };
    } catch {
      return null;
    }
  }

  _saveSession(userId, peerAcct, state, peerDmPub = null) {
    const sealed = this.ks.sealLocal(`dm-sess:${userId}:${peerAcct}`, JSON.stringify(state));
    this.db.run(
      `INSERT INTO dm_sessions(user_id, peer_account_id, version, state_enc, peer_identity_dm_pub, updated_at)
       VALUES(?,?,2,?,?,?)
       ON CONFLICT(user_id, peer_account_id) DO UPDATE SET
         version=excluded.version,
         state_enc=excluded.state_enc,
         peer_identity_dm_pub=COALESCE(excluded.peer_identity_dm_pub, dm_sessions.peer_identity_dm_pub),
         updated_at=excluded.updated_at`,
      userId, peerAcct, sealed, peerDmPub || null, Date.now()
    );
  }

  async _resolveRecipientKey(acct, { refresh = false } = {}) {
    const u = this.db.get('SELECT id, username, display_name, account_id, pubkey, dm_pub, status FROM users WHERE account_id=?', acct);
    if (u && u.status === 'local' && this.ks.has(u.account_id)) {
      const dmPub = this.ensureUserDmKey(u);
      const spkPub = this.ks.ensureSpkKey(u.account_id);
      return { user: u, dm_pub: dmPub, spk_pub: spkPub, local: true };
    }
    const cachedSpk = this._spkCache.get(acct);
    if (u && u.dm_pub && !refresh && cachedSpk && cachedSpk.expiresAt > Date.now()) {
      return { user: u, dm_pub: u.dm_pub, spk_pub: cachedSpk.spk_pub, local: false };
    }
    if (u && u.dm_pub && !refresh && !this.hub.peers?.transport) {
      return { user: u, dm_pub: u.dm_pub, spk_pub: null, local: false };
    }

    const peers = this.hub.peers;
    let peer = peers && peers.byAccount ? peers.byAccount(acct) : null;
    if ((!peer || !peer.endpoint) && this.hub.remote && typeof this.hub.remote._resolvePeer === 'function') {
      try { peer = await this.hub.remote._resolvePeer(acct); } catch { /* ignore */ }
    }
    const candidates = [];
    const seenEp = new Set();
    const addCand = (p) => {
      if (!p || !p.endpoint || p.state === 'blocked' || seenEp.has(p.endpoint)) return;
      seenEp.add(p.endpoint);
      candidates.push(p);
    };
    addCand(peer);
    if (peers && typeof peers.list === 'function') {
      const allPeers = peers.list()
        .filter((p) => p && p.endpoint && p.state !== 'blocked' && p.last_ok)
        .sort((a, b) => (b.last_ok || 0) - (a.last_ok || 0))
        .slice(0, 5);
      for (const p of allPeers) addCand(p);
    }
    if (peers && peers.transport) {
      for (const cand of candidates) {
        try {
          const res = await peers.transport.request(cand.endpoint, { method: 'GET', path: '/federation/v1/dm-key/' + acct }, 16384);
          if (res.status === 200) {
            const j = JSON.parse(res.body.toString('utf8'));
            const ts = Number(j && j.dm_key_ts);
            let pubMatches = false;
            try {
              pubMatches = !!(j && j.account_pub && accountIdFromPub(fromB64u(j.account_pub)) === acct);
            } catch { pubMatches = false; }
            const sigOk = !!(
              pubMatches &&
              j.dm_pub &&
              typeof j.dm_pub === 'string' &&
              j.dm_key_sig &&
              Number.isFinite(ts) &&
              Math.abs(Date.now() - ts) <= 24 * 3600 * 1000 &&
              verify(j.account_pub, 'dm-key-v1', `${acct}|${j.dm_pub}|${j.dm_key_ts}`, j.dm_key_sig)
            );
            if (sigOk) {
              let spkPub = null;
              if (j.spk_pub && typeof j.spk_pub === 'string' && j.spk_sig &&
                  verify(j.account_pub, 'dm-spk-v2', `${acct}|${j.dm_pub}|${j.spk_pub}|${j.dm_key_ts}`, j.spk_sig)) {
                spkPub = j.spk_pub;
                this._spkCache.set(acct, { spk_pub: spkPub, expiresAt: Date.now() + 10 * 60 * 1000 });
              }
              if (u) {
                this.db.run('UPDATE users SET pubkey=COALESCE(NULLIF(pubkey,\'\'),?), dm_pub=? WHERE id=?', j.account_pub, j.dm_pub, u.id);
                u.dm_pub = j.dm_pub;
                if (!u.pubkey) u.pubkey = j.account_pub;
              }
              return { user: u || null, dm_pub: j.dm_pub, spk_pub: spkPub, peer: cand, local: false };
            }
          }
        } catch { /* try next candidate */ }
      }
    }
    return { user: u || null, dm_pub: (u && u.dm_pub) || null, spk_pub: (cachedSpk && cachedSpk.spk_pub) || null, peer, local: false };
  }

  _grantDmMediaAccess(hashes, accounts) {
    if (!Array.isArray(hashes) || !hashes.length) return;
    const now = Date.now();
    const accts = [...new Set((accounts || []).filter(Boolean))];
    for (const h of hashes) {
      if (!/^[0-9a-f]{64}$/.test(String(h))) continue;
      for (const acct of accts) {
        try {
          this.db.run(
            'INSERT OR IGNORE INTO dm_media_grants(media_hash, account_id, granted_at) VALUES(?,?,?)',
            h, acct, now
          );
        } catch { /* ignore */ }
      }
    }
  }

  _hydrateAttachments(atts, viewer) {
    if (!Array.isArray(atts) || !atts.length) return [];
    return atts.map((a) => {
      if (!a || !a.hash) return null;
      const m = this.hub.media ? this.hub.media.meta(a.hash) : null;
      const signed = this.hub.social && this.hub.social._signedMediaUrl ? this.hub.social._signedMediaUrl(a.hash, viewer) : undefined;
      return {
        hash: a.hash,
        name: a.name || (m && m.name) || 'file',
        mime: a.mime || (m && m.mime) || 'application/octet-stream',
        size: Number(a.size || (m && m.size) || 0),
        kind: (m && m.kind) || a.kind || ((a.mime || '').split('/')[0]) || 'document',
        url: `/media/${a.hash}`,
        ...(signed ? { signed_url: signed } : {}),
        available: this.hub.media ? this.hub.media.exists(a.hash) : true,
      };
    }).filter(Boolean);
  }

  async send(sender, { recipient, content, attachments }) {
    const text = String(content || '').replace(/\0/g, '').trim();
    const attHashes = Array.isArray(attachments) ? attachments.slice(0, 4).map(String).filter((x) => /^[0-9a-f]{64}$/.test(x)) : [];
    const ownedAtts = attHashes.length && this.hub.media ? this.hub.media.assertOwned(attHashes, sender.id) : [];
    if (!text && !ownedAtts.length) throw new HttpError(400, 'E_EMPTY', 'Message cannot be empty');
    if (text.length > 4000) throw new HttpError(400, 'E_TOO_LONG', 'Message too long');

    let targetAcct = String(recipient || '').trim();
    if (!isAccountId(targetAcct)) {
      const byName = this.db.get("SELECT account_id FROM users WHERE username=? COLLATE NOCASE AND status IN ('local','remote')", targetAcct.replace(/^@+/, ''));
      if (!byName || !byName.account_id) throw new HttpError(404, 'E_NOT_FOUND', 'Recipient not found');
      targetAcct = byName.account_id;
    }

    this._canDM(sender, targetAcct);
    const senderEncPub = this.ensureUserDmKey(sender);
    if (!senderEncPub) throw new HttpError(403, 'E_NO_KEY', 'No encryption key for sender');

    const info = await this._resolveRecipientKey(targetAcct);
    const now = Date.now();
    const msgId = crypto.randomBytes(16).toString('hex');

    if (!info.dm_pub) {
      throw new HttpError(409, 'E_DM_NO_KEY', 'Recipient has not published an encryption key yet');
    }

    const attPayload = ownedAtts.map((m) => ({ hash: m.hash, name: m.name, mime: m.mime, size: m.size, kind: m.kind }));
    if (attPayload.length) {
      this._grantDmMediaAccess(attPayload.map((a) => a.hash), [sender.account_id, targetAcct]);
    }
    const storedPlaintext = attPayload.length ? JSON.stringify({ [DM_ENVELOPE_TAG]: 1, text, attachments: attPayload }) : text;

    // Initialize or continue forward-secure dm-v2 Double Ratchet session
    let loaded = this._loadSession(sender.id, targetAcct);
    let session = loaded && loaded.state;
    if (!session || !session.send_chain || (loaded.peer_identity_dm_pub && loaded.peer_identity_dm_pub !== info.dm_pub)) {
      session = this.ks.initDmV2Session(sender.account_id, targetAcct, info.dm_pub, info.spk_pub || null);
    }

    const aad = `${sender.account_id}:${targetAcct}:${msgId}`;
    const box = this.ks.ratchetEncrypt(session, storedPlaintext, aad);
    this._saveSession(sender.id, targetAcct, session, info.dm_pub);

    const cipherJson = JSON.stringify(box);
    const envelope = {
      v: 2,
      msg_id: msgId,
      sender_account: sender.account_id,
      sender_pub: this.ks.publicKey(sender.account_id),
      sender_username: sender.username,
      sender_display_name: sender.display_name || null,
      recipient_account: targetAcct,
      box,
      created_at: now,
    };
    const signStr = `${envelope.v}|${envelope.msg_id}|${envelope.sender_account}|${envelope.recipient_account}|${sha256hex(cipherJson)}|${envelope.created_at}`;
    envelope.sig = this.ks.sign(sender.account_id, 'dm-v2', signStr);

    let status = 'queued';
    if (info.local && info.user) {
      // Deliver locally through the full dm-v2 receiver ratchet so both sides hold forward-secure state
      this.receiveEnvelope(envelope);
      status = 'delivered';
    } else {
      let delivered = false;
      const peers = this.hub.peers;
      let peer = info.peer || (peers && peers.byAccount ? peers.byAccount(targetAcct) : null);
      if ((!peer || !peer.endpoint) && this.hub.remote && typeof this.hub.remote._resolvePeer === 'function') {
        try { peer = await this.hub.remote._resolvePeer(targetAcct); } catch { /* ignore */ }
      }
      if (peer && peer.endpoint && peers && peers.call) {
        try {
          const r = await peers.call(peer, 'POST', '/federation/v1/dm', { body: { envelope } });
          if (r && r.delivered) { status = 'delivered'; delivered = true; }
          else if (r && r.ok) { status = 'sent'; delivered = true; }
        } catch { /* fallback to p2p outbox */ }
      }
      if (!delivered && this.hub.net && typeof this.hub.net.sendLocalMessage === 'function') {
        const p2pPeerId = this._p2pPeerIdFor(peer, targetAcct);
        if (p2pPeerId) {
          try {
            const res = await this.hub.net.sendLocalMessage(p2pPeerId, 'cannoi-dm-v2', envelope, { id: msgId });
            status = res && res.status === 'sent' ? 'delivered' : 'queued';
          } catch { /* keep queued */ }
        }
      }
    }

    const peerUser = info.user || this.db.get('SELECT username, display_name FROM users WHERE account_id=?', targetAcct);
    const sealedRow = this.ks.sealLocal(`dm-row:${sender.id}:${msgId}`, storedPlaintext);
    const ins = this.db.run(
      `INSERT INTO direct_messages(user_id,peer_account_id,peer_username,peer_display_name,msg_id,direction,ciphertext,content,created_at,read_at,status,encrypted,protocol_v)
       VALUES(?,?,?,?,?,'out',?,?,?,?,?,1,2)`,
      sender.id, targetAcct, peerUser ? peerUser.username : null, peerUser ? peerUser.display_name : null,
      msgId, cipherJson, sealedRow, now, now, status
    );

    this.bus.emit('local-publish');
    return {
      id: Number(ins.lastInsertRowid),
      msg_id: msgId,
      peer_account_id: targetAcct,
      direction: 'out',
      content: text,
      attachments: this._hydrateAttachments(attPayload, sender),
      created_at: toIso(now),
      status,
      encrypted: true,
      protocol_v: 2,
    };
  }

  receiveEnvelope(envelope) {
    if (!envelope || ![1, 2].includes(envelope.v) || !isAccountId(envelope.sender_account) || !isAccountId(envelope.recipient_account)) {
      throw new HttpError(400, 'E_INVALID', 'Invalid DM envelope');
    }
    const { v, msg_id, sender_account, sender_pub, recipient_account, box, created_at, sig } = envelope;
    if (!msg_id || typeof msg_id !== 'string' || !box || !sender_pub || !sig) throw new HttpError(400, 'E_INVALID', 'Incomplete DM envelope');
    const domain = v === 2 ? 'dm-v2' : 'dm-v1';
    const cipherJson = JSON.stringify(box);
    const signStr = `${v}|${msg_id}|${sender_account}|${recipient_account}|${sha256hex(cipherJson)}|${created_at}`;
    let senderMatches = false;
    try { senderMatches = accountIdFromPub(fromB64u(sender_pub)) === sender_account; } catch { senderMatches = false; }
    if (!senderMatches || !verify(sender_pub, domain, signStr, sig)) throw new HttpError(403, 'E_BAD_SIG', 'Invalid DM signature');

    const rcpt = this.db.get("SELECT id, account_id, dm_pub FROM users WHERE account_id=? AND status='local'", recipient_account);
    if (!rcpt || !this.ks.has(rcpt.account_id)) throw new HttpError(404, 'E_NOT_FOUND', 'Recipient not on this Hub');
    if (this.db.get('SELECT 1 x FROM blocks WHERE user_id=? AND account_id=?', rcpt.id, sender_account)) {
      throw new HttpError(403, 'E_BLOCKED', 'Sender blocked');
    }

    const dup = this.db.get('SELECT id FROM direct_messages WHERE user_id=? AND msg_id=?', rcpt.id, msg_id);
    if (dup) return { ok: true, delivered: true, duplicate: true };

    const aad = `${sender_account}:${recipient_account}:${msg_id}`;
    let plain;
    if (v === 2) {
      let loaded = this._loadSession(rcpt.id, sender_account);
      let session = loaded && loaded.state;
      let senderDmPub = (box.h && box.h.init && box.h.init.ik_pub) || (loaded && loaded.peer_identity_dm_pub) || null;
      if (!session || (box.h && box.h.init && !session.has_recv && !session.remote_ratchet_pub)) {
        if (!box.h || !box.h.init) throw new HttpError(400, 'E_DM_SESSION', 'Missing DM v2 session initialization');
        session = this.ks.acceptDmV2Session(rcpt.account_id, sender_account, box.h.init);
        senderDmPub = box.h.init.ik_pub;
      }
      plain = this.ks.ratchetDecrypt(session, box, aad);
      this._saveSession(rcpt.id, sender_account, session, senderDmPub);
    } else {
      plain = this.ks.decryptDM(rcpt.account_id, box.spub, box, aad);
    }

    const decoded = decodeDmContent(plain);
    if (decoded.attachments.length) {
      this._grantDmMediaAccess(decoded.attachments.map((a) => a.hash), [sender_account, recipient_account]);
    }
    const sealedRow = this.ks.sealLocal(`dm-row:${rcpt.id}:${msg_id}`, plain);
    this.db.run(
      `INSERT INTO direct_messages(user_id,peer_account_id,peer_username,peer_display_name,msg_id,direction,ciphertext,content,created_at,status,encrypted,protocol_v)
       VALUES(?,?,?,?,?,'in',?,?,?, 'delivered', 1, ?)`,
      rcpt.id, sender_account, envelope.sender_username || null, envelope.sender_display_name || null,
      msg_id, cipherJson, sealedRow, Number(created_at) || Date.now(), v
    );
    if (this.hub.emitToUser) {
      try { this.hub.emitToUser(rcpt.id, 'dm', { from: sender_account, msg_id }); } catch { /* ignore */ }
    }
    this.bus.emit('local-publish');
    return { ok: true, delivered: true, protocol_v: v };
  }

  _unwrapRowContent(userId, msgId, rawContent) {
    try {
      return this.ks.openLocal(`dm-row:${userId}:${msgId}`, rawContent);
    } catch {
      return '';
    }
  }

  threads(user) {
    this.ensureUserDmKey(user);
    const rows = this.db.all(
      `SELECT m.*, u.username AS known_username, u.display_name AS known_display_name, u.avatar_media, u.dm_pub,
         (SELECT COUNT(*) FROM direct_messages u2 WHERE u2.user_id=m.user_id AND u2.peer_account_id=m.peer_account_id AND u2.direction='in' AND u2.read_at IS NULL) AS unread
       FROM direct_messages m
       LEFT JOIN users u ON u.account_id=m.peer_account_id
       WHERE m.id IN (
         SELECT MAX(id) FROM direct_messages WHERE user_id=? GROUP BY peer_account_id
       )
       ORDER BY m.created_at DESC, m.id DESC`,
      user.id
    );
    const contacts = this.db.all(
      `SELECT id, account_id, username, display_name, avatar_media, dm_pub, status
       FROM users
       WHERE account_id IS NOT NULL AND id <> ? AND status IN ('local','remote')
       ORDER BY (status='local') DESC, (dm_pub IS NOT NULL) DESC, username ASC LIMIT 50`,
      user.id
    ).map((c) => ({
      account_id: c.account_id,
      username: c.username,
      display_name: c.display_name || null,
      avatar_url: c.avatar_media ? `/media/${c.avatar_media}` : null,
      has_key: !!(c.dm_pub || (c.status === 'local' && this.ks.has(c.account_id))),
      status: c.status,
    }));
    const threads = rows.map((r) => {
      const dec = decodeDmContent(this._unwrapRowContent(user.id, r.msg_id, r.content));
      const preview = dec.text || (dec.attachments.length ? ('📎 ' + (dec.attachments[0].name || 'file')) : '');
      return {
        peer_account_id: r.peer_account_id,
        username: r.known_username || r.peer_username || ('r_' + r.peer_account_id.slice(5, 13)),
        display_name: r.known_display_name || r.peer_display_name || null,
        avatar_url: r.avatar_media ? `/media/${r.avatar_media}` : null,
        last_message: preview,
        last_direction: r.direction,
        last_status: r.status,
        last_at: toIso(r.created_at),
        unread: r.unread || 0,
        encrypted: !!r.encrypted,
        protocol_v: r.protocol_v || 1,
      };
    });
    const unreadTotal = rows.reduce((s, r) => s + (r.unread || 0), 0);
    return { threads, contacts, unread: unreadTotal };
  }

  async conversation(user, peerAccountOrHandle, limit = 80, opts = {}) {
    this.ensureUserDmKey(user);
    let targetAcct = String(peerAccountOrHandle || '').trim();
    let peerUser = null;
    if (isAccountId(targetAcct)) {
      peerUser = this.db.get('SELECT id, username, display_name, account_id, avatar_media, dm_pub, status FROM users WHERE account_id=?', targetAcct);
    } else {
      peerUser = this.db.get("SELECT id, username, display_name, account_id, avatar_media, dm_pub, status FROM users WHERE username=? COLLATE NOCASE AND status IN ('local','remote')", targetAcct.replace(/^@+/, ''));
      if (peerUser) targetAcct = peerUser.account_id;
    }
    if (!isAccountId(targetAcct)) throw new HttpError(404, 'E_NOT_FOUND', 'Conversation not found');
    let hasKey = !!(peerUser && (peerUser.dm_pub || (peerUser.status === 'local' && this.ks.has(targetAcct))));
    if (!hasKey || opts.refresh) {
      try {
        const keyInfo = await Promise.race([
          this._resolveRecipientKey(targetAcct, { refresh: !!opts.refresh }),
          new Promise((resolve) => setTimeout(() => resolve(null), 2500)),
        ]);
        if (keyInfo && keyInfo.dm_pub) hasKey = true;
        if (keyInfo && keyInfo.user && !peerUser) peerUser = keyInfo.user;
      } catch { /* best effort key probe */ }
    }
    const now = Date.now();
    this.db.run("UPDATE direct_messages SET read_at=? WHERE user_id=? AND peer_account_id=? AND direction='in' AND read_at IS NULL", now, user.id, targetAcct);
    const msgs = this.db.all(
      'SELECT id, msg_id, direction, content, created_at, read_at, status, encrypted, protocol_v FROM direct_messages WHERE user_id=? AND peer_account_id=? ORDER BY id DESC LIMIT ?',
      user.id, targetAcct, Math.min(200, Math.max(10, Number(limit) || 80))
    ).reverse().map((m) => {
      const dec = decodeDmContent(this._unwrapRowContent(user.id, m.msg_id, m.content));
      return {
        id: m.id, msg_id: m.msg_id, direction: m.direction, content: dec.text,
        attachments: this._hydrateAttachments(dec.attachments, user),
        created_at: toIso(m.created_at), read: !!m.read_at, status: m.status, encrypted: !!m.encrypted,
        protocol_v: m.protocol_v || 1,
      };
    });
    return {
      peer: {
        account_id: targetAcct,
        username: peerUser ? peerUser.username : ('r_' + targetAcct.slice(5, 13)),
        display_name: peerUser ? peerUser.display_name : null,
        avatar_url: peerUser && peerUser.avatar_media ? `/media/${peerUser.avatar_media}` : null,
        has_key: hasKey,
        status: peerUser ? peerUser.status : 'remote',
      },
      messages: msgs,
    };
  }
}

module.exports = { DirectMessages };
