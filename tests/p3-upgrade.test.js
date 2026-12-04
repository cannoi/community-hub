'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { startHub, Client, waitFor, PNG, mp4, formWith } = require('./helpers');
const { detectLang, localReply } = require('../src/assistant');

const root = path.join(__dirname, '..');

test('P3-1: dm-v2 X3DH + Double Ratchet, forward secrecy, encrypted at-rest DMs, dm_media_grants, and v1 compat', async () => {
  const hubA = await startHub({ allowPrivatePeers: true, allowRegistration: true, p2p: { enabled: false } });
  const hubB = await startHub({ allowPrivatePeers: true, allowRegistration: true, p2p: { enabled: false } });
  try {
    const cliA = new Client(hubA.base);
    const cliB = new Client(hubB.base);
    await cliA.setup('alice', 'correct-horse-9');
    await cliB.setup('bob', 'correct-horse-9');
    const alice = (await cliA.get('/api/me')).json.user;
    const bob = (await cliB.get('/api/me')).json.user;

    // Create a 3rd user on hubA to verify dm_media_grants ACL denial
    const cliCharlie = new Client(hubA.base);
    const regC = await cliCharlie.post('/api/register', { username: 'charlie', password: 'correct-horse-9' });
    assert.ok([200, 201].includes(regC.status));

    // Peer hubA <-> hubB via HTTP transport and record verified account mapping
    const p1 = await cliA.post('/api/peers', { endpoint: `${bob.account_id}@${hubB.base}` });
    assert.ok([200, 201].includes(p1.status));
    const p2 = await cliB.post('/api/peers', { endpoint: `${alice.account_id}@${hubA.base}` });
    assert.ok([200, 201].includes(p2.status));
    await cliA.post('/api/sync');
    await cliB.post('/api/sync');

    // Verify /federation/v1/dm-key/:accountId exposes spk_pub + spk_sig (dm-spk-v2) alongside v1 dm_key_sig
    const keyRes = await fetch(`${hubB.base}/federation/v1/dm-key/${encodeURIComponent(bob.account_id)}`);
    assert.equal(keyRes.status, 200);
    const keyJson = await keyRes.json();
    assert.ok(keyJson.dm_pub && keyJson.dm_key_sig, 'v1 DM key fields preserved');
    assert.ok(keyJson.spk_pub && keyJson.spk_sig, 'v2 signed prekey exposed');

    // Alice attaches PNG media + sends m0 (X3DH init) and m1 (symmetric chain step)
    const up = await cliA.post('/api/media', null, { form: formWith(PNG, 'secret.png') });
    assert.ok([200, 201].includes(up.status));
    const mediaHash = up.json.hash;

    const secret0 = 'secret-v2-m0-' + crypto.randomBytes(6).toString('hex');
    const secret1 = 'secret-v2-m1-' + crypto.randomBytes(6).toString('hex');
    const r0 = await cliA.post('/api/messages', { recipient: bob.account_id, content: secret0, attachments: [mediaHash] });
    assert.equal(r0.status, 201);
    assert.equal(r0.json.protocol_v, 2);

    const r1 = await cliA.post('/api/messages', { recipient: bob.account_id, content: secret1 });
    assert.equal(r1.status, 201);
    assert.equal(r1.json.protocol_v, 2);

    // Inspect raw DB storage on both hubs: plaintext NEVER stored unencrypted; protocol_v === 2
    const rowA = hubA.db.get('SELECT * FROM direct_messages WHERE msg_id=?', r0.json.msg_id);
    const rowB0 = hubB.db.get('SELECT * FROM direct_messages WHERE msg_id=?', r0.json.msg_id);
    assert.equal(rowA.protocol_v, 2);
    assert.equal(rowB0.protocol_v, 2);
    assert.equal(rowA.content.includes(secret0), false, 'sender DB row content must be encrypted at rest');
    assert.equal(rowB0.content.includes(secret0), false, 'recipient DB row content must be encrypted at rest');
    assert.equal(rowB0.ciphertext.includes(secret0), false, 'wire ciphertext must not contain plaintext');

    const m0MsgId = r0.json.msg_id;
    const m0CipherJson = rowB0.ciphertext;
    const m0Aad = `${alice.account_id}:${bob.account_id}:${m0MsgId}`;

    // Verify dm_media_grants allows sender & recipient, rejects uninvolved 3rd user
    const grantAlice = hubA.db.get('SELECT 1 ok FROM dm_media_grants WHERE media_hash=? AND account_id=?', mediaHash, alice.account_id);
    const grantBob = hubA.db.get('SELECT 1 ok FROM dm_media_grants WHERE media_hash=? AND account_id=?', mediaHash, bob.account_id);
    assert.ok(grantAlice && grantBob, 'dm_media_grants should record both sender and recipient');

    assert.equal((await cliA.get(`/media/${mediaHash}`)).status, 200);
    assert.equal((await cliCharlie.get(`/media/${mediaHash}`)).status, 404);

    // Bob replies r0, Alice replies m2 -> advances DH ratchet on both sides
    const bobReply0 = await cliB.post('/api/messages', { recipient: alice.account_id, content: 'bob-reply-dh-turn-0' });
    assert.equal(bobReply0.status, 201);
    assert.equal(bobReply0.json.protocol_v, 2);

    const aliceReply2 = await cliA.post('/api/messages', { recipient: bob.account_id, content: 'alice-after-dh-turn-2' });
    assert.equal(aliceReply2.status, 201);
    assert.equal(aliceReply2.json.protocol_v, 2);

    // Forward-secrecy test: compromise Bob's post-ratchet session state and prove m0 CANNOT be decrypted
    const bobSessRow = hubB.db.get('SELECT state_enc FROM dm_sessions WHERE user_id=? AND peer_account_id=?', bob.id, alice.account_id);
    assert.ok(bobSessRow && bobSessRow.state_enc);
    assert.equal(bobSessRow.state_enc.includes('send_chain'), false, 'dm_sessions state must be sealed');
    const leakedLaterSession = JSON.parse(hubB.ks.openLocal(`dm-sess:${bob.id}:${alice.account_id}`, bobSessRow.state_enc));
    assert.throws(() => {
      hubB.ks.ratchetDecrypt(leakedLaterSession, JSON.parse(m0CipherJson), m0Aad);
    }, 'post-ratchet session compromise must not decrypt earlier message m0');

    // API conversation read unwraps all sealed messages cleanly on both sides
    const convA = await cliA.get(`/api/messages/${bob.account_id}`);
    assert.equal(convA.status, 200);
    assert.deepEqual(convA.json.messages.map((m) => m.content), [
      secret0,
      secret1,
      'bob-reply-dh-turn-0',
      'alice-after-dh-turn-2',
    ]);

    const convB = await cliB.get(`/api/messages/${alice.account_id}`);
    assert.equal(convB.status, 200);
    assert.deepEqual(convB.json.messages.map((m) => m.content), [
      secret0,
      secret1,
      'bob-reply-dh-turn-0',
      'alice-after-dh-turn-2',
    ]);

    // Legacy v1 compatibility + plaintext legacy row fallback
    const v1MsgId = crypto.randomBytes(16).toString('hex');
    const v1Created = Date.now();
    const v1Box = hubA.ks.encryptDM(alice.account_id, keyJson.dm_pub, 'legacy-v1-compat', `${alice.account_id}:${bob.account_id}:${v1MsgId}`);
    const v1Cipher = JSON.stringify(v1Box);
    const v1SigStr = `1|${v1MsgId}|${alice.account_id}|${bob.account_id}|${crypto.createHash('sha256').update(v1Cipher).digest('hex')}|${v1Created}`;
    const v1Env = {
      v: 1,
      msg_id: v1MsgId,
      sender_account: alice.account_id,
      sender_pub: hubA.ks.publicKey(alice.account_id),
      sender_username: 'alice',
      recipient_account: bob.account_id,
      box: v1Box,
      created_at: v1Created,
      sig: hubA.ks.sign(alice.account_id, 'dm-v1', v1SigStr),
    };
    const rV1 = hubB.dm.receiveEnvelope(v1Env);
    assert.equal(rV1.ok, true);
    assert.equal(rV1.protocol_v, 1);

    // Insert legacy unsealed plaintext row (protocol_v = 1) directly to verify openLocal legacy fallback
    const legacyId = 'legacy_' + crypto.randomBytes(6).toString('hex');
    hubB.db.run(
      `INSERT INTO direct_messages(user_id,peer_account_id,peer_username,msg_id,direction,ciphertext,content,created_at,status,encrypted,protocol_v)
       VALUES(?,?,?,?,'in','{}','unsealed-legacy-row',?,'delivered',1,1)`,
      bob.id, alice.account_id, 'alice', legacyId, Date.now() + 10
    );

    const convBAfter = await cliB.get(`/api/messages/${alice.account_id}`);
    assert.equal(convBAfter.status, 200);
    const contents = convBAfter.json.messages.map((m) => m.content);
    assert.ok(contents.includes('legacy-v1-compat'));
    assert.ok(contents.includes('unsealed-legacy-row'));
  } finally {
    await hubA.stop();
    await hubB.stop();
  }
});

test('P3-2: cross-hub libp2p streaming file share (/cannoi/file/1.0.0) enforces passcode, ACL, limit, and SHA-256', async () => {
  const hubA = await startHub({ allowPrivatePeers: true, p2p: { enabled: true, mdns: false, directorySeeds: [], fixedSeeds: [] } });
  const hubB = await startHub({ allowPrivatePeers: true, p2p: { enabled: true, mdns: false, directorySeeds: [], fixedSeeds: [] } });
  const hubC = await startHub({ allowPrivatePeers: true, p2p: { enabled: true, mdns: false, directorySeeds: [], fixedSeeds: [] } });
  try {
    await waitFor(
      () => hubA.net._state === 'running' && hubB.net._state === 'running' && hubC.net._state === 'running' &&
            hubA.net._node && hubA.net._node.getMultiaddrs().length > 0,
      10000,
      50
    );
    const cliA = new Client(hubA.base);
    const cliB = new Client(hubB.base);
    const cliC = new Client(hubC.base);
    await cliA.setup('alice', 'correct-horse-9');
    const bob = await cliB.setup('bob', 'correct-horse-9');
    await cliC.setup('charlie', 'correct-horse-9');

    // Create deterministic >150KB MP4 buffer (spans multiple 64KB libp2p stream chunks)
    const fileBuf = mp4(150 * 1024);
    for (let i = 24; i < fileBuf.length; i++) fileBuf[i] = (i * 31 + 7) & 0xff;
    const expectedHash = crypto.createHash('sha256').update(fileBuf).digest('hex');

    const up = await cliA.post('/api/media', null, { form: formWith(fileBuf, 'clip.mp4') });
    assert.ok([200, 201].includes(up.status));
    assert.equal(up.json.hash, expectedHash);

    const shareRes = await cliA.post('/api/p2p/files', {
      media_hash: expectedHash,
      name: 'chunked-clip.mp4',
      visibility: 'public',
      passcode: 'open-1234',
      max_downloads: 1,
    });
    assert.equal(shareRes.status, 201);
    const shareId = shareRes.json.item.id;

    // Recipient-scoped share targeting Bob only
    const rcptShareRes = await cliA.post('/api/p2p/files', {
      media_hash: expectedHash,
      name: 'bob-only.mp4',
      visibility: 'recipient',
      recipient: bob.account_id,
    });
    assert.equal(rcptShareRes.status, 201);
    const rcptShareId = rcptShareRes.json.item.id;

    const peerAId = String(hubA.net._peerId);
    const maA = String(hubA.net._node.getMultiaddrs()[0]);
    await hubB.net.connect(maA);
    await hubC.net.connect(maA);

    // 1. Wrong passcode rejected cleanly without incrementing downloads
    const badPass = await cliB.post('/api/p2p/files/remote-download', {
      peer_id: peerAId,
      share_id: shareId,
      passcode: 'wrong-pass',
    });
    assert.equal(badPass.status, 403);
    assert.equal(badPass.json.code, 'E_BAD_PASSCODE');
    const midCheck = await cliA.get(`/api/p2p/files/${shareId}`);
    assert.equal(midCheck.json.item.downloads, 0);

    // 2. Correct passcode streams full 150KB file over /cannoi/file/1.0.0 with exact bytes & SHA-256
    const goodDl = await cliB.post('/api/p2p/files/remote-download', {
      peer_id: peerAId,
      share_id: shareId,
      passcode: 'open-1234',
    });
    assert.equal(goodDl.status, 200);
    assert.equal(goodDl.headers.get('x-content-sha256'), expectedHash);
    assert.equal(Buffer.compare(goodDl.body, fileBuf), 0, 'remote downloaded bytes must match exactly');

    const afterCheck = await cliA.get(`/api/p2p/files/${shareId}`);
    assert.equal(afterCheck.json.item.downloads, 1);

    // 3. Max downloads (1) enforced on 2nd attempt
    const overLimit = await cliB.post('/api/p2p/files/remote-download', {
      peer_id: peerAId,
      share_id: shareId,
      passcode: 'open-1234',
    });
    assert.equal(overLimit.status, 410);
    assert.equal(overLimit.json.code, 'E_LIMIT_REACHED');

    // 4. Recipient-scoped share denies Charlie and allows signed Bob
    const charlieDenied = await cliC.post('/api/p2p/files/remote-download', {
      peer_id: peerAId,
      share_id: rcptShareId,
    });
    assert.equal(charlieDenied.status, 404);

    const bobAllowed = await cliB.post('/api/p2p/files/remote-download', {
      peer_id: peerAId,
      share_id: rcptShareId,
    });
    assert.equal(bobAllowed.status, 200);
    assert.equal(Buffer.compare(bobAllowed.body, fileBuf), 0);

    // 5. Corrupt file on hubA's disk -> integrity verification rejects download
    const shareRes2 = await cliA.post('/api/p2p/files', {
      media_hash: expectedHash,
      name: 'tamper-test.mp4',
      visibility: 'public',
    });
    assert.equal(shareRes2.status, 201);
    const absPath = hubA.media.pathFor(expectedHash);
    const origPerm = fs.statSync(absPath).mode;
    fs.chmodSync(absPath, 0o600);
    fs.writeFileSync(absPath, Buffer.from('corrupted-bytes'));
    fs.chmodSync(absPath, origPerm);

    const corruptDl = await cliB.post('/api/p2p/files/remote-download', {
      peer_id: peerAId,
      share_id: shareRes2.json.item.id,
    });
    assert.equal(corruptDl.status, 502);
    assert.equal(corruptDl.json.code, 'E_CORRUPT');
  } finally {
    await hubA.stop();
    await hubB.stop();
    await hubC.stop();
  }
});

test('P3-3: 7-language i18n full parity, offline assistant localization, and open-discovery Cloudflare UI guard', () => {
  // 1. i18n 7-language full parity + identical placeholders
  const sandbox = { document: { documentElement: {} }, localStorage: { getItem: () => null, setItem() {} }, navigator: { language: 'en' }, window: {} };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  const i18nSrc = fs.readFileSync(path.join(root, 'public', 'i18n.js'), 'utf8')
    .replace(/const dict = \{[^}]+\};/, (m) => m + ' window.__dict = dict;');
  vm.runInContext(i18nSrc, sandbox);
  const dict = sandbox.__dict;
  const langs = ['en', 'vi', 'zh', 'ja', 'ko', 'es', 'fr'];
  const enKeys = Object.keys(dict.en).sort();
  for (const lang of langs) {
    assert.deepEqual(Object.keys(dict[lang]).sort(), enKeys, `${lang} must match all en keys`);
    for (const k of enKeys) {
      assert.equal(typeof dict[lang][k] === 'string' && dict[lang][k].length > 0, true, `${lang}.${k} non-empty`);
      const phEn = (dict.en[k].match(/\{\w+\}/g) || []).sort();
      const phLang = (dict[lang][k].match(/\{\w+\}/g) || []).sort();
      assert.deepEqual(phLang, phEn, `placeholders match for ${lang}.${k}`);
    }
  }

  // 2. Offline assistant supports all 7 languages cleanly
  const probes = [
    ['en', 'How does P2P network sync work?'],
    ['vi', 'Mạng lưới P2P đồng bộ thế nào?'],
    ['zh', 'P2P 网络如何同步和保障隐私？'],
    ['ja', 'P2Pネットワークとプライバシーについて教えてください'],
    ['ko', 'P2P 네트워크 동기화와 개인정보 보호는 어떻게 작동하나요?'],
    ['es', '¿Cómo funciona la red P2P y la privacidad?'],
    ['fr', 'Comment fonctionne le réseau P2P et la confidentialité ?'],
  ];
  for (const [expectedLang, query] of probes) {
    assert.equal(detectLang(query), expectedLang);
    const reply = localReply(query, expectedLang);
    assert.equal(typeof reply, 'string');
    assert.ok(reply.length > 20, `localReply should be non-trivial for ${expectedLang}`);
  }

  // 3. UI hides Cloudflare P2P key nag unless last_error is missing_key or decrypt_failed
  const viewsSrc = fs.readFileSync(path.join(root, 'public', 'views.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  assert.ok(viewsSrc.includes("dirErr === 'missing_key' || dirErr === 'decrypt_failed'"));
  assert.ok(appSrc.includes("dirErr === 'missing_key' || dirErr === 'decrypt_failed'"));
});
