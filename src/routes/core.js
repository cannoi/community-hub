'use strict';
const { HttpError } = require('../util');
const { hashPassword, verifyPassword, generateTotpSecret, verifyTotp, buildOtpAuthUri } = require('../auth');
const { toIso } = require('../social');
const { resolveAccessInfo, rememberPublicPort } = require('../net/access-info');
const { restoreIntoHub, RestoreError } = require('../restore');
const { maskEndpoint } = require('../net/sensitive-store');
const fs = require('fs');
const crypto = require('crypto');

const USERNAME_RE = /^[A-Za-z0-9_.-]{3,30}$/;
const ALLOWED_LANGS = ['en', 'vi', 'zh', 'ja', 'ko', 'es', 'fr'];

module.exports = function register(hub) {
  const { app, db, cfg, auth, ks, ledger, social, media, peers, limiter, bus } = hub;

  const me = (u) => u && { id: u.id, username: u.username, display_name: u.display_name || null, bio: u.bio || null, account_id: u.account_id, is_primary: !!u.is_primary, lang: u.lang || null, avatar_url: u.avatar_media ? `/media/${u.avatar_media}` : null, key_missing: !!(u.account_id && !ks.has(u.account_id)), totp_enabled: !!u.totp_enabled };
  const primary = () => db.get('SELECT id FROM users WHERE is_primary=1 AND account_id IS NOT NULL');
  const features = () => ({
    federation: peers.enabled, public_url: cfg.publicUrl || null, registration: cfg.allowRegistration,
    ai: !!(cfg.ai.baseUrl && cfg.ai.model), dm: true, max_upload_mb: Math.round(cfg.maxUploadBytes / 1048576), max_post_chars: cfg.maxPostChars,
  });
  function checkCreds(username, password) {
    if (typeof username !== 'string' || !USERNAME_RE.test(username)) throw new HttpError(400, 'E_BAD_USERNAME', 'Username must be 3-30 letters, digits, dot, dash or underscore');
    if (typeof password !== 'string' || password.length < 8 || password.length > 200) throw new HttpError(400, 'E_WEAK_PASSWORD', 'Password must be 8-200 characters');
  }
  function startSession(ctx, userId) {
    const s = auth.create(userId);
    ctx.res.setHeader('Set-Cookie', auth.cookie(ctx.req, s.token, s.ttl));
    // Return token+csrf so clients can continue when Set-Cookie is dropped (Pi Browser).
    return s;
  }

  app.get('/health', { auth: 'none' }, () => {
    try { db.get('SELECT 1 x'); } catch { throw new HttpError(503, 'E_DB', 'database unavailable'); }
    let p2p = null;
    try { p2p = hub.net && typeof hub.net.status === 'function' ? hub.net.status() : null; } catch (_) { p2p = null; }
    return {
      status: 'ok',
      role: 'community-hub',
      timestamp: new Date().toISOString(),
      version: hub.version,
      uptime_s: Math.round((Date.now() - hub.startedAt) / 1000),
      services: {
        presence_directory: !!(hub.cfg && hub.cfg.presence && hub.cfg.presence.serve),
        p2p_enabled: !!(hub.cfg && hub.cfg.p2p && hub.cfg.p2p.enabled),
        p2p_state: (p2p && (p2p.state || p2p.network_state)) || null,
        p2p_ws_gateway: !!(hub.cfg && hub.cfg.p2p && hub.cfg.p2p.wsGateway),
      },
    };
  });

  // Clean source archive download (fixed routes only, no path params, excludes node_modules/data/.env/keys)
  const os = require('os');
  const path = require('path');
  const { serveFile } = require('../http');
  const { runWorkerTask } = require('../worker-pool');
  let sourceZipPromise = null;
  let sourceZipBuiltOnce = false;
  const sourceZipPath = path.join(os.tmpdir(), `community-hub-${hub.version}-source-${process.pid}.zip`);
  const ensureSourceZip = async () => {
    if (sourceZipBuiltOnce && fs.existsSync(sourceZipPath)) return sourceZipPath;
    if (!sourceZipPromise) {
      sourceZipPromise = runWorkerTask('buildSourceZip', { destZip: sourceZipPath }).then(() => {
        sourceZipBuiltOnce = true;
        return sourceZipPath;
      }).finally(() => { sourceZipPromise = null; });
    }
    return sourceZipPromise;
  };
  const handleSourceDownload = async (ctx) => {
    const file = await ensureSourceZip();
    const st = fs.statSync(file);
    serveFile(ctx.req, ctx.res, {
      file,
      size: st.size,
      mime: 'application/zip',
      disposition: 'attachment',
      filename: `community-hub-${hub.version}-source.zip`,
      cache: 'no-store',
    });
    return true;
  };
  app.get('/download/community-hub-source.zip', { auth: 'none', limit: 'general' }, handleSourceDownload);
  app.get(`/download/community-hub-${hub.version}-source.zip`, { auth: 'none', limit: 'general' }, handleSourceDownload);

  app.get('/api/network/ux', { auth: 'user' }, () => {
    if (hub.zce) return hub.zce.status();
    return { ux: 'connecting', label_key: 'net.ux.connecting' };
  });
  app.get('/api/network/diagnostics', { auth: 'owner' }, () => {
    if (hub.zce) return hub.zce.diagnostics();
    return { ux: 'offline' };
  });
  app.get('/api/network/logs', { auth: 'owner' }, (ctx) => {
    const netLog = require('../net/network-log');
    const limit = Math.min(200, Number(ctx.query.limit) || 100);
    return { logs: netLog.list(limit), lines: netLog.formatLines(limit) };
  });


  const { parseCookies } = require('../http');
  app.get('/api/session', {}, (ctx) => {
    const setup = !primary();
    let user = ctx.user;
    let sessionObj = ctx.session;
    let issuedSessionToken = null;
    if (!setup && !user) {
      const noAuto = ctx.req.headers['x-hub-no-autologin'] === '1' || parseCookies(ctx.req.headers.cookie).hub_logged_out === '1';
      if (!noAuto) {
        try {
          const autoId = db.get("SELECT value FROM meta WHERE key='auto_login_user_id'")?.value;
          if (autoId) {
            const autoUser = db.get("SELECT id, username, display_name, bio, avatar_media, account_id, pubkey, status, is_primary, lang FROM users WHERE id=? AND status='local'", Number(autoId));
            if (autoUser) {
              const s = startSession(ctx, autoUser.id);
              user = autoUser;
              sessionObj = { csrf: s.csrf };
              issuedSessionToken = s.token;
            }
          }
        } catch (_) { /* ignore */ }
      }
    }
    if (user && hub.dm) try { hub.dm.ensureUserDmKey(user); } catch (_) {}
    const out = { setup_required: setup, setup_token_required: !!cfg.setupToken, registration_allowed: cfg.allowRegistration && !setup, user: me(user), csrf: sessionObj ? sessionObj.csrf : null, ...(issuedSessionToken ? { session: issuedSessionToken } : {}), features: features(), version: hub.version };
    if (setup) out.legacy_users = db.all("SELECT id, username FROM users WHERE status='legacy' ORDER BY id LIMIT 200");
    // Pi Browser–friendly login gate: when only one local account exists, UI can show password-only (PAI Hub style)
    if (!setup && !user) {
      try {
        const locals = db.all("SELECT username, display_name, is_primary FROM users WHERE status='local' ORDER BY is_primary DESC, id ASC LIMIT 3");
        if (locals.length === 1) {
          out.login = { mode: 'password', username: locals[0].username, display_name: locals[0].display_name || locals[0].username };
        } else if (locals.length > 1) {
          out.login = { mode: 'username_password' };
        } else {
          out.login = { mode: 'username_password' };
        }
      } catch (_) {
        out.login = { mode: 'username_password' };
      }
    }
    // Global Presence: the Hub joins the network automatically (see src/presence). There is no onboarding step to
    // "connect to a Hub" any more; the flag is kept (always false) so older clients keep working.
    out.network_setup_required = false;
    try { out.presence = hub.presence ? hub.presence.status() : null; }
    catch (_) { out.presence = null; }
    try { out.network = hub.net ? hub.net.status() : { kind: 'https', enabled: true }; }
    catch (_) { out.network = { kind: 'unknown', enabled: false, error: 'status_unavailable' }; }
    return out;
  });

  // Public link — owner only (SEC-02). No third-party IP lookup; no header-poisoned global port.
  app.get('/api/remote/info', { auth: 'owner' }, async (ctx) => {
    const ov = hub.sensitive ? hub.sensitive.get('public_url_override') : (db.get("SELECT value FROM meta WHERE key='public_url_override'")?.value || '');
    const info = await resolveAccessInfo(ctx.req, {
      ownerOverride: ov,
      includeLan: true,
      trustRequestHost: !!cfg.trustProxy,
    });
    return {
      ok: !!info.publicUrl,
      publicUrl: info.publicUrl || '',
      publicIp: info.publicIp ? maskEndpoint(info.publicIp) : '',
      hostPort: info.hostPort,
      source: info.source,
      lanUrls: info.lanUrls || [],
    };
  });

  // --- first-time initialisation: creates THE default identity of this Hub ---
  app.post('/api/setup', { limit: 'login', csrf: false, auth: 'none' }, async (ctx) => {
    const b = ctx.body;
    if (primary()) throw new HttpError(409, 'E_ALREADY_SETUP', 'This Hub is already initialised');
    if (cfg.setupToken && b.setup_token !== cfg.setupToken) throw new HttpError(403, 'E_SETUP_TOKEN', 'Invalid setup token');
    checkCreds(b.username, b.password);
    const claim = b.claim_legacy_user_id !== undefined && b.claim_legacy_user_id !== null && b.claim_legacy_user_id !== '' ? Number(b.claim_legacy_user_id) : null;
    const res = db.tx(() => {
      let key;
      try { key = b.import ? ks.importKey(b.import.blob, String(b.import.passphrase || '')) : ks.generate(); } catch (e) { throw new HttpError(400, 'E_KEY_IMPORT', e.message); }
      const hash = hashPassword(b.password, cfg.scryptN);
      const disp = typeof b.display_name === 'string' && b.display_name.trim() ? b.display_name.trim().slice(0, 50) : null;
      let id;
      if (claim) { // explicit, owner-confirmed claim of an existing legacy profile — never automatic
        const l = db.get("SELECT id, username FROM users WHERE id=? AND status='legacy' AND account_id IS NULL", claim);
        if (!l) throw new HttpError(404, 'E_NOT_FOUND', 'Legacy profile not found or already claimed');
        if (l.username.toLowerCase() !== b.username.toLowerCase() && db.get('SELECT 1 x FROM users WHERE username=? COLLATE NOCASE', b.username)) throw new HttpError(409, 'E_USERNAME_TAKEN', 'Username taken');
        db.run("UPDATE users SET username=?, account_id=?, pubkey=?, status='local', is_primary=1, password_hash=?, display_name=COALESCE(?,display_name) WHERE id=?", b.username, key.accountId, key.pub, hash, disp, claim);
        id = claim;
      } else {
        if (db.get('SELECT 1 x FROM users WHERE username=? COLLATE NOCASE', b.username)) throw new HttpError(409, 'E_USERNAME_TAKEN', 'Username taken');
        id = Number(db.run("INSERT INTO users(username,avatar,account_id,pubkey,status,is_primary,password_hash,display_name) VALUES(?,?,?,?, 'local',1,?,?)", b.username, '', key.accountId, key.pub, hash, disp).lastInsertRowid);
      }
      if (b.import) db.run("INSERT OR REPLACE INTO meta(key,value) VALUES('history_pending','1')");
      return { id, key };
    });
    const user = db.get('SELECT * FROM users WHERE id=?', res.id);
    if (hub.dm) hub.dm.ensureUserDmKey(user);
    if (!b.import) {
      try { ledger.publish(user.account_id, 'profile.update', { display_name: user.display_name || user.username }); } catch (e) { hub.log.warn('initial profile event failed: ' + e.code); }
      peers.announceEndpoint();
    }
    const s = startSession(ctx, user.id);
    hub.log.info(`Hub identity created: ${user.account_id}`);
    // Bridge any Cloudflare/directory peers discovered prior to owner setup
    try { hub.bridgeCachedDirectoryPeers && hub.bridgeCachedDirectoryPeers(); } catch (_) {}
    // Network connection step (all optional, changeable later in Settings / Network).
    let public_address = cfg.publicUrl || '';
    try {
      const info = await resolveAccessInfo(ctx.req);
      if (info.publicUrl) public_address = info.publicUrl;
    } catch (_) { /* best-effort */ }

    // Network connection is a separate onboarding step (network_setup_required).
    // Do not consume intro_hub here so Step 1 stays account-only.
    return { user: me(user), csrf: s.csrf, session: s.token, account_id: user.account_id, imported: !!b.import, public_address };
  });

  // --- first-time restore: bring an existing account back from a backup ZIP instead of creating a new identity ---
  // Only available while the Hub has no owner yet. The setup token (if configured) travels in the X-Setup-Token header so it
  // can be checked before the upload is read.
  const sameSecret = (a, b) => { const x = Buffer.from(String(a || '')); const y = Buffer.from(String(b || '')); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  app.post('/api/setup/restore', {
    limit: 'login', csrf: false, auth: 'none', body: 'multipart', maxBytes: cfg.maxUploadBytes,
    pre: (ctx) => {
      if (primary()) throw new HttpError(409, 'E_ALREADY_SETUP', 'This Hub is already initialised');
      if (cfg.setupToken && !sameSecret(ctx.req.headers['x-setup-token'], cfg.setupToken)) throw new HttpError(403, 'E_SETUP_TOKEN', 'Invalid setup token');
    },
  }, (ctx) => {
    const f = (ctx.files || [])[0];
    try {
      if (primary()) throw new HttpError(409, 'E_ALREADY_SETUP', 'This Hub is already initialised');
      if (!f) throw new HttpError(400, 'E_NO_FILE', 'zip file required');
      try {
        const r = restoreIntoHub(hub, f.tmpPath);
        hub.log.info(`Account restored from backup: ${r.account && r.account.account_id} (posts=${r.counts.posts}, key_missing=${r.key_missing})`);
        return r;
      } catch (e) {
        if (e instanceof RestoreError) throw new HttpError(e.code === 'E_RESTORE_BUSY' || e.code === 'E_RESTORE_NOT_EMPTY' ? 409 : 400, e.code, e.message);
        hub.log.warn('restore failed: ' + (e && e.message));
        throw new HttpError(500, 'E_RESTORE', 'Restore failed: ' + (e && e.message));
      }
    } finally { try { if (f && f.tmpPath) fs.unlinkSync(f.tmpPath); } catch { /* gone */ } }
  });

  app.post('/api/login', { limit: 'login', csrf: false, auth: 'none' }, (ctx) => {
    let { username, password, totp_code, totp, code } = ctx.body || {};
    if (typeof password !== 'string' || password.length > 200) throw new HttpError(400, 'E_INVALID', 'password required');
    // PAI Hub–style password-only login when the Hub has a single local account
    if (username == null || username === '') {
      const locals = db.all("SELECT username FROM users WHERE status='local' ORDER BY is_primary DESC, id ASC LIMIT 2");
      if (locals.length === 1) username = locals[0].username;
      else throw new HttpError(400, 'E_INVALID', 'username and password required');
    }
    if (typeof username !== 'string' || username.length > 60) throw new HttpError(400, 'E_INVALID', 'username and password required');
    const lockWait = auth.checkLoginLock(username);
    if (lockWait > 0) { ctx.res.setHeader('Retry-After', lockWait); throw new HttpError(429, 'E_ACCOUNT_LOCKED', 'Account temporarily locked due to too many failed login attempts'); }
    const wait = limiter.check('loginuser:' + username.toLowerCase(), 10, 10 * 60000);
    if (wait) { ctx.res.setHeader('Retry-After', wait); throw new HttpError(429, 'E_RATE_LIMIT', 'Too many attempts, try again later'); }
    const u = db.get("SELECT * FROM users WHERE username=? COLLATE NOCASE AND status='local'", username);
    if (!verifyPassword(password, u && u.password_hash) || !u) {
      auth.recordLoginFailure(username);
      throw new HttpError(401, 'E_BAD_CREDENTIALS', 'Wrong username or password');
    }
    if (u.totp_enabled) {
      const supplied = totp_code !== undefined ? totp_code : (totp !== undefined ? totp : code);
      if (!supplied || String(supplied).trim() === '') {
        throw new HttpError(401, 'E_TOTP_REQUIRED', 'Two-factor authentication code required');
      }
      const secret = hub.sensitive ? hub.sensitive.get(`totp_secret:${u.id}`) : db.get('SELECT value FROM meta WHERE key=?', `totp_secret:${u.id}`)?.value;
      if (!secret || !verifyTotp(secret, String(supplied))) {
        auth.recordLoginFailure(username);
        throw new HttpError(401, 'E_BAD_TOTP', 'Invalid two-factor authentication code');
      }
    }
    auth.clearLoginFailures(username);
    const s = startSession(ctx, u.id);
    ctx.res.setHeader('Set-Cookie', [auth.cookie(ctx.req, s.token, s.ttl), `hub_logged_out=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${auth.isSecure(ctx.req) ? '; Secure' : ''}`]);
    return { user: me(u), csrf: s.csrf, session: s.token };
  });

  app.post('/api/logout', { auth: 'user' }, (ctx) => {
    auth.destroy(ctx.session.token);
    ctx.res.setHeader('Set-Cookie', [auth.clearCookie(ctx.req), `hub_logged_out=1; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${auth.isSecure(ctx.req) ? '; Secure' : ''}`]);
    return { ok: true };
  });

  app.post('/api/register', { limit: 'login', csrf: false, auth: 'none' }, (ctx) => registerUser(ctx));
  function registerUser(ctx) {
    if (!primary()) throw new HttpError(409, 'E_NOT_SETUP', 'Initialise the Hub first');
    if (!cfg.allowRegistration) throw new HttpError(403, 'E_REGISTRATION_DISABLED', 'This Hub has a single owner account; registration is disabled');
    const b = ctx.body; checkCreds(b.username, b.password);
    if (db.get('SELECT 1 x FROM users WHERE username=? COLLATE NOCASE', b.username)) throw new HttpError(409, 'E_USERNAME_TAKEN', 'Username taken');
    const key = ks.generate();
    const disp = typeof b.display_name === 'string' && b.display_name.trim() ? b.display_name.trim().slice(0, 50) : null;
    const id = Number(db.run("INSERT INTO users(username,avatar,account_id,pubkey,status,is_primary,password_hash,display_name) VALUES(?,?,?,?, 'local',0,?,?)", b.username, '', key.accountId, key.pub, hashPassword(b.password, cfg.scryptN), disp).lastInsertRowid);
    const newUser = db.get('SELECT * FROM users WHERE id=?', id);
    if (hub.dm) hub.dm.ensureUserDmKey(newUser);
    try { ledger.publish(key.accountId, 'profile.update', { display_name: disp || b.username }); } catch { /* non-fatal */ }
    const s = startSession(ctx, id);
    return { user: me(db.get('SELECT * FROM users WHERE id=?', id)), csrf: s.csrf, session: s.token };
  }
  hub.registerUser = registerUser;

  app.get('/api/me', { auth: 'user' }, (ctx) => ({ user: me(ctx.user), csrf: ctx.session.csrf }));
  app.patch('/api/me', { auth: 'user' }, (ctx) => {
    const b = ctx.body; const u = ctx.user; const ev = {};
    if (b.display_name !== undefined) { const v = String(b.display_name).trim().slice(0, 50); if (!v) throw new HttpError(400, 'E_INVALID', 'display_name required'); ev.display_name = v; }
    if (b.bio !== undefined) ev.bio = String(b.bio).slice(0, 300);
    if (b.avatar !== undefined) {
      if (b.avatar === null) ev.avatar = null;
      else { const m = media.assertOwned([String(b.avatar)], u.id)[0]; if (!m.mime.startsWith('image/')) throw new HttpError(400, 'E_BAD_MEDIA', 'Avatar must be an image'); ev.avatar = m.hash; }
    }
    if (b.lang !== undefined) { if (!ALLOWED_LANGS.includes(b.lang)) throw new HttpError(400, 'E_INVALID', 'Unsupported language'); db.run('UPDATE users SET lang=? WHERE id=?', b.lang, u.id); }
    if (Object.keys(ev).length) {
      if (ev.avatar === null) { db.run('UPDATE users SET avatar_media=NULL WHERE id=?', u.id); delete ev.avatar; }
      if (Object.keys(ev).length) { try { ledger.publish(u.account_id, 'profile.update', ev); } catch (e) { throw new HttpError(400, 'E_PUBLISH', 'Could not publish profile'); } bus.emit('local-publish'); }
    }
    return { user: me(db.get('SELECT * FROM users WHERE id=?', u.id)) };
  });
  app.post('/api/me/password', { auth: 'user', limit: 'login' }, (ctx) => {
    const { current, next } = ctx.body;
    const u = db.get('SELECT password_hash FROM users WHERE id=?', ctx.user.id);
    if (!verifyPassword(String(current || ''), u.password_hash)) throw new HttpError(403, 'E_BAD_CREDENTIALS', 'Current password is wrong');
    checkCreds(ctx.user.username, next);
    db.run('UPDATE users SET password_hash=? WHERE id=?', hashPassword(next, cfg.scryptN), ctx.user.id);
    db.run('DELETE FROM sessions WHERE user_id=? AND id<>?', ctx.user.id, ctx.session.id); // other sessions are revoked
    return { ok: true };
  });
  app.post('/api/me/2fa/setup', { auth: 'user', limit: 'write' }, (ctx) => {
    const secret = generateTotpSecret(20);
    const k = `totp_pending:${ctx.user.id}`;
    if (hub.sensitive) hub.sensitive.set(k, secret);
    else db.run('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)', k, secret);
    return { ok: true, secret, otpauth_uri: buildOtpAuthUri({ secret, accountName: ctx.user.username }) };
  });
  app.post('/api/me/2fa/enable', { auth: 'user', limit: 'login' }, (ctx) => {
    const { code } = ctx.body || {};
    const pendingKey = `totp_pending:${ctx.user.id}`;
    const secret = hub.sensitive ? hub.sensitive.get(pendingKey) : db.get('SELECT value FROM meta WHERE key=?', pendingKey)?.value;
    if (!secret) throw new HttpError(400, 'E_NO_PENDING_2FA', 'Start 2FA setup first');
    if (!verifyTotp(secret, String(code || ''))) throw new HttpError(400, 'E_BAD_TOTP', 'Invalid verification code');
    const activeKey = `totp_secret:${ctx.user.id}`;
    if (hub.sensitive) {
      hub.sensitive.set(activeKey, secret);
      hub.sensitive.set(pendingKey, null);
    } else {
      db.run('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)', activeKey, secret);
      db.run('DELETE FROM meta WHERE key=?', pendingKey);
    }
    db.run('UPDATE users SET totp_enabled=1 WHERE id=?', ctx.user.id);
    return { ok: true, totp_enabled: true };
  });
  app.post('/api/me/2fa/disable', { auth: 'user', limit: 'login' }, (ctx) => {
    const { password, code } = ctx.body || {};
    const u = db.get('SELECT password_hash, totp_enabled FROM users WHERE id=?', ctx.user.id);
    if (!verifyPassword(String(password || ''), u && u.password_hash)) {
      throw new HttpError(403, 'E_BAD_CREDENTIALS', 'Current password is wrong');
    }
    const activeKey = `totp_secret:${ctx.user.id}`;
    const pendingKey = `totp_pending:${ctx.user.id}`;
    const secret = hub.sensitive ? hub.sensitive.get(activeKey) : db.get('SELECT value FROM meta WHERE key=?', activeKey)?.value;
    if (u && u.totp_enabled && secret) {
      if (!verifyTotp(secret, String(code || ''))) throw new HttpError(400, 'E_BAD_TOTP', 'Invalid two-factor authentication code');
    }
    if (hub.sensitive) {
      hub.sensitive.set(activeKey, null);
      hub.sensitive.set(pendingKey, null);
    } else {
      db.run('DELETE FROM meta WHERE key IN (?,?)', activeKey, pendingKey);
    }
    db.run('UPDATE users SET totp_enabled=0 WHERE id=?', ctx.user.id);
    return { ok: true, totp_enabled: false };
  });

  // --- Network prefs (owner): intro peer, optional public-URL password, public URL override ---
  app.get('/api/network/settings', { auth: 'owner' }, async (ctx) => {
    const sGet = (k) => (hub.sensitive ? hub.sensitive.get(k) : (db.get('SELECT value FROM meta WHERE key=?', k)?.value || ''));
    const intro = sGet('intro_peer');
    const publicOverride = sGet('public_url_override');
    const networkJoin = db.get("SELECT value FROM meta WHERE key='network_join'")?.value;
    const customSeeds = sGet('custom_seeds');
    let remote = { publicUrl: '', publicIp: '', hostPort: null };
    try {
      remote = await resolveAccessInfo(ctx.req, { ownerOverride: publicOverride, includeLan: true, trustRequestHost: !!cfg.trustProxy });
      if (remote && remote.publicIp) remote.publicIp = maskEndpoint(remote.publicIp);
    } catch (_) {}
    const fixed = (cfg.p2p && cfg.p2p.fixedSeeds) || [];
    const dirSeeds = (cfg.p2p && cfg.p2p.directorySeeds) || [];
    const presSeeds = (cfg.presence && cfg.presence.seeds) || [];
    const defaultSeeds = fixed.length ? fixed : (dirSeeds.length ? dirSeeds : presSeeds);
    const ownSeed = publicOverride || remote.publicUrl || cfg.publicUrl || '';
    const maskedSeeds = customSeeds
      ? customSeeds.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean).map(maskEndpoint).join(', ')
      : '';
    const cs = hub.peers && hub.peers.communityStatus
      ? hub.peers.communityStatus()
      : { network_mode: networkJoin === 'off' ? 'private' : 'community', community_active: false, community_peers_count: 0, bootstrap_peers_count: 0, discovered_peers_count: 0, total_peers_count: 0 };
    let p2pDirActive = false;
    let p2pPeersCount = 0;
    try {
      if (hub.net && hub.net._bootstrap && hub.net._bootstrap._directory && hub.net._bootstrap._directory.urls.length) p2pDirActive = true;
      if (hub.net && typeof hub.net.status === 'function') p2pPeersCount = Number(hub.net.status().peers || 0);
    } catch (_) {}
    const communityStatus = {
      ...cs,
      directory_active: p2pDirActive,
      p2p_peers_count: p2pPeersCount,
      community_active: cs.network_mode === 'community' && (cs.community_peers_count > 0 || p2pPeersCount > 0 || p2pDirActive || (hub.peers && hub.peers.contentMode() === 'trusted')),
    };
    const cfConfigured = !!((cfg.p2p && cfg.p2p.cloudflareKey) || process.env.CLOUDFLARE_SYNC_KEY);
    let dirStatus = null;
    try {
      if (hub.net && hub.net._bootstrap && hub.net._bootstrap._directory) {
        dirStatus = hub.net._bootstrap._directory.status();
      }
    } catch (_) {}
    return {
      intro_peer: intro === 'default' ? 'default' : intro,
      public_url_override: publicOverride,
      public_url: ownSeed,
      remote,
      default_intro: 'default',
      network_join: networkJoin !== 'off',
      network_mode: communityStatus.network_mode,
      community_status: communityStatus,
      custom_seeds: customSeeds,
      masked_seeds: maskedSeeds,
      default_seeds: defaultSeeds.map(maskEndpoint),
      own_seed: ownSeed,
      content_sync: hub.peers ? hub.peers.contentMode() : (cfg.contentSync || 'trusted'),
      cloudflare_key_configured: cfConfigured,
      directory_status: dirStatus,
    };
  });

  app.post('/api/network/settings', { auth: 'owner', limit: 'write' }, async (ctx) => {
    const b = ctx.body || {};
    let disconnectedCommunityPeers = 0;
    let wasCommunity = hub.peers && hub.peers.networkMode ? hub.peers.networkMode() === 'community' : true;
    if (b.network_join !== undefined) {
      const on = !!b.network_join;
      db.run("INSERT OR REPLACE INTO meta(key,value) VALUES('network_join',?)", on ? 'on' : 'off');
      if (on) {
        try { db.run("DELETE FROM meta WHERE key='directory_opt_out'"); } catch (_) {}
        try { db.run("INSERT OR REPLACE INTO meta(key,value) VALUES('presence_enabled','1')"); } catch (_) {}
        try { hub.peers && hub.peers.setContentMode('trusted'); } catch (_) {}
        // ensure default seed peer when rejoining public network
        try {
          const seeds = (cfg.p2p && cfg.p2p.fixedSeeds) || [];
          for (const s of seeds.slice(0, 5)) { try { hub.peers.add(s, { state: 'bootstrap', name: 'seed' }); } catch (_) {} }
        } catch (_) {}
        try {
          if (hub.net && hub.net._bootstrap && hub.cfg && hub.cfg.p2p) {
            const bm = hub.net._bootstrap;
            bm._crawlEnabled = hub.cfg.p2p.peerCrawl !== false;
            if (bm.cfg) {
              bm.cfg.peerCrawl = hub.cfg.p2p.peerCrawl !== false;
              bm.cfg.fixedSeeds = Array.isArray(hub.cfg.p2p.fixedSeeds) ? hub.cfg.p2p.fixedSeeds.slice() : [];
            }
            const seeds = (hub.cfg.p2p.directorySeeds || []).slice();
            if (seeds.length) {
              const { DirectoryClient } = require('../net/p2p/bootstrap/directory-client');
              bm._directory = new DirectoryClient({
                urls: seeds,
                timeoutMs: 8000,
                log: bm.log || console,
                allowPrivate: !!cfg.allowPrivatePeers,
                cloudflareKey: hub.cfg.p2p.cloudflareKey || process.env.CLOUDFLARE_SYNC_KEY || '',
                cloudflareStrict: !!hub.cfg.p2p.cloudflareStrict,
              });
              if (bm.cfg) bm.cfg.directorySeeds = seeds;
              if (typeof bm._initProviders === 'function') bm._initProviders();
              if (typeof bm.syncDirectoryNow === 'function') bm.syncDirectoryNow().catch(() => {});
              else if (typeof bm.runCycle === 'function') bm.runCycle().catch(() => {});
            } else if (typeof bm._initProviders === 'function') {
              bm._initProviders();
            }
          }
          hub.bridgeCachedDirectoryPeers && hub.bridgeCachedDirectoryPeers();
          hub.presence && hub.presence.kick && hub.presence.kick();
        } catch (_) {}
      } else {
        try { db.run("INSERT OR REPLACE INTO meta(key,value) VALUES('directory_opt_out','1')"); } catch (_) {}
        try { db.run("INSERT OR REPLACE INTO meta(key,value) VALUES('presence_enabled','0')"); } catch (_) {}
        try {
          if (hub.peers && typeof hub.peers.disconnectCommunityPeers === 'function') {
            disconnectedCommunityPeers = hub.peers.disconnectCommunityPeers();
          }
        } catch (_) {}
        try {
          if (hub.net && typeof hub.net.disconnectCommunity === 'function') {
            const closedP2p = await hub.net.disconnectCommunity([]);
            disconnectedCommunityPeers += Number(closedP2p || 0);
          } else if (hub.net && hub.net._bootstrap) {
            const bm = hub.net._bootstrap;
            bm._crawlEnabled = false;
            if (bm._directory) {
              bm._directory.urls = [];
              bm._directory._registeredUntil = 0;
              bm._directory._lastOkAt = 0;
            }
            bm._localRecord = null;
            if (bm.cfg) {
              bm.cfg.directorySeeds = [];
              bm.cfg.fixedSeeds = [];
              bm.cfg.peerCrawl = false;
            }
          }
        } catch (_) {}
        try {
          // Withdraw from presence seeds so community directories stop advertising this Hub
          hub.presence && typeof hub.presence.withdraw === 'function' && hub.presence.withdraw().catch(() => {});
        } catch (_) {}
      }
    }
    if (b.custom_seeds !== undefined) {
      const raw = String(b.custom_seeds || '').trim();
      if (hub.sensitive) hub.sensitive.set('custom_seeds', raw);
      else db.run("INSERT OR REPLACE INTO meta(key,value) VALUES('custom_seeds',?)", raw);
      if (raw) {
        const isPrivate = hub.peers && hub.peers.networkMode && hub.peers.networkMode() === 'private';
        const seedState = isPrivate ? 'trusted' : 'bootstrap';
        const { validateEndpoint } = require('../federation/transport');
        const { parseMultiaddr, checkDial } = require('../net/p2p/policy');
        const privateMultiaddrs = [];
        for (const part of raw.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean).slice(0, 20)) {
          if (part.startsWith('/')) {
            try {
              const parsed = parseMultiaddr(part);
              checkDial(parsed, { allowPrivate: !!cfg.allowPrivatePeers });
              privateMultiaddrs.push(part);
              if (hub.net && typeof hub.net.allowPrivatePeer === 'function' && parsed.peerId) {
                hub.net.allowPrivatePeer(parsed.peerId, [part]);
              }
              if (hub.net && typeof hub.net.connect === 'function') {
                hub.net.connect(part).catch(() => {});
              }
            } catch (_) { /* skip bad multiaddr */ }
            continue;
          }
          try {
            const parsedSpec = hub.peers.parseSpec(part);
            validateEndpoint(parsedSpec.url, { allowPrivate: cfg.allowPrivatePeers });
            try {
              const p = hub.peers.add(part, { state: seedState, name: isPrivate ? 'private-seed' : 'custom-seed' });
              if (p && hub.peers.syncPeer) hub.peers.syncPeer(p).catch(() => {});
            } catch (_) {}
          } catch (_) { /* skip bad */ }
        }
        if (isPrivate && privateMultiaddrs.length && hub.net && hub.net._bootstrap && hub.net._bootstrap.cfg) {
          hub.net._bootstrap.cfg.bootstrap = [...new Set(privateMultiaddrs)];
          if (typeof hub.net._bootstrap._initProviders === 'function') hub.net._bootstrap._initProviders();
        }
      }
    }
    if (b.content_sync !== undefined) {
      try { hub.peers.setContentMode(b.content_sync === 'off' ? 'off' : 'trusted'); } catch (_) {}
    }

    const { validateEndpoint } = require('../federation/transport');
    const setMeta = (k, val) => {
      if (hub.sensitive) hub.sensitive.set(k, val);
      else if (!val) db.run('DELETE FROM meta WHERE key=?', k);
      else db.run('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)', k, val);
    };

    if (b.intro_peer !== undefined) {
      let v = String(b.intro_peer || '').trim();
      if (!v) {
        setMeta('intro_peer', null);
      } else if (v.toLowerCase() === 'default') {
        v = require('../net/seed-defaults').resolveDefaultSeed(cfg);
        if (!v) throw new HttpError(400, 'E_NO_SEED', 'No directory seed is configured (PRESENCE_SEEDS)');
        setMeta('intro_peer', v);
        try { peers.add(v, { state: 'bootstrap', name: 'settings-intro' }); } catch (e) {
          if (e.code !== 'self' && e.code !== 'exists') hub.log.warn('intro peer add: ' + (e.code || e.message));
        }
      } else {
        // NET-04: reject bad schemes / garbage early; never store invalid
        try {
          const pinMatch = /^(hub1_[a-z2-7]{52})@(.+)$/.exec(v);
          const urlPart = pinMatch ? pinMatch[2] : v;
          validateEndpoint(urlPart, { allowPrivate: cfg.allowPrivatePeers });
          setMeta('intro_peer', v);
          try { peers.add(v, { state: 'bootstrap', name: 'settings-intro' }); } catch (e) {
            if (e.code === 'self') throw new HttpError(400, 'E_PEER_SELF', 'Cannot add this Hub as a peer of itself');
            if (e.code === 'too_many_peers') throw new HttpError(400, 'E_PEER_LIMIT', 'Too many peers');
            if (e.code !== 'exists') hub.log.warn('intro peer add: ' + (e.code || e.message));
          }
        } catch (e) {
          if (e instanceof HttpError) throw e;
          const code = e.code || 'bad_url';
          const map = {
            bad_url: ['E_PEER_BAD_URL', 'Invalid peer URL'],
            https_required: ['E_PEER_HTTPS_REQUIRED', 'HTTPS required for this peer address'],
            private_address: ['E_PEER_PRIVATE_ADDRESS', 'Private or loopback addresses are not allowed'],
          };
          const m = map[code] || ['E_PEER_BAD_URL', 'Invalid peer URL'];
          throw new HttpError(400, m[0], m[1]);
        }
      }
    }

    if (b.invite_password !== undefined) {
      const pw = String(b.invite_password || '');
      if (!pw) db.run("DELETE FROM meta WHERE key='invite_password_hash'");
      else {
        const hash = require('crypto').createHash('sha256').update('invite-pw:' + pw).digest('hex');
        db.run("INSERT OR REPLACE INTO meta(key,value) VALUES('invite_password_hash',?)", hash);
      }
    }
    if (b.network_setup_done || b.intro_peer !== undefined || b.skip_network) {
      db.run("INSERT OR REPLACE INTO meta(key,value) VALUES('network_setup_done','1')");
    }
    if (b.public_url_override !== undefined) {
      const v = String(b.public_url_override || '').trim().replace(/\/+$/, '');
      if (!v) setMeta('public_url_override', null);
      else {
        try {
          const u = new URL(v);
          if (!/^https?:$/i.test(u.protocol)) throw new Error('bad');
        } catch {
          throw new HttpError(400, 'E_INVALID', 'Invalid public URL');
        }
        setMeta('public_url_override', v);
        // NET-02: also drive federation self endpoint via cfg when possible
        try { cfg.publicUrl = v; } catch (_) {}
      }
    }
    let directorySync = null;
    if (b.cloudflare_sync_key !== undefined) {
      if (typeof b.cloudflare_sync_key !== 'string' || b.cloudflare_sync_key.length > 512) {
        throw new HttpError(400, 'E_INVALID', 'Invalid P2P encryption key');
      }
      const hasKey = hub.setCloudflareSyncKey ? hub.setCloudflareSyncKey(b.cloudflare_sync_key) : false;
      const mode = hub.peers && hub.peers.networkMode ? hub.peers.networkMode() : 'community';
      if (hasKey && mode !== 'private') {
        try {
          if (hub.net && hub.net._bootstrap && typeof hub.net._bootstrap.syncDirectoryNow === 'function') {
            directorySync = await hub.net._bootstrap.syncDirectoryNow();
          }
          const bridged = hub.bridgeCachedDirectoryPeers ? hub.bridgeCachedDirectoryPeers() : 0;
          if (directorySync) directorySync.bridged = (directorySync.bridged || 0) + bridged;
          hub.peers && hub.peers.tick && hub.peers.tick().catch(() => {});
          if (hub.net && hub.net._bootstrap && typeof hub.net._bootstrap.runCycle === 'function') {
            hub.net._bootstrap.runCycle().catch(() => {});
          }
        } catch (_) {}
      }
    }
    // SEC-01: remove fake password fields — no-op if client still sends them
    return {
      ok: true,
      network_mode: hub.peers && hub.peers.networkMode ? hub.peers.networkMode() : 'community',
      was_community: wasCommunity,
      disconnected_community_peers: disconnectedCommunityPeers,
      cloudflare_key_configured: !!((cfg.p2p && cfg.p2p.cloudflareKey) || process.env.CLOUDFLARE_SYNC_KEY),
      ...(directorySync ? { directory_sync: directorySync } : {}),
    };
  });

  app.post('/api/network/directory/sync', { auth: 'owner', limit: 'write' }, async (ctx) => {
    if (hub.peers && hub.peers.networkMode && hub.peers.networkMode() === 'private') {
      throw new HttpError(409, 'E_PRIVATE_MODE', 'Cannot sync public directory while in private network mode');
    }
    const b = ctx.body || {};
    if (typeof b.cloudflare_sync_key === 'string' && b.cloudflare_sync_key.trim()) {
      if (b.cloudflare_sync_key.length > 512) throw new HttpError(400, 'E_INVALID', 'Invalid P2P encryption key');
      if (hub.setCloudflareSyncKey) hub.setCloudflareSyncKey(b.cloudflare_sync_key);
    }
    const hasKey = !!((cfg.p2p && cfg.p2p.cloudflareKey) || process.env.CLOUDFLARE_SYNC_KEY);
    let dirRes = { ok: false, count: 0, directory: null, peers: [], reason: hasKey ? null : 'unreachable' };
    if (hub.net && hub.net._bootstrap && typeof hub.net._bootstrap.syncDirectoryNow === 'function') {
      dirRes = await hub.net._bootstrap.syncDirectoryNow();
    } else {
      const dirSeeds = (cfg.p2p && cfg.p2p.directorySeeds) || [];
      const cfKey = (cfg.p2p && cfg.p2p.cloudflareKey) || process.env.CLOUDFLARE_SYNC_KEY || '';
      if (dirSeeds.length) {
        const { DirectoryClient } = require('../net/p2p/bootstrap/directory-client');
        const dc = new DirectoryClient({ urls: dirSeeds, timeoutMs: 8000, log: hub.log, cloudflareKey: cfKey, cloudflareStrict: !!(cfg.p2p && cfg.p2p.cloudflareStrict), allowPrivate: !!cfg.allowPrivatePeers });
        const fetched = await dc.fetchBootstrap();
        const bridged = fetched.peers && fetched.peers.length ? (hub._bridgeDiscoveredPeers ? hub._bridgeDiscoveredPeers(fetched.peers) : 0) : 0;
        dirRes = { ok: !!fetched.url, reason: fetched.error || null, count: (fetched.peers || []).length, bridged, directory: dc.status(), peers: fetched.peers || [] };
      }
    }
    const cachedBridged = hub.bridgeCachedDirectoryPeers ? hub.bridgeCachedDirectoryPeers() : 0;
    try { await (hub.peers && hub.peers.tick && hub.peers.tick()); } catch (_) {}
    if (hub.net && hub.net._bootstrap && typeof hub.net._bootstrap.runCycle === 'function') {
      hub.net._bootstrap.runCycle().catch(() => {});
    }
    const reason = dirRes.reason || (dirRes.directory && dirRes.directory.last_error) || null;
    const needsKey = !dirRes.ok && (reason === 'missing_key' || !!(dirRes.directory && dirRes.directory.needs_key));
    return {
      ok: !!dirRes.ok,
      reason,
      needs_key: needsKey,
      count: dirRes.count || 0,
      bridged: (dirRes.bridged || 0) + cachedBridged,
      directory: dirRes.directory || null,
      cloudflare_key_configured: hasKey,
      peers_total: hub.peers && hub.peers.list ? hub.peers.list().length : 0,
    };
  });

  // --- server-sent events: content-free refresh nudge + targeted real-time DM/call events ---
  hub.emitToUser = (userId, eventName, payload) => {
    const set = hub.sseUsers && hub.sseUsers.get(Number(userId));
    if (!set || !set.size) return false;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload || {})}\n\n`;
    for (const r of set) { try { r.write(frame); } catch { /* closed */ } }
    return true;
  };
  app.get('/api/stream', { auth: 'user' }, (ctx) => {
    if (hub.sse.size >= 100) throw new HttpError(503, 'E_BUSY', 'Too many live connections');
    const { res } = ctx;
    const uid = Number(ctx.user.id);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 5000\nevent: hello\ndata: {}\n\n');
    hub.sse.add(res);
    if (!hub.sseUsers.has(uid)) hub.sseUsers.set(uid, new Set());
    hub.sseUsers.get(uid).add(res);
    let t = null;
    const nudge = () => { if (t) return; t = setTimeout(() => { t = null; try { res.write('event: update\ndata: {}\n\n'); } catch { /* closed */ } }, 300); };
    bus.on('events', nudge); bus.on('local-publish', nudge);
    const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch { /* closed */ } }, 25000);
    res.on('close', () => {
      clearInterval(hb); if (t) clearTimeout(t);
      bus.off('events', nudge); bus.off('local-publish', nudge);
      hub.sse.delete(res);
      const uSet = hub.sseUsers.get(uid);
      if (uSet) { uSet.delete(res); if (!uSet.size) hub.sseUsers.delete(uid); }
    });
  });
};
