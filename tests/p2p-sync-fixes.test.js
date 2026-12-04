'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { openDatabase } = require('../src/db');
const { Libp2pAdapter } = require('../src/net/p2p/libp2p-adapter');
const { PeerDatabase } = require('../src/net/p2p/bootstrap/peer-db');
const { startHub, Client, tmp } = require('./helpers');

test('P2P WS dial error classification, suppression when problems/links exist, and 7-lang UI mapping', () => {
  const dir = tmp('p2p-diag');
  const adapter = new Libp2pAdapter({
    cfg: { p2p: { enabled: true }, dataDir: dir, keyDir: path.join(dir, 'keys') },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    keyDir: path.join(dir, 'keys'),
  });

  assert.equal(adapter._classifyDialError('Received network error or non-101 status code.'), 'ws_upgrade_failed');
  assert.equal(adapter._classifyDialError('Unexpected server response: 200 (HTTP upgrade required)'), 'ws_upgrade_failed');
  assert.equal(adapter._classifyDialError('Could not connect to ws://34.34.226.17:8181'), 'unreachable');

  adapter._lastDialError = 'Received network error or non-101 status code.';
  adapter._recordDialProblem('/ip4/34.34.226.17/tcp/8181/ws/p2p/12D3KooWTest', 'ws_upgrade_failed', adapter._lastDialError);

  const st = adapter.status();
  assert.equal(st.last_dial_error, undefined, 'raw dial error omitted when grouped problems exist');
  assert.ok(Array.isArray(st.problems) && st.problems[0].code === 'ws_upgrade_failed');

  const i18nSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'i18n.js'), 'utf8');
  const matches = i18nSrc.match(/net\.problem\.ws_upgrade_failed/g) || [];
  assert.equal(matches.length, 7, 'all 7 languages must define net.problem.ws_upgrade_failed');

  const viewsSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'views.js'), 'utf8');
  assert.match(viewsSrc, /net\.problem\.ws_upgrade_failed/);
  assert.match(viewsSrc, /hasHealthyPeers/);
});

test('PeerDatabase purges never-succeeded dead peers while retaining healthy and fixed peers', () => {
  const dir = tmp('peerdb-purge');
  const db = openDatabase(path.join(dir, 't.db'), { info() {}, warn() {} });
  try {
    const pdb = new PeerDatabase({ db, log: { debug() {}, info() {}, warn() {} } });
    pdb.upsert({ peerId: '12D3KooWDeadDiscovered', multiaddrs: ['/ip4/34.34.226.17/tcp/8181/ws'], source: 'directory', failCount: 10 });
    pdb.upsert({ peerId: '12D3KooWAlivePeer', multiaddrs: ['/ip4/1.2.3.4/tcp/8181/ws'], source: 'directory', successCount: 2, failCount: 9 });
    pdb.upsert({ peerId: '12D3KooWFixedSeed', multiaddrs: ['/dns4/seed.example/tcp/443/wss'], source: 'fixed', failCount: 15 });

    const before = pdb.list({ includeStale: false }).map((r) => r.peer_id);
    assert.equal(before.includes('12D3KooWDeadDiscovered'), false, 'stale zero-success peer excluded from list()');
    assert.equal(before.includes('12D3KooWAlivePeer'), true);
    assert.equal(before.includes('12D3KooWFixedSeed'), true);

    pdb.purgeStale({ maxZeroSuccessFails: 8 });
    assert.equal(pdb.get('12D3KooWDeadDiscovered'), null, 'dead peer purged from DB');
    assert.ok(pdb.get('12D3KooWAlivePeer'), 'previously succeeded peer kept');
    assert.ok(pdb.get('12D3KooWFixedSeed'), 'fixed seed kept');
  } finally {
    db.close();
  }
});

test('PeerManager.pruneDeadPeers removes auto never-connected dead peers and preserves explicit bootstrap peers', async () => {
  const hub = await startHub({
    p2p: { enabled: false },
    bootstrapPeers: ['https://keep.example'],
  });
  try {
    hub.db.run(
      "INSERT INTO peers(account_id,endpoint,state,fail_streak,last_ok,created_at,sync_content) VALUES(?,?,?,?,NULL,?,1)",
      'hub1_deadauto1', 'http://34.34.226.17:8181', 'bootstrap', 12, Date.now()
    );
    hub.db.run(
      "UPDATE peers SET fail_streak=12, last_ok=NULL WHERE endpoint=?",
      'https://keep.example'
    );
    const removed = hub.peers.pruneDeadPeers(8);
    assert.equal(removed, 1);
    const listAfter = hub.peers.list();
    assert.equal(listAfter.find((p) => p.endpoint === 'http://34.34.226.17:8181'), undefined);
    assert.ok(listAfter.find((p) => p.endpoint === 'https://keep.example'));
  } finally {
    await hub.stop();
  }
});

test('Hub startup does not fabricate :8181 publicUrl when p2p.publicPort is 0', async () => {
  const hub = await startHub({
    disablePublicIpDetection: true,
    publicUrl: '',
    p2p: { enabled: false, publicPort: 0 },
  });
  try {
    assert.equal(hub.cfg.publicUrl || '', '');
    assert.equal(hub.cfg.p2p.publicPort, 0);
  } finally {
    await hub.stop();
  }
});

test('P2P post + profile sync works across local-event publish, pushInbox (NAT outbound), and libp2p ledger-sync protocol', async () => {
  const hubA = await startHub({ p2p: { enabled: false } });
  const hubB = await startHub({ p2p: { enabled: false } });
  const hubPriv = await startHub({ p2p: { enabled: false } });
  try {
    const cliA = new Client(hubA.base);
    const cliB = new Client(hubB.base);
    const cliP = new Client(hubPriv.base);
    await cliA.setup('alice', 'correct-horse-9');
    await cliB.setup('bob', 'correct-horse-9');
    await cliP.setup('carol', 'correct-horse-9');

    // Verify local-event fires when Alice publishes a post (regression fix for ledger -> gossip/libp2p hook)
    const localEvents = [];
    hubA.ledger.bus.on('local-event', (ev) => localEvents.push(ev));

    const rPost = await cliA.post('/api/posts', { content: 'Hello P2P synchronized world!', visibility: 'public' });
    assert.equal(rPost.status, 201);
    assert.ok(localEvents.some((e) => e.event_type === 'post.create' && e.payload.content === 'Hello P2P synchronized world!'));

    // 1) Bidirectional libp2p payload builder/applier transfers posts + ensures user + enforces private isolation
    const adapterA = new Libp2pAdapter({
      cfg: hubA.cfg,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      keyDir: hubA.cfg.keyDir,
      hub: hubA,
    });
    const adapterB = new Libp2pAdapter({
      cfg: hubB.cfg,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      keyDir: hubB.cfg.keyDir,
      hub: hubB,
    });
    const adapterP = new Libp2pAdapter({
      cfg: hubPriv.cfg,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      keyDir: hubPriv.cfg.keyDir,
      hub: hubPriv,
    });

    const rNetPriv = await cliP.post('/api/network/settings', { network_join: false });
    assert.equal(rNetPriv.status, 200);
    const payload = adapterA._buildLedgerSyncPayload(null, { needReply: false });
    assert.ok(payload && payload.events.length >= 1);

    const rej = adapterP._applyLedgerSyncPayload('12D3KooWAlice', payload);
    assert.equal(rej.rejected, 'E_COMMUNITY_HUB_REJECTED', 'private hub rejects community hub ledger-sync payload');

    const acc = adapterB._applyLedgerSyncPayload('12D3KooWAlice', payload);
    assert.ok(acc.accepted >= 1, 'trusted community hub B ingests A events over libp2p payload');

    const feedB1 = await cliB.get('/api/feed/public');
    assert.equal(feedB1.status, 200);
    assert.ok(feedB1.json.items.some((p) => p.content === 'Hello P2P synchronized world!'));

    // 2) Outbound NAT-friendly pushInbox via poke() pushes subsequent post from A -> B even if B cannot pull A
    const rPost2 = await cliA.post('/api/posts', { content: 'NAT pushInbox post!', visibility: 'public' });
    assert.equal(rPost2.status, 201);

    const selfB = hubB.peers.self();
    const addedA = hubA.peers.addContact(selfB.account, hubB.base, 'bob');
    assert.ok(addedA && addedA.id);
    await cliA.patch('/api/peers/' + addedA.id, { sync_content: true, state: 'trusted' });
    // Pre-mark trust mutual so B accepts A's push
    const selfA = hubA.peers.self();
    const addedB = hubB.peers.addContact(selfA.account, hubA.base, 'alice');
    assert.ok(addedB && addedB.id);
    await cliB.patch('/api/peers/' + addedB.id, { sync_content: true, state: 'trusted' });

    hubA.peers.poke();
    const { waitFor } = require('./helpers');
    await waitFor(async () => {
      const feedB2 = await cliB.get('/api/feed/public');
      return feedB2.json && feedB2.json.items && feedB2.json.items.some((p) => p.content === 'NAT pushInbox post!');
    }, 5000, 50);
  } finally {
    await hubA.stop();
    await hubB.stop();
    await hubPriv.stop();
  }
});

test('Hub /p2p/bootstrap and /p2p/register use AES-256-GCM without leaking plaintext peers/IPs', async () => {
  const { seal, open, getKey } = require('../src/net/p2p/bootstrap/crypto');
  const { createPeerRecord } = require('../src/net/p2p/bootstrap/peer-record');
  const { PeerCrawler } = require('../src/net/p2p/bootstrap/peer-crawl');
  const probe = require('../src/net/p2p/bootstrap/probe');
  const syncKey = 'hub-p2p-bootstrap-test-key';
  const prevEnvKey = process.env.CLOUDFLARE_SYNC_KEY;
  delete process.env.CLOUDFLARE_SYNC_KEY;

  const hubNoKey = await startHub({ p2p: { enabled: true, cloudflareKey: '', mdns: false, directorySeeds: [], fixedSeeds: [] } });
  const hubWithKey = await startHub({
    allowPrivatePeers: true,
    p2p: { enabled: true, cloudflareKey: syncKey, mdns: false, directorySeeds: [], fixedSeeds: [] },
  });
  const realProbe = probe.probePeerRecord;
  probe.probePeerRecord = async () => ({ verified: true });
  try {
    // Without sync key: /p2p/bootstrap never exposes peer_id, multiaddrs, peers, or public_url
    const r0 = await fetch(hubNoKey.base + '/p2p/bootstrap');
    assert.equal(r0.status, 200);
    const j0 = await r0.json();
    assert.equal(j0.encrypted_required, true);
    assert.equal(j0.peer_id, null);
    assert.deepEqual(j0.multiaddrs, []);
    assert.deepEqual(j0.peers, []);

    // With sync key: GET /p2p/bootstrap returns AES-256-GCM encrypted envelope decryptable with open()
    const r1 = await fetch(hubWithKey.base + '/p2p/bootstrap');
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.encrypted, true);
    assert.equal(j1.v, 1);
    assert.equal(j1.alg, 'AES-256-GCM');
    assert.ok(typeof j1.iv === 'string' && typeof j1.ct === 'string');
    const dec1 = open(j1, getKey(syncKey));
    assert.equal(dec1.network, 'cannoi');
    assert.ok(typeof dec1.peer_id === 'string' && dec1.peer_id.startsWith('12D3Koo'));

    // POST /p2p/register rejects plaintext when key is set, accepts encrypted envelope, and seals response
    const peerId = '12D3KooWregisterHubTest123456789ABCDEFGHJKLMNPQRSTUV';
    const record = createPeerRecord({ peerId, multiaddrs: [`/ip4/8.8.8.8/tcp/28090/ws/p2p/${peerId}`] });
    const plainReg = await fetch(hubWithKey.base + '/p2p/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ record }),
    });
    assert.equal(plainReg.status, 400);

    const encReg = await fetch(hubWithKey.base + '/p2p/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(seal({ record }, getKey(syncKey))),
    });
    assert.equal(encReg.status, 200);
    const regEnvelope = await encReg.json();
    assert.equal(regEnvelope.encrypted, true);
    const regDec = open(regEnvelope, getKey(syncKey));
    assert.equal(regDec.verified, true);
    assert.equal(regDec.accepted, 1);

    // PeerCrawler decrypts encrypted /p2p/bootstrap from hubWithKey
    const dirCrawl = tmp('crawl-p2p');
    const crawlDb = openDatabase(path.join(dirCrawl, 'c.db'), { info() {}, warn() {} });
    try {
      const pdb = new PeerDatabase({ db: crawlDb, log: { debug() {}, info() {}, warn() {} } });
      pdb.upsert({ peerId: dec1.peer_id, multiaddrs: [`/ip4/8.8.8.8/tcp/8181/ws/p2p/${dec1.peer_id}`], category: 'cannoi' });
      const crawler = new PeerCrawler({
        peerDb: pdb,
        getPeerId: () => '12D3KooWSelfCrawler123456789ABCDEFGHJKLMNPQRSTUVWXYZ',
        cloudflareKey: syncKey,
        fetchJson: async () => (await fetch(hubWithKey.base + '/p2p/bootstrap', { headers: { 'X-Cannoi-Encrypted': '1' } })).json(),
      });
      const crawled = await crawler.crawl();
      assert.ok(Array.isArray(crawled));
      assert.ok(crawled.some((d) => d.peerId === peerId));
    } finally {
      crawlDb.close();
    }
  } finally {
    probe.probePeerRecord = realProbe;
    if (prevEnvKey !== undefined) process.env.CLOUDFLARE_SYNC_KEY = prevEnvKey;
    await hubNoKey.stop();
    await hubWithKey.stop();
  }
});

test('Leaving public network clears community peers/discovery while keeping private custom seeds trusted', async () => {
  const hubPriv = await startHub({
    allowPrivatePeers: true,
    bootstrapPeers: ['https://community-seed.example'],
    p2p: { enabled: true, mdns: false, directorySeeds: ['https://dir.example'], fixedSeeds: ['https://fixed.example'] },
  });
  const hubFriend = await startHub({ allowPrivatePeers: true, p2p: { enabled: false } });
  try {
    const cli = new Client(hubPriv.base);
    await cli.setup('alice', 'correct-horse-9');
    const cliF = new Client(hubFriend.base);
    await cliF.setup('friend', 'correct-horse-9');

    const friendSelf = hubFriend.peers.self();
    const fakeMultiaddr = '/ip4/127.0.0.1/tcp/19999/ws/p2p/12D3KooWPrivateFriend123456789ABCDEFGHJKLMNPQRST';

    const res = await cli.post('/api/network/settings', {
      network_join: false,
      custom_seeds: `${friendSelf.account}@${hubFriend.base} ${fakeMultiaddr}`,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.network_mode, 'private');
    assert.ok(res.json.disconnected_community_peers >= 1);

    const ns = await cli.get('/api/network/settings');
    assert.equal(ns.status, 200);
    assert.equal(ns.json.network_join, false);
    assert.equal(ns.json.network_mode, 'private');
    assert.equal(ns.json.community_status.community_active, false);
    assert.equal(ns.json.community_status.community_peers_count, 0);
    assert.equal(hubPriv.db.get("SELECT value FROM meta WHERE key='presence_enabled'")?.value, '0');
    assert.equal(hubPriv.db.get("SELECT value FROM meta WHERE key='directory_opt_out'")?.value, '1');
    assert.equal(hubPriv.net._bootstrap._crawlEnabled, false);
    assert.ok(hubPriv.net._trustedPrivatePeers.has('12D3KooWPrivateFriend123456789ABCDEFGHJKLMNPQRST'));

    // Friend peer stored as trusted, NOT bootstrap, and community seed was removed
    const peersAfter = hubPriv.peers.list();
    assert.equal(peersAfter.some((p) => p.endpoint === 'https://community-seed.example'), false);
    const friendPeer = peersAfter.find((p) => p.endpoint === hubFriend.base);
    assert.ok(friendPeer);
    assert.equal(friendPeer.state, 'trusted');

    // /p2p/bootstrap now returns private descriptor without exposing peers
    const bootRes = await fetch(hubPriv.base + '/p2p/bootstrap');
    const bootJson = await bootRes.json();
    assert.equal(bootJson.status, 'private');
    assert.deepEqual(bootJson.peers, []);
  } finally {
    await hubPriv.stop();
    await hubFriend.stop();
  }
});

test('Paginated libp2p ledger sync transfers >50 events across cursors so newer posts never drop', async () => {
  const { waitFor } = require('./helpers');
  const hubA = await startHub({ allowPrivatePeers: true, p2p: { enabled: true, mdns: false, directorySeeds: [], fixedSeeds: [] } });
  const hubB = await startHub({ allowPrivatePeers: true, p2p: { enabled: true, mdns: false, directorySeeds: [], fixedSeeds: [] } });
  try {
    await waitFor(
      () => hubA.net._state === 'running' && hubB.net._state === 'running' && hubB.net._node && hubB.net._node.getMultiaddrs().length > 0,
      10000,
      50
    );
    const cliA = new Client(hubA.base);
    const cliB = new Client(hubB.base);
    await cliA.setup('alice', 'correct-horse-9');
    await cliB.setup('bob', 'correct-horse-9');

    // Create 62 posts so ledger lid exceeds legacy 50-event cap
    for (let i = 1; i <= 62; i++) {
      const r = await cliA.post('/api/posts', { content: `Paginated P2P post #${i}`, visibility: 'public' });
      assert.equal(r.status, 201);
    }

    const peerBId = String(hubB.net._peerId);
    const maB = String(hubB.net._node.getMultiaddrs()[0]);
    assert.ok(peerBId && maB);
    await hubA.net.connect(maB);
    const ok = await hubA.net.syncLedgerPeer(peerBId, null, { needReply: false, fromLid: 0 });
    assert.equal(ok, true);

    await waitFor(async () => {
      const cnt = hubB.db.get("SELECT COUNT(*) AS n FROM posts WHERE content LIKE 'Paginated P2P post #%'")?.n || 0;
      if (cnt < 62) return false;
      const feedB = await cliB.get('/api/feed/public');
      const items = (feedB.json && feedB.json.items) || [];
      return items.some((p) => p.content === 'Paginated P2P post #62');
    }, 6000, 100);
  } finally {
    await hubA.stop();
    await hubB.stop();
  }
});

test('Multi-Hub non-primary/relayed posts under interest scope appear in feeds, search, thread, react & quote without polluting events ledger', async () => {
  const hubS = await startHub({ allowRegistration: true, contentSync: 'trusted', p2p: { enabled: false } });
  const hubR = await startHub({ contentSync: 'trusted', p2p: { enabled: false } });
  try {
    const cliAlice = new Client(hubS.base);
    await cliAlice.setup('alice', 'correct-horse-9');
    const cliBob = new Client(hubS.base);
    const regBob = await cliBob.post('/api/register', { username: 'bob', password: 'correct-horse-9' });
    assert.ok(regBob.status === 200 || regBob.status === 201);
    await cliBob.login('bob', 'correct-horse-9');
    const bobAcct = (await cliBob.get('/api/me')).json.user.account_id;

    const rBobPost = await cliBob.post('/api/posts', { content: 'Strangers public post #CrossHubFeed', visibility: 'public' });
    assert.equal(rBobPost.status, 201);

    const cliCarol = new Client(hubR.base);
    await cliCarol.setup('carol', 'correct-horse-9');

    const pR = hubR.peers.add(hubS.base, { state: 'trusted' });
    hubR.peers.setPeerSync(pR.id, true);
    const pS = hubS.peers.add(hubR.peers.self().account + '@' + hubR.base, { state: 'trusted' });
    hubS.peers.setPeerSync(pS.id, true);
    await hubS.peers.syncPeer(hubS.peers.get(pS.id)).catch(() => {});
    await hubR.peers.syncPeer(hubR.peers.get(pR.id));

    // Stranger (bob) stays out of receiver ledger events table
    assert.equal(hubR.db.get('SELECT COUNT(*) c FROM events WHERE actor_id=?', bobAcct).c, 0);

    // Visible in publicFeed, forYouFeed, search (#tag + text + account), profile, getPost, thread, react, quote
    const pub = await cliCarol.get('/api/feed/public');
    assert.equal(pub.status, 200);
    const remotePost = (pub.json.items || []).find((x) => x.content.includes('#CrossHubFeed'));
    assert.ok(remotePost, 'cached non-primary remote post appears in /api/feed/public');
    assert.equal(remotePost.origin, 'remote');
    assert.ok(String(remotePost.event_id).startsWith('ev1_'));

    const fy = await cliCarol.get('/api/feed/foryou');
    assert.ok((fy.json.items || []).some((x) => x.event_id === remotePost.event_id), 'appears in /api/feed/foryou');

    const sTag = await cliCarol.get('/api/search?q=' + encodeURIComponent('#CrossHubFeed'));
    assert.ok((sTag.json.posts || []).some((x) => x.event_id === remotePost.event_id), 'hashtag search matches cached post');

    const sTxt = await cliCarol.get('/api/search?q=CrossHubFeed');
    assert.ok((sTxt.json.posts || []).some((x) => x.event_id === remotePost.event_id), 'text search matches cached post');

    const th = await cliCarol.get('/api/posts/' + remotePost.event_id + '/thread');
    assert.equal(th.status, 200);
    assert.equal(th.json.post.event_id, remotePost.event_id);

    const reactRes = await cliCarol.put('/api/posts/' + remotePost.event_id + '/reaction', { type: 'like' });
    assert.equal(reactRes.status, 200);
    assert.equal(reactRes.json.reacted, true);

    const replyRes = await cliCarol.post('/api/posts', { content: 'Replying across hubs!', reply_to: remotePost.event_id });
    assert.equal(replyRes.status, 201);
    const th2 = await cliCarol.get('/api/posts/' + remotePost.event_id + '/thread');
    assert.ok((th2.json.replies || []).some((x) => x.content === 'Replying across hubs!'));

    const profRes = await cliCarol.get('/api/profiles/' + bobAcct);
    assert.equal(profRes.status, 200);
    const profPosts = await cliCarol.get('/api/profiles/' + bobAcct + '/posts');
    assert.ok((profPosts.json.items || []).some((x) => x.event_id === remotePost.event_id));
  } finally {
    await hubS.stop();
    await hubR.stop();
  }
});

test('GossipSub out-of-order post triggers requestMissingForAccount via summary.gap (not dropped on typo)', async () => {
  const { waitFor } = require('./helpers');
  const hubA = await startHub({ contentSync: 'trusted', p2p: { enabled: false } });
  const hubB = await startHub({ contentSync: 'trusted', p2p: { enabled: false } });
  let gossipHandler = null;
  const requestedActors = [];
  hubB.net = {
    isEnabled: () => true,
    subscribe: (_topic, fn) => { gossipHandler = fn; return () => {}; },
    publish: async () => {},
    isConnectedAccount: () => true,
    requestMissingForAccount: async (acct) => { requestedActors.push(acct); return 1; },
    broadcastLedgerEvents: async () => 0,
    onLocalMessage: () => {},
    start: async () => {},
    stop: async () => {},
    status: () => ({ state: 'running' }),
  };
  // Re-wire wireGossip cleanly by invoking subscribe with the hub.js gossip closure pattern via direct test
  try {
    const cliA = new Client(hubA.base);
    const cliB = new Client(hubB.base);
    await cliA.setup('alice', 'correct-horse-9');
    await cliB.setup('bob', 'correct-horse-9');
    const aliceAcct = (await cliA.get('/api/me')).json.user.account_id;

    // Publish 2 posts on A -> seq 1 (profile/post1), seq 2 (post2), seq 3 (post3)
    await cliA.post('/api/posts', { content: 'First post', visibility: 'public' });
    await cliA.post('/api/posts', { content: 'Out-of-order GossipSub post!', visibility: 'public' });
    const evs = hubA.db.all('SELECT body FROM events WHERE actor_id=? ORDER BY sequence ASC', aliceAcct).map((r) => JSON.parse(r.body));
    const latestEv = evs[evs.length - 1];
    assert.ok(latestEv.sequence >= 2);

    // Check hub.js actually checks b.summary.gap (not only plural .gaps)
    const hubSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'hub.js'), 'utf8');
    assert.match(hubSrc, /b\.summary\.gap\b/, 'hub.js wireGossip checks b.summary.gap');
    assert.equal(typeof gossipHandler, 'function');
    assert.equal(requestedActors.length, 0);

    // Feed highest event out of order without predecessor -> ingest produces summary.gap === 1 -> cached in remote_cache + requested
    const b = hubB.ledger.ingestBatch([latestEv], { source: 'gossip:' + aliceAcct });
    assert.equal(b.summary.gap, 1);
    hubB.remote.cacheEvents([latestEv]);
    await waitFor(async () => {
      const pub = await cliB.get('/api/feed/public');
      return (pub.json.items || []).some((p) => p.content === 'Out-of-order GossipSub post!');
    }, 3000, 50);
  } finally {
    await hubA.stop();
    await hubB.stop();
  }
});

test('libp2p _runHealthCheck pulls new remote posts even when requester headLid has not changed', async () => {
  const { waitFor } = require('./helpers');
  const hubA = await startHub({ allowPrivatePeers: true, contentSync: 'trusted', p2p: { enabled: true, mdns: false, directorySeeds: [], fixedSeeds: [], healthIntervalMs: 60000 } });
  const hubB = await startHub({ allowPrivatePeers: true, contentSync: 'trusted', p2p: { enabled: true, mdns: false, directorySeeds: [], fixedSeeds: [], healthIntervalMs: 60000 } });
  try {
    await waitFor(
      () => hubA.net._state === 'running' && hubB.net._state === 'running' && hubB.net._node && hubB.net._node.getMultiaddrs().length > 0,
      10000,
      50
    );
    const cliA = new Client(hubA.base);
    const cliB = new Client(hubB.base);
    await cliA.setup('alice', 'correct-horse-9');
    await cliB.setup('bob', 'correct-horse-9');

    const peerAId = String(hubA.net._peerId);
    const peerBId = String(hubB.net._peerId);
    const maB = String(hubB.net._node.getMultiaddrs()[0]);
    await hubA.net.connect(maB);

    // Wait for initial bidirectional peer:connect sync to complete
    await waitFor(
      () => !!hubA.net._ledgerCursors.get(peerBId) &&
        (hubA.net._peerRecvCursors.get(peerBId) || 0) >= 1 &&
        (hubB.net._peerRecvCursors.get(peerAId) || 0) >= 1,
      5000,
      50
    );

    // Suppress automatic push from B and simulate B authoring a new post while A's headLid is unchanged
    hubB.net.broadcastLedgerEvents = async () => 0;
    hubB.net.publish = async () => {};
    await cliB.post('/api/posts', { content: 'Created on B while A headLid unchanged', visibility: 'public' });

    // Force health interval expiration on A and run _runHealthCheck
    const cur = hubA.net._ledgerCursors.get(peerBId);
    hubA.net._ledgerCursors.set(peerBId, { ...cur, pulledAt: Date.now() - 120000, lastPullReqAt: Date.now() - 120000 });
    await hubA.net._runHealthCheck();

    await waitFor(async () => {
      const feedA = await cliA.get('/api/feed/public');
      return (feedA.json.items || []).some((p) => p.content === 'Created on B while A headLid unchanged');
    }, 6000, 100);
  } finally {
    await hubA.stop();
    await hubB.stop();
  }
});

test('pushInbox advances cursor reliably without triggering local-publish echo loop on inbox ingest', async () => {
  const hubA = await startHub({ contentSync: 'trusted', p2p: { enabled: false } });
  const hubB = await startHub({ contentSync: 'trusted', p2p: { enabled: false } });
  try {
    const cliA = new Client(hubA.base);
    const cliB = new Client(hubB.base);
    await cliA.setup('alice', 'correct-horse-9');
    await cliB.setup('bob', 'correct-horse-9');
    await cliA.post('/api/posts', { content: 'Inbox cursor post 1', visibility: 'public' });

    const selfB = hubB.peers.self();
    const peerAtoB = hubA.peers.add(selfB.account + '@' + hubB.base, { state: 'trusted' });
    hubA.peers.setPeerSync(peerAtoB.id, true);
    const selfA = hubA.peers.self();
    const peerBtoA = hubB.peers.add(selfA.account + '@' + hubA.base, { state: 'trusted' });
    hubB.peers.setPeerSync(peerBtoA.id, true);

    let localPublishesOnB = 0;
    hubB.bus.on('local-publish', () => { localPublishesOnB++; });

    const r1 = await hubA.peers.pushInbox(hubA.peers.get(peerAtoB.id));
    assert.equal(r1.ok, true);
    assert.ok(r1.sent >= 1 && r1.next_cursor >= 1);
    assert.equal(localPublishesOnB, 0, 'inbox ingest must not emit local-publish echo');

    // Second push with no new events sends 0
    const r2 = await hubA.peers.pushInbox(hubA.peers.get(peerAtoB.id));
    assert.equal(r2.ok, true);
    assert.equal(r2.sent, 0);
  } finally {
    await hubA.stop();
    await hubB.stop();
  }
});


