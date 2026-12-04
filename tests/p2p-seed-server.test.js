'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSeed } = require('../src/presence/seed-server');
const { createPeerRecord } = require('../src/net/p2p/bootstrap/peer-record');
const { createFixedSeedProvider, publishPeerRecord } = require('../src/net/p2p/bootstrap/providers');
const { open, getKey } = require('../src/net/p2p/bootstrap/crypto');

const peerId = '12D3KooWregisterTest123456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const logger = { debug() {}, info() {}, warn() {}, error() {} };

const TEST_SYNC_KEY = 'standalone-seed-test-sync-key';

async function startSeed(dbFile, extraEnv = {}) {
  const seed = createSeed({ PORT: '0', HOST: '127.0.0.1', PRESENCE_DB: dbFile, ...extraEnv }, { logger });
  await seed.start();
  seed.base = `http://127.0.0.1:${seed.port}`;
  return seed;
}

test('standalone seed exposes a directory descriptor without inventing its own P2P identity', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-seed-p2p-'));
  const seed = await startSeed(path.join(dir, 'seed.db'));
  try {
    const res = await fetch(seed.base + '/p2p/bootstrap');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.network, 'cannoi');
    assert.equal(body.status, 'directory');
    assert.equal(body.role, 'rendezvous-seed');
    assert.equal(body.peer_id, null);
    assert.deepEqual(body.multiaddrs, []);
    assert.deepEqual(body.peers, []);
  } finally { await seed.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('standalone seed accepts VERIFIED public peer records and returns them to fixed-seed discovery', async () => {
  const probe = require('../src/net/p2p/bootstrap/probe'); const realProbe = probe.probePeerRecord; probe.probePeerRecord = async () => ({ verified: true });   // stands in for the probe-back to a real peer
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-seed-p2p-'));
  const dbFile = path.join(dir, 'seed.db');
  let seed = await startSeed(dbFile, { CLOUDFLARE_SYNC_KEY: TEST_SYNC_KEY });
  try {
    const record = createPeerRecord({ peerId, multiaddrs: [`/ip4/8.8.8.8/tcp/28090/ws/p2p/${peerId}`] });
    const published = await publishPeerRecord(seed.base, record, 5000, { cloudflareKey: TEST_SYNC_KEY, allowPrivate: true });
    assert.equal(published.accepted, 1);
    const rawBoot = await (await fetch(seed.base + '/p2p/bootstrap')).json();
    assert.equal(rawBoot.encrypted, true);
    assert.equal(rawBoot.alg, 'AES-256-GCM');
    const response = open(rawBoot, getKey(TEST_SYNC_KEY));
    assert.equal(response.count, 1);
    assert.equal(response.peers[0].peer_id, peerId);
    const provider = createFixedSeedProvider([seed.base], { cloudflareKey: TEST_SYNC_KEY, allowPrivate: true });
    const found = await provider.discover();
    assert.equal(found.length, 1);
    assert.equal(found[0].peerId, peerId);
    assert.equal(found[0].multiaddrs[0], record.multiaddrs[0]);
  } finally { await seed.stop(); }

  // Registry entries survive a seed process restart.
  seed = await startSeed(dbFile, { CLOUDFLARE_SYNC_KEY: TEST_SYNC_KEY });
  try {
    const rawBoot2 = await (await fetch(seed.base + '/p2p/bootstrap')).json();
    assert.equal(rawBoot2.encrypted, true);
    const response = open(rawBoot2, getKey(TEST_SYNC_KEY));
    assert.equal(response.count, 1);
    assert.equal(response.peers[0].peer_id, peerId);
  } finally { probe.probePeerRecord = realProbe; await seed.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('standalone seed rejects private, malformed and expired P2P records', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-seed-p2p-'));
  const seed = await startSeed(path.join(dir, 'seed.db'));
  try {
    const privateRecord = createPeerRecord({ peerId, multiaddrs: [`/ip4/192.168.1.20/tcp/28090/ws/p2p/${peerId}`], privateLanOk: true });
    let r = await fetch(seed.base + '/p2p/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ record: privateRecord }) });
    assert.equal(r.status, 400);
    const expired = { ...createPeerRecord({ peerId, multiaddrs: [`/ip4/8.8.8.8/tcp/28090/ws/p2p/${peerId}`] }), expires_at: Date.now() - 1 };
    r = await fetch(seed.base + '/p2p/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ record: expired }) });
    assert.equal(r.status, 400);
  } finally { await seed.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('standalone seed REJECTS records whose probe-back fails (directory poisoning) and never lists them', async () => {
  const probe = require('../src/net/p2p/bootstrap/probe'); const realProbe = probe.probePeerRecord; probe.probePeerRecord = async () => ({ verified: false, reason: 'unreachable' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-seed-poison-')); const seed = await startSeed(path.join(dir, 'seed.db'), { CLOUDFLARE_SYNC_KEY: TEST_SYNC_KEY });
  try {
    const record = createPeerRecord({ peerId, multiaddrs: [`/ip4/8.8.8.8/tcp/28090/ws/p2p/${peerId}`] });
    const published = await publishPeerRecord(seed.base, record, 5000, { cloudflareKey: TEST_SYNC_KEY, allowPrivate: true }).catch(() => ({ accepted: 0 }));
    assert.equal(published.accepted || 0, 0);
    const rawPoison = await (await fetch(seed.base + '/p2p/bootstrap')).json();
    assert.equal(rawPoison.encrypted, true);
    assert.equal(open(rawPoison, getKey(TEST_SYNC_KEY)).count, 0);
  } finally { probe.probePeerRecord = realProbe; await seed.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub prompts for missing/wrong CLOUDFLARE_SYNC_KEY, persists it encrypted, and decrypts P2P directory peers once configured', async () => {
  const { startHub, Client } = require('./helpers');
  const probe = require('../src/net/p2p/bootstrap/probe'); const realProbe = probe.probePeerRecord; probe.probePeerRecord = async () => ({ verified: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hub-cf-key-'));
  const prevEnvKey = process.env.CLOUDFLARE_SYNC_KEY;
  delete process.env.CLOUDFLARE_SYNC_KEY;
  const seed = await startSeed(path.join(dir, 'seed.db'), { CLOUDFLARE_SYNC_KEY: TEST_SYNC_KEY });
  const hub = await startHub({
    allowPrivatePeers: true,
    p2p: { enabled: true, cloudflareKey: '', directorySeeds: [seed.base], mdns: false },
  });
  try {
    const record = createPeerRecord({ peerId, multiaddrs: [`/ip4/8.8.8.8/tcp/28090/ws/p2p/${peerId}`] });
    const published = await publishPeerRecord(seed.base, record, 5000, { cloudflareKey: TEST_SYNC_KEY, allowPrivate: true });
    assert.equal(published.accepted, 1);

    const c = new Client(hub.base);
    await c.setup('owner', 'correct-horse-9');

    // 1. Key missing: settings reports false and directory sync tells UI to prompt owner
    const ns0 = await c.get('/api/network/settings');
    assert.equal(ns0.json.cloudflare_key_configured, false);
    assert.equal(ns0.json.cloudflare_sync_key, undefined);
    const sync0 = await c.post('/api/network/directory/sync', {});
    assert.equal(sync0.status, 200);
    assert.equal(sync0.json.ok, false);
    assert.equal(sync0.json.needs_key, true);
    assert.equal(sync0.json.reason, 'missing_key');

    // 2. Wrong key: reports decrypt_failed
    const wrong = await c.post('/api/network/settings', { cloudflare_sync_key: 'wrong-key-value' });
    assert.equal(wrong.status, 200);
    assert.equal(wrong.json.cloudflare_key_configured, true);
    assert.ok(wrong.json.directory_sync);
    assert.equal(wrong.json.directory_sync.ok, false);
    assert.equal(wrong.json.directory_sync.reason, 'decrypt_failed');

    // 3. Correct key: saves encrypted, masks raw secret, and decrypts peers from seed
    const right = await c.post('/api/network/settings', { cloudflare_sync_key: TEST_SYNC_KEY });
    assert.equal(right.status, 200);
    assert.equal(right.json.cloudflare_key_configured, true);
    assert.equal(right.json.cloudflare_sync_key, undefined);
    assert.equal(right.json.directory_sync.ok, true);
    assert.equal(right.json.directory_sync.count, 1);

    const ns1 = await c.get('/api/network/settings');
    assert.equal(ns1.json.cloudflare_key_configured, true);
    assert.equal(ns1.json.cloudflare_sync_key, undefined);
    assert.equal(JSON.stringify(ns1.json).includes(TEST_SYNC_KEY), false);

    const sync1 = await c.post('/api/network/directory/sync', {});
    assert.equal(sync1.status, 200);
    assert.equal(sync1.json.ok, true);
    assert.equal(sync1.json.needs_key, false);
    assert.equal(sync1.json.count, 1);
  } finally {
    probe.probePeerRecord = realProbe;
    if (prevEnvKey !== undefined) process.env.CLOUDFLARE_SYNC_KEY = prevEnvKey;
    await hub.stop();
    await seed.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
