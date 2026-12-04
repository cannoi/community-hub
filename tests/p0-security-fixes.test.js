'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { Libp2pAdapter } = require('../src/net/p2p/libp2p-adapter');
const { Keystore } = require('../src/keystore');
const { startHub, Client, PNG, formWith, tmp } = require('./helpers');

test('P0-5: _applyLedgerSyncPayload rejects unsigned or spoofed account/bind_sig and unverified dm_pub', async () => {
  const hubA = await startHub({ p2p: { enabled: false } });
  const hubB = await startHub({ p2p: { enabled: false } });
  try {
    const cliA = new Client(hubA.base);
    const cliB = new Client(hubB.base);
    await cliA.setup('alice', 'correct-horse-9');
    await cliB.setup('bob', 'correct-horse-9');

    const adapterA = new Libp2pAdapter({ cfg: hubA.cfg, log: { debug() {}, info() {}, warn() {}, error() {} }, keyDir: hubA.cfg.keyDir, hub: hubA });
    const adapterB = new Libp2pAdapter({ cfg: hubB.cfg, log: { debug() {}, info() {}, warn() {}, error() {} }, keyDir: hubB.cfg.keyDir, hub: hubB });

    const validPayload = adapterA._buildLedgerSyncPayload(null, { needReply: false });
    assert.ok(validPayload && validPayload.account_pub && validPayload.account_sig);

    // 1. Missing account_pub / account_sig -> rejected
    const missingSig = { ...validPayload };
    delete missingSig.account_sig;
    delete missingSig.bind_sig;
    assert.equal(adapterB._applyLedgerSyncPayload(null, missingSig).rejected, 'E_BAD_ACCOUNT_SIG');

    // 2. Spoofed account ID claiming another identity's account with attacker's pubkey -> rejected
    const attackerKs = new Keystore(path.join(tmp('p0-attk1'), 'keys'));
    const attacker = attackerKs.generate();
    const spoofedAcct = {
      ...validPayload,
      account: validPayload.account, // Alice's account_id
      account_pub: attacker.pub,
      account_sig: attackerKs.sign(attacker.accountId, 'p2p-ledger-acct-v1', `${validPayload.account}|${validPayload.bind_ts}|${validPayload.bind_nonce}`),
    };
    assert.equal(adapterB._applyLedgerSyncPayload(null, spoofedAcct).rejected, 'E_BAD_ACCOUNT_SIG');

    // 3. Forged peer-binding (fromPeerId mismatch) -> rejected
    adapterB._node = {}; // simulate live node peer binding check
    const boundForPeer1 = {
      ...validPayload,
      bind_sig: hubA.ks.sign(hubA.peers.self().account, 'p2p-peer-bind-v1', `${validPayload.account}|12D3KooWPeerOne|${validPayload.bind_ts}|${validPayload.bind_nonce}`),
    };
    assert.equal(adapterB._applyLedgerSyncPayload('12D3KooWAttackerPeer', boundForPeer1).rejected, 'E_BAD_ACCOUNT_SIG');

    // 4. Valid peer-bound payload succeeds, but unsigned/forged dm_pub must NOT poison users.dm_pub
    adapterB._node = null;
    const rogueEncPub = attackerKs.ensureEncKey(attacker.accountId);
    const forgedDmPubPayload = {
      ...validPayload,
      dm_pub: rogueEncPub,
      dm_key_ts: Date.now(),
      dm_key_sig: 'bad-signature',
    };
    const okRes = adapterB._applyLedgerSyncPayload(null, forgedDmPubPayload);
    assert.equal(okRes.rejected, undefined);
    const aliceOnB = hubB.db.get('SELECT dm_pub FROM users WHERE account_id=?', validPayload.account);
    assert.notEqual(aliceOnB && aliceOnB.dm_pub, rogueEncPub, 'forged dm_pub must not overwrite or populate user key');
  } finally {
    await hubA.stop();
    await hubB.stop();
  }
});

test('P0-5: DirectMessages rejects mismatched sender_pub/sender_account and unsigned HTTP dm-key responses', async () => {
  const hubA = await startHub({ p2p: { enabled: false } });
  const hubB = await startHub({ p2p: { enabled: false } });
  let fakeKeyServer = null;
  try {
    const cliA = new Client(hubA.base);
    const cliB = new Client(hubB.base);
    await cliA.setup('alice', 'correct-horse-9');
    await cliB.setup('bob', 'correct-horse-9');

    const alice = hubA.db.get("SELECT * FROM users WHERE username='alice'");
    const bob = hubB.db.get("SELECT * FROM users WHERE username='bob'");
    const bobDmPub = hubB.dm.ensureUserDmKey(bob);
    const aliceDmPub = hubA.dm.ensureUserDmKey(alice);

    // 1. Spoofed sender_account using a different signer key
    const attackerKs = new Keystore(path.join(tmp('p0-attk2'), 'keys'));
    const attacker = attackerKs.generate();
    const msgId = crypto.randomBytes(16).toString('hex');
    const now = Date.now();
    const box = hubA.ks.encryptDM(alice.account_id, bobDmPub, 'spoofed?', `${alice.account_id}:${bob.account_id}:${msgId}`);
    const cipherJson = JSON.stringify(box);
    const envelope = {
      v: 1,
      msg_id: msgId,
      sender_account: alice.account_id, // Claiming to be Alice
      sender_pub: attacker.pub,           // Actually attacker's pubkey
      recipient_account: bob.account_id,
      box,
      created_at: now,
    };
    const signStr = `${envelope.v}|${msgId}|${alice.account_id}|${bob.account_id}|${crypto.createHash('sha256').update(cipherJson).digest('hex')}|${now}`;
    envelope.sig = attackerKs.sign(attacker.accountId, 'dm-v1', signStr);

    assert.throws(() => hubB.dm.receiveEnvelope(envelope), (e) => e.code === 'E_BAD_SIG');

    // 2. Remote /federation/v1/dm-key/:id with mismatched account_pub must be ignored by _resolveRecipientKey
    const fakeEncPub = attackerKs.ensureEncKey(attacker.accountId);
    fakeKeyServer = http.createServer((req, res) => {
      const ts = Date.now();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        account_id: alice.account_id,
        account_pub: attacker.pub, // wrong pubkey for alice.account_id
        dm_pub: fakeEncPub,
        dm_key_ts: ts,
        dm_key_sig: attackerKs.sign(attacker.accountId, 'dm-key-v1', `${alice.account_id}|${fakeEncPub}|${ts}`),
      }));
    });
    await new Promise((r) => fakeKeyServer.listen(0, '127.0.0.1', r));
    const fakePort = fakeKeyServer.address().port;
    hubB.peers.addContact(alice.account_id, `http://127.0.0.1:${fakePort}`, 'fake-peer');
    const resolved = await hubB.dm._resolveRecipientKey(alice.account_id, { refresh: true });
    assert.notEqual(resolved && resolved.dm_pub, fakeEncPub, 'spoofed dm-key endpoint must not poison recipient key');
    assert.ok(aliceDmPub);
  } finally {
    if (fakeKeyServer) await new Promise((r) => fakeKeyServer.close(r));
    await hubA.stop();
    await hubB.stop();
  }
});

test('P0-6: P2P file share does not consume max_downloads on aborted transfer and commits cleanly on complete download', async () => {
  const hub = await startHub({ p2p: { enabled: false } });
  try {
    const cli = new Client(hub.base);
    await cli.setup('alice', 'correct-horse-9');

    const up = await cli.post('/api/media', null, { form: formWith(PNG, 'tiny.png') });
    assert.equal(up.status, 200);
    const created = await cli.post('/api/p2p/files', {
      media_hash: up.json.hash,
      name: 'tiny.png',
      visibility: 'public',
      max_downloads: 1,
    });
    assert.equal(created.status, 201);
    const id = created.json.item.id;

    // Simulate prepared download that fails/aborts before finishing (no commitDownload call)
    const user = hub.db.get("SELECT * FROM users WHERE username='alice'");
    const prep = await hub.fileShare.prepareDownload(user, id, {});
    assert.equal(prep.sha256, up.json.hash);
    assert.equal(hub.fileShare.get(user, id).downloads, 0);

    // Now perform full HTTP download -> consumes the single download slot
    const dl1 = await fetch(`${hub.base}/api/p2p/files/${id}/download`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': cli.csrf,
        ...(cli.cookie ? { Cookie: cli.cookie } : {}),
        ...(cli.sessionToken ? { 'X-Hub-Session': cli.sessionToken } : {}),
      },
      body: JSON.stringify({}),
    });
    assert.equal(dl1.status, 200);
    const dlBuf = Buffer.from(await dl1.arrayBuffer());
    assert.equal(dlBuf.length, PNG.length);

    // Wait briefly for response finish hook persistence
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(hub.fileShare.get(user, id).downloads, 1);

    const dl2 = await cli.post(`/api/p2p/files/${id}/download`, {});
    assert.equal(dl2.status, 410);
  } finally {
    await hub.stop();
  }
});
