'use strict';
// Peer registry, handshake, pull-based synchronisation with cursors, discovery, endpoint announcements,
// bounded retry (exponential backoff + jitter) and on-demand public media retrieval.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PROTOCOL, verifyHello, signRequest } = require('./protocol');
const { validateEndpoint } = require('./transport');
const { InterestFilter } = require('./interest');
const { resolvePublicUrl } = require('../net/public-url');
const { localHttpCandidates } = require('../net/same-host');
const { isAccountId } = require('../keystore');
const { sniff } = require('../media');

const STATES = ['bootstrap', 'trusted', 'discovered', 'blocked'];
function machineCodeOf(p) {
  if (p.account_id && /^hub1_/.test(p.account_id)) {
    const a = p.account_id.slice(5);
    return 'hub1_' + a.slice(0, 4) + '…' + a.slice(-4);
  }
  const ep = String(p.endpoint || '');
  let h = 0;
  for (let i = 0; i < ep.length; i++) h = ((h << 5) - h + ep.charCodeAt(i)) | 0;
  return 'mc_' + Math.abs(h).toString(36).toUpperCase().padStart(6, '0').slice(0, 6);
}


class PeerManager {
  constructor({ db, ledger, ks, cfg, log, transport, media, bus }) {
    Object.assign(this, { db, ledger, ks, cfg, log, transport, media, bus });
    this.inflight = new Set(); this.timer = null; this.running = false; this.stopped = false;
    this.mediaJobs = new Map(); this.lastPoke = new Map(); this.pokeTimer = null;
    this.interest = new InterestFilter({ db, cfg }); // which pulled/pushed events enter the ledger (see ./interest.js)
    this.remoteCache = null;                        // set by the hub: bounded discovery cache for everything else
  }

  /** Apply the interest policy to a batch from `peer` / inbox. Returns the events to ingest; the rest is cached or dropped. */
  filterIncoming(events) {
    const part = this.interest.partition(events);
    let cached = 0;
    if (part.cache.length && this.remoteCache) {
      try {
        const res = this.remoteCache.cacheEvents(part.cache);
        cached = (res && res.accepted) || 0;
      } catch (e) { this.log.debug('discovery cache: ' + (e.code || e.message)); }
    }
    return { keep: part.keep, skipped: part.cache.length + part.dropped, cached };
  }

  // ---------- self ----------
  self() {
    const u = this.db.get('SELECT account_id, display_name, username FROM users WHERE is_primary=1 AND account_id IS NOT NULL');
    if (!u) return null;
    const pub = resolvePublicUrl({ db: this.db, cfg: this.cfg });
    return { account: u.account_id, name: u.display_name || u.username, endpoint: pub.url || '' };
  }
  get enabled() { return this.cfg.federationEnabled && !!this.self(); }

  // ---------- registry ----------
  list() { return this.db.all('SELECT * FROM peers ORDER BY id'); }
  get(id) { return this.db.get('SELECT * FROM peers WHERE id=?', id); }
  byAccount(a) { return this.db.get('SELECT * FROM peers WHERE account_id=?', a); }
  /** Parse "hub1_xxx@https://host" or plain URL. */
  parseSpec(spec) {
    const m = /^(hub1_[a-z2-7]{52})@(.+)$/.exec(spec.trim());
    return m ? { pin: m[1], url: m[2] } : { pin: null, url: spec.trim() };
  }
  add(spec, { state = 'trusted', name = null } = {}) {
    const { pin, url } = this.parseSpec(spec);
    const endpoint = validateEndpoint(url, { allowPrivate: this.cfg.allowPrivatePeers });
    if (!STATES.includes(state)) throw Object.assign(new Error('bad_state'), { code: 'bad_state' });
    const self = this.self(); if (self && self.endpoint && new URL(self.endpoint).origin === endpoint) throw Object.assign(new Error('self'), { code: 'self' });
    const ex = this.db.get('SELECT * FROM peers WHERE endpoint=?', endpoint);
    if (ex) {
      if (state !== 'discovered' && ex.state === 'discovered') {
        const scUp = this.contentMode() === 'trusted' && !this.optedOut(ex.id) && ['trusted', 'bootstrap'].includes(state) ? 1 : ex.sync_content;
        this.db.run('UPDATE peers SET state=?, sync_content=?, next_retry_at=0 WHERE id=?', state, scUp, ex.id);
        this.interest.invalidate();
      }
      return this.get(ex.id);
    }
    if (this.db.get('SELECT COUNT(*) c FROM peers').c >= this.cfg.maxPeers) throw Object.assign(new Error('too_many_peers'), { code: 'too_many_peers' });
    if (pin && !isAccountId(pin)) throw Object.assign(new Error('bad_pin'), { code: 'bad_pin' });
    // an explicitly blocked account id is recorded immediately so it is refused even before any handshake
    const sc = this.contentMode() === 'trusted' && (state === 'trusted' || state === 'bootstrap') ? 1 : 0;
    const r = this.db.run('INSERT INTO peers(account_id,endpoint,pin,state,name,created_at,sync_content) VALUES(?,?,?,?,?,?,?)', state === 'blocked' && pin ? pin : null, endpoint, pin, state, name, Date.now(), sc);
    if (sc) this.interest.invalidate();
    return this.get(Number(r.lastInsertRowid));
  }

  // ---------- Global Presence, Local Content & Network Isolation ----------
  _meta(k) { try { return this.db.get('SELECT value FROM meta WHERE key=?', k)?.value; } catch { return undefined; } }
  /** 'community' (default) when participating in the public network, 'private' when isolated. */
  networkMode() {
    const nj = this._meta('network_join');
    const optOut = this._meta('directory_opt_out');
    return (nj === 'off' || optOut === '1') ? 'private' : 'community';
  }
  communityStatus() {
    const all = this.list();
    const mode = this.networkMode();
    const bootstrapPeers = all.filter((p) => p.state === 'bootstrap');
    const discoveredPeers = all.filter((p) => p.state === 'discovered');
    const communityPeers = all.filter((p) => ['bootstrap', 'discovered'].includes(p.state));
    return {
      network_mode: mode,
      community_active: mode === 'community' && (communityPeers.length > 0 || this.contentMode() === 'trusted'),
      community_peers_count: communityPeers.length,
      bootstrap_peers_count: bootstrapPeers.length,
      discovered_peers_count: discoveredPeers.length,
      total_peers_count: all.filter((p) => p.state !== 'blocked').length,
    };
  }
  peerNetworkMode(accountId) {
    if (!accountId) return null;
    const v = this._meta('peer.netmode.' + accountId);
    return (v === 'community' || v === 'private') ? v : null;
  }
  setPeerNetworkMode(accountId, mode) {
    if (!accountId) return;
    if (mode === 'community' || mode === 'private') {
      try { this.db.run('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)', 'peer.netmode.' + accountId, mode); } catch { /* ignore */ }
    }
  }
  disconnectCommunityPeers() {
    let removed = 0;
    for (const p of this.list()) {
      if (p.state === 'bootstrap' || p.state === 'discovered') {
        try { this.remove(p.id); removed++; } catch { /* ignore */ }
      }
    }
    return removed;
  }
  /** Materialize a verified remote Hub identity as a remote user so it appears in DM Contacts immediately. */
  ensureRemoteUser(accountId, pub = '', displayName = null) {
    if (!isAccountId(accountId)) return null;
    const self = this.self();
    if (self && self.account === accountId) return null;
    try {
      const ex = this.db.get('SELECT id, status, display_name, pubkey FROM users WHERE account_id=?', accountId);
      const cleanName = typeof displayName === 'string' && displayName.trim() ? displayName.trim().slice(0, 50) : null;
      if (ex) {
        if (ex.status === 'remote' && cleanName && !ex.display_name) {
          this.db.run('UPDATE users SET display_name=? WHERE id=?', cleanName, ex.id);
        }
        if (ex.status === 'remote' && pub && !ex.pubkey) {
          this.db.run('UPDATE users SET pubkey=? WHERE id=?', pub, ex.id);
        }
        return ex;
      }
      const base = 'r_' + accountId.slice(5, 15);
      let uname = base;
      for (let i = 2; this.db.get('SELECT 1 x FROM users WHERE username=?', uname); i++) uname = `${base}_${i}`;
      const r = this.db.run(
        "INSERT INTO users(username, avatar, account_id, pubkey, status, display_name) VALUES(?,?,?,?, 'remote', ?)",
        uname, '', accountId, pub || '', cleanName
      );
      return { id: Number(r.lastInsertRowid), status: 'remote' };
    } catch { return null; }
  }
  /** 'off' (default): no bulk pull/push of posts, media or timelines with anyone. 'trusted': only peers flagged sync_content. */
  contentMode() { const v = this._meta('content_sync'); return v === 'trusted' || v === 'off' ? v : this.cfg.contentSync; }
  syncAllowed(p) { return !!p && p.state !== 'blocked' && !this.quarantined(p.id) && !this.optedOut(p.id) && this.contentMode() === 'trusted' && (!!p.sync_content || ['trusted','bootstrap','discovered'].includes(p.state)); }
  // Phase 7: time-limited content-sync quarantine (self-healing). Independent of trust state so it also pauses trusted peers; survives restarts.
  _q() {
    if (!this._quar) { this._quar = new Map(); try { for (const r of this.db.all("SELECT key, value FROM meta WHERE key LIKE 'heal.quarantine.%'")) this._quar.set(Number(r.key.split('.').pop()), Number(r.value)); } catch { /* fresh DB */ } }
    return this._quar;
  }
  quarantined(id) { const u = this._q().get(Number(id)); if (!u) return false; if (u <= Date.now()) { this._q().delete(Number(id)); return false; } return true; }
  setQuarantine(id, until) {
    const q = this._q(); id = Number(id);
    if (until && until > Date.now()) { q.set(id, until); this.db.run('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)', 'heal.quarantine.' + id, String(until)); }
    else { q.delete(id); this.db.run('DELETE FROM meta WHERE key=?', 'heal.quarantine.' + id); this.db.run('UPDATE peers SET next_retry_at=0 WHERE id=?', id); }
  }
  setContentMode(mode) {
    if (mode !== 'off' && mode !== 'trusted') throw Object.assign(new Error('bad_mode'), { code: 'bad_mode' });
    this.db.run("INSERT OR REPLACE INTO meta(key,value) VALUES('content_sync',?)", mode);
    if (mode === 'trusted') this.db.run("UPDATE peers SET sync_content=1, next_retry_at=0 WHERE state IN ('trusted','bootstrap') AND sync_content=0");
    this.interest.invalidate();
    return mode;
  }
  setPeerSync(id, on) {
    this.db.run('UPDATE peers SET sync_content=?, next_retry_at=0 WHERE id=?', on ? 1 : 0, id);
    // An explicit "off" is an owner decision that must hold even for trusted peers (which otherwise sync by default).
    if (on) { this.db.run('DELETE FROM meta WHERE key=?', 'peer.optout.' + id); this._oo().delete(Number(id)); }
    else { this.db.run('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)', 'peer.optout.' + id, '1'); this._oo().add(Number(id)); }
    this.interest.invalidate();
    return this.get(id);
  }
  _oo() { if (!this._optout) { this._optout = new Set(); try { for (const r of this.db.all("SELECT key FROM meta WHERE key LIKE 'peer.optout.%'")) this._optout.add(Number(r.key.split('.').pop())); } catch { /* fresh DB */ } } return this._optout; }
  optedOut(id) { return this._oo().has(Number(id)); }
  /** Same identity announced at a new endpoint: the candidate inherits trust + content-sync flag so the next link check can merge it. */
  addEndpointCandidate(row, url) {
    const p = this.add(`${row.account_id}@${url}`, { state: row.state === 'blocked' ? 'discovered' : row.state });
    if (p && row.state !== 'blocked' && p.id !== row.id) { this.db.run('UPDATE peers SET sync_content=? WHERE id=?', row.sync_content ? 1 : 0, p.id); if (this.optedOut(row.id)) this.setPeerSync(p.id, false); }
    return p;
  }
  /** A "contact" = someone found through the directory and opened on demand. Never synced, bounded, pruned LRU. */
  addContact(account, endpoint, name = null) {
    if (!isAccountId(account)) throw Object.assign(new Error('bad_account'), { code: 'bad_account' });
    const ep = validateEndpoint(endpoint, { allowPrivate: this.cfg.allowPrivatePeers });
    const self = this.self(); if (self && self.account === account) return null;
    const ex = this.byAccount(account);
    if (ex) {
      if (ex.state !== 'blocked' && ex.state === 'discovered' && !ex.sync_content && ex.endpoint !== ep && !this.db.get('SELECT 1 x FROM peers WHERE endpoint=?', ep)) this.db.run('UPDATE peers SET endpoint=? WHERE id=?', ep, ex.id);
      return this.get(ex.id);
    }
    const byEp = this.db.get('SELECT * FROM peers WHERE endpoint=?', ep);
    if (byEp) { if (!byEp.account_id) { this.db.run('UPDATE peers SET account_id=?, pin=COALESCE(pin,?) WHERE id=?', account, account, byEp.id); this.interest.invalidate(); } return this.get(byEp.id); }
    while (this.db.get('SELECT COUNT(*) c FROM peers').c >= this.cfg.maxPeers) {
      const old = this.db.get("SELECT id FROM peers WHERE state='discovered' AND sync_content=0 ORDER BY COALESCE(last_ok,created_at) ASC LIMIT 1");
      if (!old) throw Object.assign(new Error('too_many_peers'), { code: 'too_many_peers' });
      this.db.run('DELETE FROM peers WHERE id=?', old.id);
    }
    const autoSync = this.contentMode() === 'trusted' ? 1 : 0;
    const r = this.db.run("INSERT INTO peers(account_id,endpoint,pin,state,name,created_at,sync_content) VALUES(?,?,?,?,?,?,?)", account, ep, account, 'discovered', name, Date.now(), autoSync);
    if (autoSync) this.interest.invalidate();
    if (this.networkMode() === 'community') this.ensureRemoteUser(account, '', name);
    return this.get(Number(r.lastInsertRowid));
  }
  setState(id, state) { if (!STATES.includes(state)) throw new Error('bad_state'); this.db.run("UPDATE peers SET state=?, sync_content=CASE WHEN ? IN ('trusted','bootstrap') AND ?='trusted' THEN 1 ELSE sync_content END, next_retry_at=0 WHERE id=?", state, state, this.contentMode(), id); this.interest.invalidate(); return this.get(id); }
  remove(id) { this.db.run('DELETE FROM peers WHERE id=?', id); this.interest.invalidate(); }
  /** Record a remote want_sync request until the owner accepts. */
    noteSyncInvite(accountId, { endpoint, name } = {}) {
    if (!accountId) return null;
    try {
      let p = this.byAccount(accountId);
      if (!p && endpoint) {
        try { p = this.add(accountId + '@' + endpoint, { state: 'discovered', name: name || null }); } catch { /* ignore */ }
        p = this.byAccount(accountId) || p;
      }
      if (!p) return null;
      this.db.run("UPDATE peers SET name=COALESCE(?,name), next_retry_at=0 WHERE id=?", name || null, p.id);
      // store invite flag in last_error channel only if not already syncing — use a dedicated marker
      this.db.run("UPDATE peers SET last_error=CASE WHEN sync_content=1 THEN last_error ELSE 'SYNC_INVITE_PENDING' END WHERE id=?", p.id);
      return this.get(p.id);
    } catch { return null; }
  }
  pendingSyncInvites() {
    return this.list().filter((p) => p.last_error === 'SYNC_INVITE_PENDING' && !p.sync_content);
  }
  async inviteSync(id) {
    const peer = this.get(id);
    if (!peer || !peer.endpoint) throw Object.assign(new Error('no_endpoint'), { code: 'no_endpoint' });
    const self = this.self();
    try {
      const res = await this.call(peer, 'POST', '/federation/v1/connect', {
        body: { endpoint: self.endpoint || undefined, name: self.name || undefined, want_sync: true, network_mode: this.networkMode() },
      });
      return { ok: true, remote: res };
    } catch (e) {
      // still mark local intent
      this.setPeerSync(id, true);
      throw e;
    }
  }
  health(p, now = Date.now()) {
    if (p.state === 'blocked') return 'blocked';
    if (!p.last_ok) return p.fail_streak > 0 ? 'offline' : 'pending';
    if (p.fail_streak === 0) return 'healthy';
    return p.fail_streak < 3 ? 'degraded' : 'offline';
  }
  bootstrap() {
    // Default: public post sharing ON (unless operator set HUB_CONTENT_SYNC=off or meta content_sync)
    try {
      const existing = this._meta('content_sync');
      if (!existing && this.cfg.contentSync === 'trusted') {
        this.db.run("INSERT OR REPLACE INTO meta(key,value) VALUES('content_sync','trusted')");
      }
    } catch { /* ignore */ }
    for (const spec of this.cfg.bootstrapPeers) {
      try { this.add(spec, { state: 'bootstrap' }); } catch (e) { this.log.warn(`Ignoring bootstrap peer "${spec.slice(0, 80)}": ${e.code || e.message}`); }
    }
  }

  // ---------- requests ----------
  async call(peer, method, pathQuery, { body, maxBytes } = {}) {
    const self = this.self();
    const payload = body ? Buffer.from(JSON.stringify(body)) : undefined;
    const headers = signRequest(this.ks, self.account, { method, pathQuery, body: payload, aud: peer.account_id || peer.pin || undefined, endpoint: self.endpoint || undefined });
    headers['X-Hub-Network-Mode'] = this.networkMode();
    if (payload) headers['Content-Type'] = 'application/json';
    let res = null; let lastErr = null;
    for (const ep of localHttpCandidates(this.cfg, peer.endpoint)) {
      try {
        res = await this.transport.request(ep, { method, path: pathQuery, headers, body: payload }, maxBytes);
        if (res.status < 300) break;
        let errCode = 'http_' + res.status;
        try {
          const ej = JSON.parse(res.body.toString('utf8'));
          if (ej && ej.code) errCode = ej.code;
        } catch { /* ignore */ }
        lastErr = Object.assign(new Error(errCode), { code: errCode, status: res.status });
        res = null;
        if (lastErr.status >= 400 && lastErr.status < 500) break;
      } catch (e) { if (!lastErr || !lastErr.status) lastErr = e; res = null; }
    }
    if (!res) throw lastErr || Object.assign(new Error('unreachable'), { code: 'unreachable' });
    if (res.status >= 300) { const e = new Error('http_' + res.status); e.code = 'http_' + res.status; e.status = res.status; throw e; }
    try { return JSON.parse(res.body.toString('utf8')); } catch { throw Object.assign(new Error('bad_json'), { code: 'bad_json' }); }
  }

  async handshake(peer) {
    const self = this.self();
    const nonce = crypto.randomBytes(16).toString('base64url');
    let res = null; let lastHsErr = null;
    for (const ep of localHttpCandidates(this.cfg, peer.endpoint)) {
      try {
        res = await this.transport.request(ep, { method: 'GET', path: `/federation/v1/hello?nonce=${nonce}` }, 64 * 1024);
        if (res.status === 200) break;
        lastHsErr = Object.assign(new Error('http_' + res.status), { code: 'hello_http_' + res.status, status: res.status });
        res = null;
        if (lastHsErr.status >= 400 && lastHsErr.status < 500) break;
      } catch (e) { if (!lastHsErr || !lastHsErr.status) lastHsErr = e; res = null; }
    }
    if (!res) throw lastHsErr || Object.assign(new Error('hello_unreachable'), { code: 'hello_unreachable' });
    if (res.status !== 200) throw Object.assign(new Error('http_' + res.status), { code: 'hello_http_' + res.status });
    let j; try { j = JSON.parse(res.body.toString('utf8')); } catch { throw Object.assign(new Error('bad_json'), { code: 'bad_json' }); }
    let info;
    try { info = verifyHello(j, { nonce, expectEndpoint: peer.endpoint, pin: peer.pin, knownAccount: peer.account_id, self: self.account }); } catch (e) {
      // The peer (proving its key) says it now lives elsewhere: remember the new endpoint as a candidate; it is verified by its own hello.
      if (e.moved && (peer.account_id === e.account || peer.pin === e.account)) { try { this.addEndpointCandidate(peer, e.moved); } catch { /* invalid/full */ } }
      throw e;
    }
    if (info.networkMode) this.setPeerNetworkMode(info.account, info.networkMode);
    if (this.networkMode() === 'private' && info.networkMode === 'community') {
      this.db.run("UPDATE peers SET last_error='E_COMMUNITY_HUB_REJECTED' WHERE id=?", peer.id);
      throw Object.assign(new Error('Private network rejects Hubs connected to the community network'), { code: 'E_COMMUNITY_HUB_REJECTED' });
    }
    const other = this.byAccount(info.account);
    if (other && other.id !== peer.id) { // same identity reachable at a new endpoint: keep one row, carry the cursor
      const state = other.state === 'blocked' ? 'blocked' : (peer.state === 'discovered' ? other.state : peer.state);
      this.db.tx(() => {
        this.db.run('DELETE FROM peers WHERE id=?', peer.id);
        this.db.run('UPDATE peers SET endpoint=?, state=?, pubkey=?, fail_streak=0, next_retry_at=0 WHERE id=?', peer.endpoint, state, info.pub, other.id);
      });
      peer = this.get(other.id);
    } else this.db.run('UPDATE peers SET account_id=?, pubkey=?, name=COALESCE(?,name) WHERE id=?', info.account, info.pub, info.name, peer.id);
    this.interest.invalidate();
    this.ensureRemoteUser(info.account, info.pub, info.name);
    return this.get(peer.id);
  }

  _fail(peer, e, now = Date.now()) {
    const streak = peer.fail_streak + 1;
    if ((peer.state === 'bootstrap' || peer.state === 'discovered') && !peer.last_ok && streak >= 8) {
      const configured = new Set((this.cfg.bootstrapPeers || []).map((s) => this.parseSpec(s).url.replace(/\/+$/, '')));
      if (!configured.has(String(peer.endpoint || '').replace(/\/+$/, ''))) {
        try { this.remove(peer.id); } catch { /* ignore */ }
        this.log.debug(`pruned dead auto peer ${peer.endpoint} after ${streak} consecutive failures`);
        return;
      }
    }
    const delay = Math.min(this.cfg.backoffMaxMs, this.cfg.backoffBaseMs * 2 ** (streak - 1)) * (0.5 + Math.random() * 0.5);
    this.db.run('UPDATE peers SET fail_streak=?, error_count=error_count+1, last_error=?, next_retry_at=? WHERE id=?', streak, String(e.code || e.message).slice(0, 120), Math.floor(now + delay), peer.id);
    this.log.debug(`peer ${peer.endpoint} failed: ${e.code || e.message}; retry in ${Math.round(delay)}ms`);
  }

  /** One synchronisation cycle with one peer. Never throws. */
  async syncPeer(peerIn) {
    if (!this.enabled || this.inflight.has(peerIn.id) || this.stopped) return { skipped: true };
    this.inflight.add(peerIn.id);
    let peer = this.get(peerIn.id); if (!peer) { this.inflight.delete(peerIn.id); return { skipped: true }; }
    const stats = { accepted: 0, rejected: 0, duplicate: 0, gaps: 0, batches: 0 };
    try {
      peer = await this.handshake(peer);
      if (!this.syncAllowed(peer)) { // link verification + peer discovery; no posts/media/timelines transferred
        const t = Date.now();
        this.db.run('UPDATE peers SET last_ok=?, last_seen=?, last_error=NULL, fail_streak=0, next_retry_at=? WHERE id=?', t, t, t + Math.max(this.cfg.syncIntervalMs * 10, 300000), peer.id);
        // Discovery must not depend on content-sync permission. A verified Hub can
        // exchange public endpoint hints while bulk content remains opt-in.
        this.afterSync(peer).catch((e) => this.log.debug('afterHandshake: ' + (e.code || e.message)));
        return { ok: true, handshake_only: true, ...stats };
      }
      let cursor = peer.remote_cursor;
      for (let i = 0; i < this.cfg.syncMaxBatchesPerCycle; i++) {
        const r = await this.call(peer, 'GET', `/federation/v1/events?cursor=${cursor}&limit=${this.cfg.syncBatch}`, { maxBytes: 8 * 1024 * 1024 });
        if (!Array.isArray(r.events) || r.events.length > 200) throw Object.assign(new Error('bad_batch'), { code: 'bad_batch' });
        if (Number.isSafeInteger(r.head) && cursor > r.head) { cursor = 0; this.db.run('UPDATE peers SET remote_cursor=0 WHERE id=?', peer.id); this.log.warn('peer cursor ahead of peer head; restarting from 0'); continue; }
        const inc = this.filterIncoming(r.events.map((x) => x.event));
        stats.skipped = (stats.skipped || 0) + inc.skipped;
        const batch = this.ledger.ingestBatch(inc.keep, { source: 'peer:' + peer.account_id });
        stats.batches++;
        const gapActors = new Map(); let rej = 0;
        batch.results.forEach((x) => {
          if (x.status === 'accepted') stats.accepted++; else if (x.status === 'duplicate') stats.duplicate++; else if (x.status === 'gap') { stats.gaps++; gapActors.set(x.actor_id, x.expected); } else { stats.rejected++; rej++; }
        });
        for (const [actor, expected] of gapActors) {
          try { await this.fillGap(peer, actor, expected, stats); } catch (e) { this.log.debug('gap fill failed: ' + (e.code || e.message)); }
        }
        const next = Number(r.next_cursor);
        if (!Number.isSafeInteger(next) || next < cursor) throw Object.assign(new Error('bad_cursor'), { code: 'bad_cursor' });
        cursor = next;
        this.db.run('UPDATE peers SET remote_cursor=?, events_received=events_received+?, events_rejected=events_rejected+? WHERE id=?', cursor, batch.summary.accepted || 0, rej, peer.id);
        if (!r.has_more) break;
      }
      const now = Date.now();
      this.db.run('UPDATE peers SET last_ok=?, last_seen=?, last_sync_at=?, last_error=NULL, fail_streak=0, next_retry_at=? WHERE id=?', now, now, now, now + this.cfg.syncIntervalMs, peer.id);
      this.pushInbox(peer).catch((e) => this.log.debug('pushInbox: ' + (e && (e.code || e.message))));
      this.afterSync(peer).catch((e) => this.log.debug('afterSync: ' + (e.code || e.message)));
      if (stats.accepted) {
        this.bus.emit('synced', stats);
        this.bus.emit('events', { accepted: stats.accepted });
      }
      if (this.antiEntropy) this.antiEntropy.maybeRun(this.get(peer.id), { force: !!peer.fail_streak }).catch(() => {});   // Phase 7: verify heads (soon after a peer comes back)
      return { ok: true, ...stats };
    } catch (e) {
      this._fail(this.get(peer.id) || peer, e);
      return { ok: false, error: e.code || e.message, ...stats };
    } finally { this.inflight.delete(peerIn.id); }
  }

  async fillGap(peer, actor, expected, stats) {
    let from = expected;
    for (let page = 0; page < 10; page++) {
      const r = await this.call(peer, 'GET', `/federation/v1/events/actor/${actor}?from=${from}&limit=100`, { maxBytes: 4 * 1024 * 1024 });
      if (!Array.isArray(r.events) || !r.events.length) return;
      const b = this.ledger.ingestBatch(r.events, { source: 'peer:' + peer.account_id });
      stats.accepted += b.summary.accepted || 0;
      const st = this.ledger.actorState(actor);
      if (!st || st.last_seq < from || r.events.length < 100) return;
      from = st.last_seq + 1;
    }
  }

  /** After a good sync: discovery from trusted peers and endpoint-announcement follow-up. */

  /** Announce ourselves to a peer that can reach us (or that we can reach). Best-effort. */
  async announceConnect(peer) {
    const self = this.self();
    if (!self || !self.endpoint) return null;
    try {
      return await this.call(peer, 'POST', '/federation/v1/connect', {
        body: { endpoint: self.endpoint, name: self.name, network_mode: this.networkMode() },
      });
    } catch (e) {
      this.log.debug('connect announce failed: ' + (e.code || e.message));
      return null;
    }
  }

  /** Push recent public events to a peer that may not be able to pull us (NAT). */
  async pushInbox(peer, { limit = 50 } = {}) {
    const self = this.self();
    if (!self || !peer) return null;
    if (!peer.account_id && !peer.pin) {
      try { peer = await this.handshake(peer); } catch (e) { return { ok: false, error: e.code || e.message }; }
    }
    const metaKey = 'peer_push_cursor_' + peer.id;
    let cursor = 0;
    try { cursor = Number(this.db.get('SELECT value FROM meta WHERE key=?', metaKey)?.value) || 0; } catch { cursor = 0; }
    const lim = Math.min(100, Math.max(1, Number(limit) || 50));
    const rows = this.ledger.eventsAfter(Math.max(0, Number(cursor) || 0), lim);
    if (!rows || !rows.length) return { ok: true, sent: 0 };
    const events = rows.map((row) => row.event);
    try {
      const r = await this.call(peer, 'POST', '/federation/v1/inbox', { body: { events } });
      const next = rows[rows.length - 1].lid;
      try { this.db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", metaKey, String(next)); } catch { /* ok */ }
      return { ok: true, sent: events.length, next_cursor: next, remote: r };
    } catch (e) {
      this.log.debug('inbox push failed: ' + (e.code || e.message));
      return { ok: false, error: e.code || e.message };
    }
  }

  async afterSync(peer) {
    const fresh = this.get(peer.id);
    if (!fresh) return;
    // Mutual registration so the peer stores our endpoint when we are publicly reachable
    if (['bootstrap', 'trusted', 'discovered'].includes(fresh.state)) {
      await this.announceConnect(fresh);
    }
    if (this.networkMode() === 'community' && ['bootstrap', 'trusted', 'discovered'].includes(fresh.state) && Date.now() - (fresh.last_discovery_at || 0) > 600000) {
      const r = await this.call(fresh, 'GET', '/federation/v1/peers', { maxBytes: 512 * 1024 });
      this.db.run('UPDATE peers SET last_discovery_at=? WHERE id=?', Date.now(), peer.id);
      const self = this.self();
      for (const c of (Array.isArray(r.peers) ? r.peers : []).slice(0, 25)) {
        try {
          if (!c || c.account === self.account || !isAccountId(c.account)) continue;
          if (this.byAccount(c.account)) continue;
          const p = this.addContact(c.account, c.endpoint, c.name); if (!p) continue;
          this.log.debug('discovered peer ' + p.endpoint);
        } catch { /* invalid or full: ignore */ }
      }
    }
    this.followAnnouncements();
  }
  /** If a known peer's signed announcement lists a new endpoint, register it (identity unchanged, verified by hello). */
  followAnnouncements() {
    for (const p of this.list().filter((x) => x.account_id && x.state !== 'blocked')) {
      const a = this.db.get('SELECT endpoints FROM endpoint_announces WHERE actor_id=?', p.account_id);
      if (!a) continue;
      for (const ep of JSON.parse(a.endpoints)) {
        try {
          const origin = validateEndpoint(ep, { allowPrivate: this.cfg.allowPrivatePeers });
          if (origin !== p.endpoint && !this.db.get('SELECT 1 x FROM peers WHERE endpoint=?', origin)) {
            this.db.run('INSERT INTO peers(endpoint,pin,state,name,created_at,sync_content) VALUES(?,?,?,?,?,?)', origin, p.account_id, p.state, p.name, Date.now(), p.sync_content || 0);
          }
        } catch { /* ignore invalid announced endpoint */ }
      }
    }
  }

  /** Ask healthy peers for events that fill detected sequence gaps. */
  async repairGaps() {
    if (this.contentMode() !== 'trusted') return;
    const gaps = this.ledger.openGaps();
    if (!gaps.length) return;
    const peers = this.list().filter((p) => p.account_id && this.syncAllowed(p) && p.fail_streak === 0).slice(0, 3);
    for (const g of gaps.slice(0, 5)) for (const p of peers) {
      try { const s = { accepted: 0 }; await this.fillGap(p, g.actor_id, g.expected_seq, s); if (!this.ledger.openGaps().some((x) => x.actor_id === g.actor_id)) break; } catch { /* try next peer */ }
    }
  }

  pruneDeadPeers() {
    let removed = 0;
    try {
      const configured = new Set((this.cfg.bootstrapPeers || []).map((s) => this.parseSpec(s).url.replace(/\/+$/, '')));
      for (const p of this.db.all("SELECT id, endpoint FROM peers WHERE state IN ('bootstrap','discovered') AND last_ok IS NULL AND fail_streak >= 8")) {
        if (!configured.has(String(p.endpoint || '').replace(/\/+$/, ''))) {
          try { this.remove(p.id); removed++; } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
    return removed;
  }

  // ---------- scheduling ----------
  start() {
    if (this.timer || !this.cfg.federationEnabled) return;
    this.pruneDeadPeers();
    this.bootstrap();
    this.announceEndpoint();
    const every = this.cfg.syncIntervalMs >= 600000 ? this.cfg.syncIntervalMs : Math.max(200, Math.min(this.cfg.syncIntervalMs, 5000));
    this.timer = setInterval(() => this.tick().catch(() => {}), every); this.timer.unref();
    if (this.cfg.syncIntervalMs < 600000) setTimeout(() => this.tick().catch(() => {}), 50).unref();
  }
  async tick() {
    if (this.running || this.stopped || !this.enabled) return;
    this.running = true;
    try {
      const now = Date.now();
      // trusted/bootstrap peers get a light link check; only sync_content peers get a content sync (and only when mode='trusted')
      // Discovered peers must be handshaken too; otherwise they remain inert forever
      // and cannot extend the network. Handshake-only still transfers no content.
      const due = this.list().filter((p) => (this.syncAllowed(p) || ['trusted', 'bootstrap', 'discovered'].includes(p.state)) && p.state !== 'blocked' && p.next_retry_at <= now && !this.inflight.has(p.id)).slice(0, 5);
      await Promise.allSettled(due.map((p) => this.syncPeer(p)));
      await this.repairGaps();
    } finally { this.running = false; }
  }
  /** Tell peers we have new events (they pull with their own cursor) and push directly for NAT peers. Debounced, best effort. */
  poke() {
    if (!this.enabled || this.pokeTimer || this.stopped) return;
    this.pokeTimer = setTimeout(async () => {
      this.pokeTimer = null;
      const targets = this.list().filter((x) => x.account_id && this.syncAllowed(x) && x.fail_streak === 0).slice(0, 20);
      for (const p of targets) {
        this.pushInbox(p).catch(() => {});
        this.call(p, 'POST', '/federation/v1/poke', { body: {} }).catch(() => {});
      }
    }, 150);
    this.pokeTimer.unref();
  }
  syncSoon(accountId) {
    const p = this.byAccount(accountId);
    if (!p || !this.syncAllowed(p)) return;
    const last = this.lastPoke.get(accountId) || 0;
    if (Date.now() - last < 1000) return;
    this.lastPoke.set(accountId, Date.now());
    this.syncPeer(p).catch(() => {});
  }
  stop() { this.stopped = true; if (this.timer) clearInterval(this.timer); if (this.pokeTimer) clearTimeout(this.pokeTimer); this.timer = null; }

  announceEndpoint() {
    const self = this.self();
    if (!self || !self.endpoint) return;
    const cur = this.db.get('SELECT endpoints FROM endpoint_announces WHERE actor_id=?', self.account);
    if (cur && JSON.parse(cur.endpoints)[0] === self.endpoint) return;
    try { this.ledger.publish(self.account, 'endpoint.announce', { endpoints: [self.endpoint], name: String(self.name || '').slice(0, 60) }); this.log.info('Published signed endpoint announcement'); this.bus.emit('local-publish'); } catch (e) { this.log.warn('endpoint announce failed: ' + (e.code || e.message)); }
  }

  // ---------- media from peers ----------
  /** Fetch a public media object from the hubs that reference it; verifies the content hash before storing. */
  fetchMedia(hash, hintAccount) {
    if (this.mediaJobs.has(hash)) return this.mediaJobs.get(hash);
    const job = this._fetchMedia(hash, hintAccount).finally(() => this.mediaJobs.delete(hash));
    this.mediaJobs.set(hash, job);
    return job;
  }

  /**
   * Stream a public media object from a peer with optional HTTP Range (WP6).
   * Pipes bytes to the client response without waiting for a full local cache.
   * Also kicks off a background full fetch so subsequent hits are local.
   */
  async proxyMediaRange(hash, hintAccount, { rangeHeader, res, maxBytes }) {
    const self = this.self();
    const candidates = [];
    if (hintAccount) {
      const p = this.byAccount(hintAccount);
      if (p && p.state !== 'blocked') candidates.push(p);
    }
    if (!candidates.length) { // origin unknown: fall back to trusted peers only (never ask random contacts about a hash)
      for (const p of this.list()) { if (p.state === 'trusted' || p.state === 'bootstrap') candidates.push(p); }
    }
    let lastErr = null;
    for (const p of candidates.slice(0, 5)) {
      if (!p.account_id) continue;
      try {
        // Ensure we have keys for signing
        if (!p.account_id) continue;
        const pathQuery = `/federation/v1/media/${hash}`;
        const headers = signRequest(this.ks, self.account, {
          method: 'GET', pathQuery, body: undefined, aud: p.account_id, endpoint: self.endpoint || undefined,
        });
        if (rangeHeader) headers.Range = rangeHeader;
        let wroteHead = false;
        await this.transport.streamProxy(p.endpoint, { method: 'GET', path: pathQuery, headers }, {
          maxBytes: maxBytes || this.cfg.maxUploadBytes,
          onHeaders: (status, rh) => {
            if (status !== 200 && status !== 206) return false;
            // Never trust the origin's Content-Type: only passive media types may render inline, everything else downloads.
            const ct = String(rh['content-type'] || '').split(';')[0].trim().toLowerCase();
            const passive = /^(image\/(png|jpeg|gif|webp)|video\/(mp4|webm|quicktime|ogg)|audio\/(mpeg|ogg|wav|mp4|flac|webm))$/.test(ct);
            const out = {
              'Content-Type': passive ? ct : 'application/octet-stream',
              'Accept-Ranges': 'bytes',
              'X-Content-Type-Options': 'nosniff',
              'Content-Security-Policy': "sandbox; default-src 'none'; media-src 'self'; img-src 'self'; style-src 'unsafe-inline'",
              'Cross-Origin-Resource-Policy': 'same-origin',
              'Cache-Control': 'private, max-age=300',
            };
            if (!passive) out['Content-Disposition'] = 'attachment; filename="download"';
            if (rh['content-length']) out['Content-Length'] = rh['content-length'];
            if (rh['content-range']) out['Content-Range'] = rh['content-range'];
            if (rh['etag']) out.ETag = rh['etag'];
            res.writeHead(status, out);
            wroteHead = true;
            return true;
          },
          onData: (c) => { if (!res.writableEnded) res.write(c); },
          onEnd: () => { if (!res.writableEnded) res.end(); },
        });
        // Remote media is NEVER mirrored to disk unless the owner opted in (HUB_REMOTE_CACHE_MB > 0).
        if (this.cfg.remoteCacheBytes > 0) this.fetchMedia(hash, p.account_id).catch(() => {});
        return true;
      } catch (e) {
        lastErr = e;
        if (!res.headersSent) { /* try next peer */ }
        else { try { res.destroy(); } catch { /* ok */ } throw e; }
      }
    }
    throw lastErr || Object.assign(new Error('no_peers'), { code: 'no_peers' });
  }

  async _fetchMedia(hash, hintAccount) {

    if (!this.enabled) throw Object.assign(new Error('federation_disabled'), { code: 'federation_disabled' });
    const peers = this.list().filter((p) => p.account_id && p.state !== 'blocked');
    peers.sort((a, b) => (b.account_id === hintAccount) - (a.account_id === hintAccount) || a.fail_streak - b.fail_streak);
    const self = this.self();
    let lastErr;
    for (const p of peers.slice(0, 4)) {
      const tmp = path.join(this.cfg.uploadDir, 'tmp', 'dl-' + crypto.randomBytes(8).toString('hex'));
      try {
        const pathQuery = `/federation/v1/media/${hash}`;
        const headers = signRequest(this.ks, self.account, { method: 'GET', pathQuery, body: undefined, aud: p.account_id });
        const d = await this.transport.download(p.endpoint, { method: 'GET', path: pathQuery, headers }, tmp, this.cfg.maxUploadBytes);
        if (d.sha256 !== hash) { fs.unlinkSync(tmp); throw Object.assign(new Error('hash_mismatch'), { code: 'hash_mismatch' }); }
        if (this.cfg.remoteCacheBytes < d.size) { fs.unlinkSync(tmp); throw Object.assign(new Error('cache_disabled'), { code: 'cache_disabled' }); }
        this.media.evictRemote(d.size);
        const meta = this.db.get("SELECT 1 x FROM post_media WHERE hash=?", hash) && this._expectedMeta(hash);
        return this.media.adopt({ tmpPath: tmp, size: d.size, sha256: d.sha256, head: d.head, filename: meta?.name || 'remote' }, null, { origin: 'remote', originActor: p.account_id });
      } catch (e) { lastErr = e; try { fs.unlinkSync(tmp); } catch { /* none */ } }
    }
    throw lastErr || Object.assign(new Error('no_peers'), { code: 'no_peers' });
  }
  _expectedMeta(hash) {
    const row = this.db.get('SELECT p.media FROM post_media pm JOIN posts p ON p.id=pm.post_id WHERE pm.hash=? LIMIT 1', hash);
    try { return JSON.parse(row.media).find((m) => m.hash === hash); } catch { return null; }
  }

  status() {
    const all = this.list();
    // Contacts discovered through the network remain separate from trusted peers.
    // They are used for discovery only until the owner explicitly links/trusts them.
    const shown = all.filter((p) => !(p.state === 'discovered' && !p.sync_content));
    const peers = shown.map((p) => ({
      id: p.id, account_id: p.account_id, endpoint: undefined, machine_code: machineCodeOf(p),
      name: p.name, state: p.state, health: this.health(p),
      last_ok: p.last_ok, last_sync_at: p.last_sync_at, last_error: p.last_error, error_count: p.error_count, fail_streak: p.fail_streak,
      next_retry_at: p.next_retry_at, events_received: p.events_received, events_rejected: p.events_rejected, cursor: p.remote_cursor, pinned: !!p.pin, sync_content: !!p.sync_content,
      sync_reason: (function () {
        if (p.last_error && /E_NOT_SYNC|not.?sync|403/i.test(String(p.last_error))) return 'waiting_remote';
        if (p.sync_content && p.last_sync_at) return 'syncing';
        if (p.sync_content && !p.last_sync_at) return 'enabled_pending';
        if (!p.sync_content && p.last_ok) return 'link_only';
        if (p.last_error) return 'error';
        return 'link_only';
      })(),
    }));
    const head = this.ledger.head();
    return {
      enabled: this.enabled, protocol: PROTOCOL, self: this.self(), public_url_configured: !!this.cfg.publicUrl, content_sync: this.contentMode(), sync_scope: this.interest.status(), contacts: all.filter((p) => p.state === 'discovered').length,
      peers, healthy: peers.filter((p) => p.health === 'healthy').length, total: peers.length,
      ledger: { events: head.n, head: head.lid, open_gaps: this.ledger.openGaps().length, conflicts: this.ledger.conflicts(5).length },
      last_sync_at: peers.reduce((m, p) => Math.max(m, p.last_sync_at || 0), 0) || null,
    };
  }
}
module.exports = { PeerManager, STATES };
