'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { startHub, Client } = require('./helpers');
const { buildFtsQuery } = require('../src/social');
const {
  DistributedIndex,
  shardFor,
  shardTargetKey,
  selectClosestPeers,
} = require('../src/net/p2p/distributed-index');
const { SearchService, FederatedSearch } = require('../src/net/p2p/federated-search');
const { PostIndexer } = require('../src/net/p2p/post-indexer');
const { ResourceGovernor, LoopbackNetwork } = require('../src/net/p2p/index-governor');
const C = require('../src/net/p2p/index-crypto');
const { simPrefixRouting } = require('../scripts/scale-sim');
const { packDirToZipAsync, unpackZipAsync } = require('../src/backup-zip');
const { runWorkerTask } = require('../src/worker-pool');
const { openDatabase } = require('../src/db');

// ------------------------------------------------------------------ P2-1: SQLite FTS5 search, triggers, privacy, diacritics, and p95 < 25ms @ 50k posts
test('P2-1: FTS5 triggers sync on create/edit/delete/reindex, remove diacritics, and enforce privacy', async (t) => {
  const hub = await startHub({ allowRegistration: true, p2p: { enabled: false } });
  t.after(() => hub.stop());

  const ftsRow = hub.db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='posts_fts'");
  assert.ok(ftsRow, 'posts_fts virtual table exists');

  const alice = new Client(hub.base);
  const resSetup = await alice.setup('alice', 'correct-horse-9');
  assert.ok(resSetup && resSetup.user);
  assert.equal(alice.last.status, 200);

  const bob = new Client(hub.base);
  const bobReg = await bob.post('/api/register', { username: 'bob', password: 'correct-horse-9' });
  assert.equal(bobReg.status, 200);

  // Public post with Vietnamese diacritics
  const p1 = await alice.post('/api/posts', {
    content: 'Thảo luận về mạng xã hội phi tập trung Cộng đồng Việt Nam',
    visibility: 'public',
  });
  assert.equal(p1.status, 201);
  const p1Id = p1.json.post.id;

  // Private / followers / group posts must NEVER leak to non-member bob
  const pPriv = await alice.post('/api/posts', {
    content: 'Bí mật riêng tư phi tập trung SECRET_PRIVATE_KEY',
    visibility: 'private',
  });
  assert.equal(pPriv.status, 201);

  const pFoll = await alice.post('/api/posts', {
    content: 'Dành cho người theo dõi phi tập trung FOLLOWERS_ONLY_TAG',
    visibility: 'followers',
  });
  assert.equal(pFoll.status, 201);

  // Diacritic-insensitive search ("cong dong") finds p1
  const s1 = await bob.get('/api/search?q=' + encodeURIComponent('cong dong'));
  assert.equal(s1.status, 200);
  assert.equal(s1.json.posts.length, 1);
  assert.equal(s1.json.posts[0].id, p1Id);

  // Privacy boundaries: bob cannot see alice's private or followers-only posts
  const sPriv = await bob.get('/api/search?q=SECRET_PRIVATE_KEY');
  assert.equal(sPriv.json.posts.length, 0);
  const sFoll = await bob.get('/api/search?q=FOLLOWERS_ONLY_TAG');
  assert.equal(sFoll.json.posts.length, 0);

  // Edit triggers update FTS5 index
  const ed = await alice.patch('/api/posts/' + p1Id, {
    content: 'Bài viết đã cập nhật về giao thức Kademlia DHT mới nhất',
  });
  assert.equal(ed.status, 200);
  const sOld = await bob.get('/api/search?q=' + encodeURIComponent('cong dong'));
  assert.equal(sOld.json.posts.length, 0);
  const sNew = await bob.get('/api/search?q=' + encodeURIComponent('kademlia'));
  assert.equal(sNew.json.posts.length, 1);

  // Delete trigger clears FTS5 row
  const del = await alice.delete('/api/posts/' + p1Id);
  assert.equal(del.status, 200);
  const sDel = await bob.get('/api/search?q=kademlia');
  assert.equal(sDel.json.posts.length, 0);

  // Symbol-only LIKE fallback works without syntax errors
  assert.equal(buildFtsQuery('___'), null);
  const sSym = await bob.get('/api/search?q=' + encodeURIComponent('%'));
  assert.equal(sSym.status, 200);

  // Reindex repopulates FTS5 consistently
  const p2 = await alice.post('/api/posts', { content: 'Reindex check decentralized crystalclear', visibility: 'public' });
  assert.equal(p2.status, 201);
  hub.ledger.reindex();
  const sRe = await bob.get('/api/search?q=crystalclear');
  assert.equal(sRe.json.posts.length, 1);
});

test('P2-1 Benchmark: FTS5 search stays p95 < 25ms across 50,000 posts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-fts-bench-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { Social } = require('../src/social');
  const db = openDatabase(path.join(dir, 'bench.sqlite'));
  t.after(() => db.close());

  const uid = Number(
    db.run(
      "INSERT INTO users(username,avatar,account_id,pubkey,status,is_primary,password_hash,display_name) VALUES('bench','','hub1_bench','pub','local',1,'hash','Bench')"
    ).lastInsertRowid
  );
  const now = Date.now();
  const topics = ['tokyo', 'berlin', 'hanoi', 'paris', 'kademlia', 'libp2p', 'sqlite', 'consensus'];
  db.exec('BEGIN');
  const stmt = db.raw.prepare(
    "INSERT INTO posts(user_id,content,visibility,kind,event_id,origin,sort_ts,created_at) VALUES(?,?, 'public', 'post', ?, 'local', ?, ?)"
  );
  for (let i = 0; i < 50000; i++) {
    const tpc = topics[i % topics.length];
    const tpc2 = topics[(i * 7 + 3) % topics.length];
    stmt.run(
      uid,
      `Community hub synthetic post ${i} discussing ${tpc} and ${tpc2} federation protocol`,
      'ev_bench_' + i,
      now - i,
      now - i
    );
  }
  db.exec('COMMIT');

  const social = new Social({ db, ledger: { publish() {} } });
  const viewer = { id: uid, account_id: 'hub1_bench' };
  // Warm up page cache with 3 queries, then time 60 queries
  for (const w of ['kademlia', 'tokyo', 'sqlite']) social.search(viewer, w, 'posts');

  const lat = [];
  for (let i = 0; i < 60; i++) {
    const q = topics[i % topics.length] + ' federation';
    const t0 = process.hrtime.bigint();
    const res = social.search(viewer, q, 'posts');
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    lat.push(ms);
    assert.ok(res.posts.length > 0, 'FTS5 returned results');
  }
  lat.sort((a, b) => a - b);
  const p95 = lat[Math.floor(lat.length * 0.95)];
  assert.ok(p95 < 25, `expected FTS5 p95 < 25ms, got ${p95.toFixed(2)}ms`);
});

// ------------------------------------------------------------------ P2-2: Kademlia XOR prefix routing & referral discovery & compact index docs
test('P2-2: XOR prefix routing achieves >= 85% recall at 1% partial view, referral search finds remote shard holders, and docs < 3KB', async (t) => {
  const sim = simPrefixRouting();
  assert.ok(sim['1% view'].recall_at_r3_pct >= 85, `expected 1% view recall >= 85%, got ${sim['1% view'].recall_at_r3_pct}%`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-routing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const net = new LoopbackNetwork();
  const trust = { stateOf: () => 'TRUSTED', allow: () => ({ ok: true }), observe() {} };
  const probes = { load1: () => 0.1, cpus: () => 4, totalMemMb: () => 8000, rssMb: () => 80, freeDiskMb: () => 1e5 };

  const targetShard = shardFor('crystalclear referral');
  const hubs = Array.from({ length: 6 }, (_, i) => {
    const sg = C.createEd25519Signer();
    const db = openDatabase(path.join(dir, `h${i}.sqlite`));
    const index = new DistributedIndex({ db, localPeerId: () => sg.peerId, maxDocuments: 1000, maxBytes: 1e7 });
    const gov = new ResourceGovernor({ index, probes });
    return { sg, db, index, gov, tr: net.attach(sg.peerId) };
  });
  t.after(() => hubs.forEach((h) => h.db.close()));

  // Place target document on the hub XOR-closest to targetShard (excluding hub[0])
  const closest = selectClosestPeers(shardTargetKey(targetShard), hubs.slice(1).map((h) => ({ peer_id: h.sg.peerId, region: 'VN', languages: ['en'] })), 1)[0];
  const holder = hubs.find((h) => h.sg.peerId === closest.peer_id);
  const up = holder.index.upsertDocument({
    origin_peer: holder.sg.peerId,
    content_id: 'needle_ev_1',
    visibility: 'public',
    title: '',
    text: 'crystalclear p2p referral discovery works cleanly',
    language: 'en',
    region: 'VN',
    topics: ['p2p'],
    updated_at: Date.now(),
  }, { local: true });
  assert.ok(up.ok);

  const allMeta = hubs.slice(1).map((h) => ({ peer_id: h.sg.peerId, region: 'VN', languages: ['en'], topics: ['p2p'] }));
  for (const h of hubs) {
    h.svc = new SearchService({
      index: h.index,
      signer: h.sg,
      selfId: h.sg.peerId,
      trust,
      governor: h.gov,
      peerDirectory: () => allMeta,
      config: { rateBurst: 200, ratePerSec: 200 },
    });
    await h.tr.start((f, m) => h.svc.handle(f, m));
  }

  // Requester hub[0] ONLY knows hub[1] initially (partial view) if hub[1] isn't the holder; otherwise knows hub[2]
  const introHub = hubs[1].sg.peerId !== holder.sg.peerId ? hubs[1] : hubs[2];
  const fed = new FederatedSearch({
    index: hubs[0].index,
    transport: hubs[0].tr,
    signer: hubs[0].sg,
    selfId: hubs[0].sg.peerId,
    trust,
    governor: hubs[0].gov,
    peers: () => [{ peer_id: introHub.sg.peerId, region: 'VN', languages: ['en'], topics: ['p2p'] }],
    config: { fanout: 2, stageTimeoutMs: 1500, totalTimeoutMs: 5000 },
  });
  const res = await fed.search({ q: 'crystalclear referral', scope: 'global', user: 'u1', limit: 10 });
  assert.ok(res.items.some((x) => x.content_id === 'needle_ev_1'), 'FederatedSearch discovered holder via peer referral');

  // Compact document check in PostIndexer (< 3 KB/doc)
  const dbDoc = openDatabase(path.join(dir, 'docsize.sqlite'));
  t.after(() => dbDoc.close());
  const uid = Number(dbDoc.run("INSERT INTO users(username,avatar,account_id,pubkey,status,is_primary,password_hash,display_name) VALUES('docu','','hub1_docu','p','local',1,'h','Doc')").lastInsertRowid);
  const longText = 'A'.repeat(4500) + ' #tagone';
  const pid = Number(dbDoc.run("INSERT INTO posts(user_id,content,visibility,kind,event_id,origin,sort_ts,created_at) VALUES(?,?, 'public', 'post', 'ev_long_1', 'local', 1000, 1000)", uid, longText).lastInsertRowid);
  const idx = new DistributedIndex({ db: dbDoc, localPeerId: () => 'P1' });
  const pi = new PostIndexer({ db: dbDoc, index: idx, selfId: 'P1', region: 'US' });
  const d = pi._doc({ id: pid, event_id: 'ev_long_1', content: longText, sort_ts: 1000 });
  assert.ok(Buffer.byteLength(JSON.stringify(d)) < 3072, 'compact index document < 3KB');
});

// ------------------------------------------------------------------ P2-3: Worker threads offload ZIP, file hash, index doc prep, event verification & non-blocking HTTP
test('P2-3: worker_threads offloads zip pack/unpack, index prep, event verification, and keeps HTTP responsive', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-worker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const srcDir = path.join(dir, 'src');
  const outDir = path.join(dir, 'out');
  const zipFile = path.join(dir, 'bundle.zip');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'alpha.txt'), 'Hello worker ZIP '.repeat(200));

  const packed = await packDirToZipAsync(srcDir, zipFile);
  assert.equal(packed.files, 1);
  const unpacked = await unpackZipAsync(zipFile, outDir);
  assert.equal(unpacked.files, 1);
  assert.equal(fs.readFileSync(path.join(outDir, 'alpha.txt'), 'utf8'), 'Hello worker ZIP '.repeat(200));

  const h = await runWorkerTask('sha256File', { filePath: path.join(srcDir, 'alpha.txt') });
  assert.match(h.sha256, /^[0-9a-f]{64}$/);
  assert.ok(h.bytes > 1000);

  // Hub worker-offloaded PostIndexer.syncWorker + non-blocking buildSourceZip under concurrent /health checks
  const hub = await startHub({ allowRegistration: true, p2p: { enabled: false } });
  t.after(() => hub.stop());
  const owner = new Client(hub.base);
  await owner.setup('owner', 'correct-horse-9');
  const p = await owner.post('/api/posts', { content: 'Worker indexed công nghệ blockchain post #tech', visibility: 'public' });
  assert.equal(p.status, 201);

  const index = new DistributedIndex({ db: hub.db, localPeerId: () => 'W_PEER' });
  const pi = new PostIndexer({ db: hub.db, index, selfId: 'W_PEER', region: 'VN' });
  const wr = await pi.syncWorker();
  assert.equal(wr.indexed, 1);
  assert.equal(index.stats().documents, 1);

  // Concurrent /health checks while worker builds clean source ZIP
  const healthLat = [];
  let maxLag = 0;
  let prev = Date.now();
  const loopTimer = setInterval(() => {
    const now = Date.now();
    maxLag = Math.max(maxLag, Math.max(0, now - prev - 10));
    prev = now;
  }, 10);
  t.after(() => clearInterval(loopTimer));

  const zipReq = fetch(hub.base + '/download/community-hub-source.zip');
  const pings = Promise.all(Array.from({ length: 12 }, async () => {
    const a = Date.now();
    const r = await fetch(hub.base + '/health');
    assert.equal(r.status, 200);
    healthLat.push(Date.now() - a);
  }));
  const [zRes] = await Promise.all([zipReq, pings]);
  assert.equal(zRes.status, 200);
  const zBuf = Buffer.from(await zRes.arrayBuffer());
  assert.ok(zBuf.length > 10000);
  assert.ok(Math.max(...healthLat) < 500, `health stayed fast (${Math.max(...healthLat)}ms)`);

  // verifyEventsBatch worker task validates signed events accurately
  const row = hub.db.get("SELECT lid, event_id, actor_id, sequence, body FROM events ORDER BY lid DESC LIMIT 1");
  const ver = await runWorkerTask('verifyEventsBatch', {
    events: [row, { ...row, lid: 9999, body: '{"corrupt":true}' }],
  });
  assert.equal(ver[0].problem, null);
  assert.ok(ver[1].problem, 'corrupt event flagged by worker verifier');
});
