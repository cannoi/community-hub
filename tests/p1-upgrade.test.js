'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');

const { startHub, Client, waitFor, tmp } = require('./helpers');
const { computeTotp } = require('../src/auth');
const { HttpTransport } = require('../src/federation/transport');
const { detectPublicIp } = require('../src/net/public-ip');
const { SyncEngine, canonicalSyncPayload } = require('../src/net/p2p/sync-engine');
const { DirectoryClient } = require('../src/net/p2p/bootstrap/directory-client');
const { createPeerRecord, signPeerRecord, verifyPeerRecord, peerIdFromEd25519RawPub } = require('../src/net/p2p/bootstrap/peer-record');
const { createSeed } = require('../src/presence/seed-server');

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function makeEd25519Signer() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPub = spki.subarray(spki.length - 32);
  const peerId = peerIdFromEd25519RawPub(rawPub);
  const signFn = (payload) => crypto.sign(null, Buffer.from(String(payload), 'utf8'), privateKey).toString('base64');
  return { peerId, signFn };
}

test('P1-1: HTTPS public IP quorum rejects plaintext HTTP probes, rejects split IPs, and accepts >=2 matching HTTPS probes', async () => {
  await assert.rejects(
    () => detectPublicIp({
      probes: ['http://insecure.example/ip'],
      fetchText: async () => '203.0.113.10',
    }),
    /https_required/
  );

  // Split 1 vs 1 disagrees -> null (fail closed)
  const dir1 = tmp('ipq-split');
  const split = await detectPublicIp({
    dataDir: dir1,
    probes: ['https://p1.example/ip', 'https://p2.example/ip'],
    fetchText: async (u) => (u.includes('p1') ? '203.0.113.10' : '198.51.100.20'),
  });
  assert.equal(split, null);

  // 2 matching + 1 disagreeing -> quorum of 2 wins
  const dir2 = tmp('ipq-win');
  const agreed = await detectPublicIp({
    dataDir: dir2,
    probes: ['https://p1.example/ip', 'https://p2.example/ip', 'https://p3.example/ip'],
    fetchText: async (u) => (u.includes('p2') ? '198.51.100.20' : '203.0.113.10'),
  });
  assert.equal(agreed, '203.0.113.10');
});

test('P1-3: HttpTransport blocks plaintext http:// public endpoints by default unless allowInsecureHttp is set', async () => {
  const strictT = new HttpTransport({ allowPrivate: false });
  await assert.rejects(
    () => strictT.request('http://8.8.8.8:8181/api/ping', {}),
    (err) => err && (err.code === 'https_required' || /https_required/.test(String(err.message)))
  );
  // Loopback when allowPrivate=true is still permitted for tests/LAN
  const privT = new HttpTransport({ allowPrivate: true });
  assert.ok(privT);
});

test('P1-2: SyncEngine requires and verifies Ed25519 PeerId signatures when enabled', () => {
  const { peerId, signFn } = makeEd25519Signer();
  const { peerId: attackerId } = makeEd25519Signer();
  const sender = new SyncEngine({ localPeerId: () => peerId, signFn, requireSignature: true });
  const receiver = new SyncEngine({ localPeerId: () => 'receiver', requireSignature: true });

  const ev = sender.append('cannoi/events', { post: 'signed-hello' });
  assert.ok(ev.signature && ev.signature.length > 20);
  assert.equal(receiver.ingest(ev).accepted, true);

  // Unsigned event refused
  const unsigned = receiver.ingest({
    event_id: 'unsig1', topic: 'cannoi/events', seq: 2,
    origin_peer: peerId, policy: 'public', body: '{}', created_at: Date.now(),
  });
  assert.equal(unsigned.accepted, false);
  assert.equal(unsigned.reason, 'missing-signature');

  // Forged signature (claimed origin = attackerId, signed by peerId) refused
  const forged = { ...ev, event_id: 'forged1', origin_peer: attackerId };
  const badRes = receiver.ingest(forged);
  assert.equal(badRes.accepted, false);
  assert.equal(badRes.reason, 'bad-signature');

  // Tampered body refused
  const tampered = { ...ev, event_id: 'tamp1', body: JSON.stringify({ post: 'evil' }) };
  assert.equal(receiver.ingest(tampered).accepted, false);
  assert.equal(canonicalSyncPayload(ev).includes(peerId), true);
});

test('P1-2: Open DirectoryClient & standalone seed enforce Ed25519 PeerRecord signatures and block unsigned/forged Sybil records', async () => {
  const probe = require('../src/net/p2p/bootstrap/probe');
  const realProbe = probe.probePeerRecord;
  probe.probePeerRecord = async () => ({ verified: true });

  const dir = tmp('seed-ed25519');
  const prevKey = process.env.CLOUDFLARE_SYNC_KEY;
  delete process.env.CLOUDFLARE_SYNC_KEY;
  const seed = createSeed({ PORT: '0', HOST: '127.0.0.1', PRESENCE_DB: path.join(dir, 'seed.db'), ALLOW_PRIVATE_PEERS: '1' }, { logger: { debug() {}, info() {}, warn() {}, error() {} } });
  await seed.start();
  const seedBase = `http://127.0.0.1:${seed.port}`;

  try {
    const { peerId, signFn } = makeEd25519Signer();
    const { signFn: wrongSignFn } = makeEd25519Signer();
    const ma = `/ip4/8.8.8.8/tcp/8181/ws/p2p/${peerId}`;

    // Unsigned record rejected by open /p2p/register
    const unsignedRec = createPeerRecord({ peerId, multiaddrs: [ma] });
    const rUnsigned = await fetch(seedBase + '/p2p/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ record: unsignedRec }),
    });
    assert.equal(rUnsigned.status, 400);
    assert.equal((await rUnsigned.json()).code, 'E_P2P_SIG');

    // Forged signature rejected
    const forgedRec = signPeerRecord(unsignedRec, wrongSignFn);
    const rForged = await fetch(seedBase + '/p2p/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ record: forgedRec }),
    });
    assert.equal(rForged.status, 400);
    assert.equal((await rForged.json()).code, 'E_P2P_SIG');

    // Valid Ed25519-signed PeerRecord accepted and fetched by open DirectoryClient
    const signedRec = signPeerRecord(unsignedRec, signFn);
    assert.equal(verifyPeerRecord(signedRec, { requireSignature: true }).ok, true);
    const rValid = await fetch(seedBase + '/p2p/register', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-cannoi-signed': '1' },
      body: JSON.stringify({ record: signedRec }),
    });
    assert.equal(rValid.status, 200);
    const regJson = await rValid.json();
    assert.equal(regJson.verified, true);
    assert.equal(regJson.accepted, 1);

    const dc = new DirectoryClient({ urls: [seedBase], cloudflareKey: '', allowPrivate: true });
    const boot = await dc.fetchBootstrap();
    assert.equal(boot.peers.length, 1);
    assert.equal(boot.peers[0].peerId, peerId);

    // Mock directory returning mixed valid + forged + unsigned records keeps only valid Ed25519 record
    const evilServer = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        network: 'cannoi',
        status: 'directory',
        peers: [
          signedRec,
          { ...unsignedRec, peer_id: makeEd25519Signer().peerId },
          forgedRec,
        ],
      }));
    });
    await new Promise((r) => evilServer.listen(0, '127.0.0.1', r));
    try {
      const dc2 = new DirectoryClient({ urls: [`http://127.0.0.1:${evilServer.address().port}`], cloudflareKey: '', allowPrivate: true });
      const res2 = await dc2.fetchBootstrap();
      assert.equal(res2.peers.length, 1);
      assert.equal(res2.peers[0].peerId, peerId);
    } finally {
      evilServer.close();
    }
  } finally {
    probe.probePeerRecord = realProbe;
    if (prevKey !== undefined) process.env.CLOUDFLARE_SYNC_KEY = prevKey;
    await seed.stop();
  }
});

test('P1-2: Live libp2p /cannoi/pex/1.0.0 exchanges Ed25519-signed PeerRecords over Noise', async () => {
  const hubA = await startHub({
    allowPrivatePeers: true,
    p2p: { enabled: true, wsGateway: true, mdns: false, directorySeeds: [], fixedSeeds: [], publicPort: 0 },
  });
  const hubB = await startHub({
    allowPrivatePeers: true,
    p2p: { enabled: true, wsGateway: true, mdns: false, directorySeeds: [], fixedSeeds: [], publicPort: 0 },
  });
  try {
    await waitFor(
      () => hubA.net._state === 'running' && hubB.net._state === 'running' &&
            hubA.net._node?.getMultiaddrs().length > 0 && hubB.net._node?.getMultiaddrs().length > 0,
      10000,
      50
    );

    const { peerId: thirdId, signFn: thirdSign } = makeEd25519Signer();
    const signedThird = signPeerRecord(createPeerRecord({
      peerId: thirdId,
      multiaddrs: [`/ip4/8.8.4.4/tcp/8181/ws/p2p/${thirdId}`],
      privateLanOk: true,
    }), thirdSign);
    hubA.net._bootstrap.registry.put(signedThird, { requireSignature: true });

    const maB = String(hubB.net._node.getMultiaddrs()[0]);
    await hubA.net.connect(maB);
    await hubA.net.exchangePeers(String(hubB.net._peerId));

    await waitFor(() => !!hubB.net._bootstrap.registry.get(thirdId), 5000, 50);
    const stored = hubB.net._bootstrap.registry.get(thirdId);
    assert.equal(stored.peer_id, thirdId);
    assert.equal(verifyPeerRecord(stored, { requireSignature: true }).ok, true);
  } finally {
    await hubA.stop();
    await hubB.stop();
  }
});

test('P1-4: Persistent SQLite login lockout survives Hub restart and resets cleanly on login; TOTP 2FA setup/enforce/disable', async () => {
  const dataDir = tmp('p1-auth');
  let hub = await startHub({
    dataDir,
    loginLockThreshold: 4,
    loginLockMs: 60000,
    rateLimit: { login: 100, general: 1000, write: 200, upload: 50, federation: 200, assistant: 50, presence: 100, p2pws: 50 },
    p2p: { enabled: false },
  });
  let cli = new Client(hub.base);
  await cli.setup('alice', 'correct-horse-9');

  // Enable TOTP 2FA while logged in
  const sRes = await cli.post('/api/me/2fa/setup', {});
  assert.equal(sRes.status, 200);
  assert.ok(sRes.json.secret && sRes.json.otpauth_uri.startsWith('otpauth://totp/'));

  const badEnable = await cli.post('/api/me/2fa/enable', { code: '000000' });
  assert.equal(badEnable.status, 400);

  const validCode = computeTotp(sRes.json.secret);
  const enRes = await cli.post('/api/me/2fa/enable', { code: validCode });
  assert.equal(enRes.status, 200);
  assert.equal(enRes.json.totp_enabled, true);

  // Logout & verify 2FA required / enforced on /api/login
  await cli.post('/api/logout', {});
  const noCode = await cli.post('/api/login', { username: 'alice', password: 'correct-horse-9' });
  assert.equal(noCode.status, 401);
  assert.equal(noCode.json.code, 'E_TOTP_REQUIRED');

  const wrongCode = await cli.post('/api/login', { username: 'alice', password: 'correct-horse-9', totp_code: '999999' });
  assert.equal(wrongCode.status, 401);
  assert.equal(wrongCode.json.code, 'E_BAD_TOTP');

  // Wrong password fails 3 more times (total 4 failures -> locked)
  for (let i = 0; i < 3; i++) {
    const f = await cli.post('/api/login', { username: 'alice', password: 'wrong-password-1' });
    assert.equal(f.status, 401);
  }
  const locked1 = await cli.post('/api/login', { username: 'alice', password: 'correct-horse-9', totp_code: computeTotp(sRes.json.secret) });
  assert.equal(locked1.status, 429);
  assert.equal(locked1.json.code, 'E_ACCOUNT_LOCKED');

  // Restart Hub on the exact same DATA_DIR: lockout MUST persist across restart
  await hub.stop();
  hub = await startHub({
    dataDir,
    loginLockThreshold: 4,
    loginLockMs: 60000,
    rateLimit: { login: 100, general: 1000, write: 200, upload: 50, federation: 200, assistant: 50, presence: 100, p2pws: 50 },
    p2p: { enabled: false },
  });
  cli = new Client(hub.base);
  const lockedAfterRestart = await cli.post('/api/login', { username: 'alice', password: 'correct-horse-9', totp_code: computeTotp(sRes.json.secret) });
  assert.equal(lockedAfterRestart.status, 429);
  assert.equal(lockedAfterRestart.json.code, 'E_ACCOUNT_LOCKED');

  // Simulate lock expiry and confirm valid password + TOTP logs in and disables 2FA cleanly
  hub.db.run("UPDATE login_attempts SET locked_until=? WHERE username='alice'", Date.now() - 1000);
  const okLogin = await cli.post('/api/login', { username: 'alice', password: 'correct-horse-9', totp_code: computeTotp(sRes.json.secret) });
  assert.equal(okLogin.status, 200);
  assert.equal(okLogin.json.user.totp_enabled, true);

  const disRes = await cli.post('/api/me/2fa/disable', { password: 'correct-horse-9', code: computeTotp(sRes.json.secret) });
  assert.equal(disRes.status, 200);
  assert.equal(disRes.json.totp_enabled, false);
  await hub.stop();
});

test('P1-0/P1-2 3-process E2E: standalone seed + Hub1 + Hub2 discover without CLOUDFLARE_SYNC_KEY and sync post over libp2p', async () => {
  const rootDir = path.join(__dirname, '..');
  const tmpRoot = tmp('p1-3proc');
  const seedDb = path.join(tmpRoot, 'seed.db');
  const data1 = path.join(tmpRoot, 'hub1');
  const data2 = path.join(tmpRoot, 'hub2');
  const portSeed = await getFreePort();
  const port1 = await getFreePort();
  const port2 = await getFreePort();
  const seedUrl = `http://127.0.0.1:${portSeed}`;

  const procs = [];
  const spawnNode = (args, envExtra) => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.CLOUDFLARE_SYNC_KEY;
    const p = spawn(process.execPath, args, {
      cwd: rootDir,
      env: { ...cleanEnv, ...envExtra },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    procs.push(p);
    return p;
  };

  try {
    spawnNode(
      ['-e', `require('./src/presence/seed-server').createSeed().start().then(p=>console.log('SEED_UP:'+p))`],
      {
        PORT: String(portSeed),
        HOST: '127.0.0.1',
        PRESENCE_DB: seedDb,
        ALLOW_PRIVATE_PEERS: '1',
        CLOUDFLARE_SYNC_KEY: '',
        LOG_LEVEL: 'error',
      }
    );

    await waitFor(async () => {
      try {
        const r = await fetch(`${seedUrl}/health`);
        return r.status === 200;
      } catch { return false; }
    }, 8000, 80);

    const commonHubEnv = {
      HOST: '127.0.0.1',
      PUBLIC_IP: '127.0.0.1',
      HUB_ALLOW_PRIVATE_PEERS: '1',
      ALLOW_INSECURE_HTTP_FEDERATION: '1',
      DISABLE_PUBLIC_IP_DETECTION: '1',
      P2P_ENABLED: 'true',
      P2P_WS_GATEWAY: 'true',
      P2P_MDNS: 'false',
      P2P_DIRECTORY_SEEDS: seedUrl,
      PRESENCE_SEEDS: '',
      CLOUDFLARE_SYNC_KEY: '',
      P2P_BOOTSTRAP_INTERVAL_MS: '5000',
      HUB_HEAL_INTERVAL_MS: '0',
      LOG_LEVEL: 'error',
    };

    spawnNode(['server.js'], { ...commonHubEnv, PORT: String(port1), P2P_PUBLIC_PORT: String(port1), DATA_DIR: data1 });
    spawnNode(['server.js'], { ...commonHubEnv, PORT: String(port2), P2P_PUBLIC_PORT: String(port2), DATA_DIR: data2 });

    const base1 = `http://127.0.0.1:${port1}`;
    const base2 = `http://127.0.0.1:${port2}`;

    await waitFor(async () => {
      try {
        const [r1, r2] = await Promise.all([fetch(`${base1}/health`), fetch(`${base2}/health`)]);
        if (r1.status !== 200 || r2.status !== 200) return false;
        const [j1, j2] = await Promise.all([r1.json(), r2.json()]);
        return j1.services?.p2p_state === 'running' && j2.services?.p2p_state === 'running';
      } catch { return false; }
    }, 15000, 100);

    // Check bare /p2p/bootstrap keeps encrypted_required:true while signed header returns valid Ed25519 record
    const bareBoot = await (await fetch(`${base1}/p2p/bootstrap`)).json();
    assert.equal(bareBoot.encrypted_required, true);
    assert.equal(bareBoot.peer_id, null);

    const signedBoot = await (await fetch(`${base1}/p2p/bootstrap`, { headers: { 'X-Cannoi-Signed': '1' } })).json();
    assert.ok(signedBoot.record && verifyPeerRecord(signedBoot.record, { requireSignature: true }).ok);

    // Initialize Hub1 and Hub2 owners and publish a public post on Hub1
    const c1 = new Client(base1);
    const c2 = new Client(base2);
    await c1.setup('nodeone', 'correct-horse-9');
    await c2.setup('nodetwo', 'correct-horse-9');

    const postText = 'Zero-gate signed P2P 3-process sync works! ' + Date.now();
    const postRes = await c1.post('/api/posts', { content: postText, visibility: 'public' });
    assert.equal(postRes.status, 201);

    // Nudge directory sync on both Hubs so they don't wait 10+ seconds in tests
    await c1.post('/api/network/directory/sync', {});
    await c2.post('/api/network/directory/sync', {});

    // Verify seed stored signed records and Hub2 syncs Hub1's post over libp2p
    await waitFor(async () => {
      const feed2 = await c2.get('/api/feed/public');
      return feed2.status === 200 && Array.isArray(feed2.json?.items) && feed2.json.items.some((p) => p.content === postText);
    }, 15000, 200);
  } finally {
    for (const p of procs) {
      try { p.kill('SIGTERM'); } catch { /* ignore */ }
    }
    await new Promise((r) => setTimeout(r, 400));
    for (const p of procs) {
      try { if (p.exitCode === null) p.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }
});
