'use strict';
const netLog = require('../network-log');
/**
 * libp2p Connection + Discovery + NAT/Relay adapter
 * (Phase 1 repairs + Phase 2 DHT + Phase 3 AutoNAT / DCUtR / Circuit Relay v2).
 *
 * Phase 3 scope:
 *  - Circuit Relay v2 transport (dial/listen via relay)
 *  - Optional Circuit Relay server (opt-in only; never mandatory)
 *  - DCUtR hole punching
 *  - AutoNAT reachability detection
 *  - Relay bootstrap list + fallback tracking
 *
 * Honest limits: not every NAT topology supports direct connectivity.
 * Relay nodes are independently deployable; ordinary peers do not require them.
 */
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { isAccountId, accountIdFromPub, verify } = require('../../keystore');
const { fromB64u } = require('../../util');
const { NetworkAdapter } = require('../adapter/interface');
const { parseMultiaddr, checkDial, normalizeListen, denyPrivateHost } = require('./policy');
const { checkModules } = require('./availability');
const { LanRegistry } = require('./lan-registry');
const { createNullPlatformTransport } = require('./platform-transport');
const { LocalMessaging } = require('./local-messaging');
const { GossipFacade } = require('./gossip');
const { SyncEngine, canonicalSyncPayload } = require('./sync-engine');
const { NetworkStateManager, STATES } = require('./network-state');
const { SelfHealEngine, PEER_LIFECYCLE } = require('./self-heal');
const { normalizeDiscoveryDetail, peerIdFromAddr, multiaddrString } = require('./peer-info');
const { TrustEngine, TRUST } = require('./trust-engine');
const { DistributedIndex } = require('./distributed-index');
const { ShardCoordinator } = require('./index-replication');
const { ResourceGovernor, Libp2pIndexTransport, SEARCH_PROTOCOL } = require('./index-governor');
const { SearchService, FederatedSearch } = require('./federated-search');
const { PostIndexer, createContentProvider } = require('./post-indexer');
const indexCrypto = require('./index-crypto');
const { BootstrapManager } = require('./bootstrap/manager');
const { verifyPeerRecord, verifyPeerIdSignature } = require('./bootstrap/peer-record');
const compat = require('./libp2p-compat');

const DEFAULT_MAX_CONNECTIONS = 50;
const DEFAULT_DIAL_TIMEOUT_MS = 15000;
const LEDGER_SYNC_PROTOCOL = '/cannoi/ledger-sync/1.0.0';
const LEDGER_SYNC_MAX_BYTES = 512 * 1024;
const PEX_PROTOCOL = '/cannoi/pex/1.0.0';
const PEX_MAX_BYTES = 32 * 1024;
const PEX_COOLDOWN_MS = 30 * 1000;
const FILE_SHARE_PROTOCOL = '/cannoi/file/1.0.0';
const FILE_SHARE_MAX_REQ_BYTES = 8 * 1024;
const FILE_SHARE_DEFAULT_MAX_BYTES = 50 * 1024 * 1024;

function frameBuffer(buf) {
  const payload = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const hdr = Buffer.allocUnsafe(4);
  hdr.writeUInt32BE(payload.length, 0);
  return payload.length ? Buffer.concat([hdr, payload]) : hdr;
}

class StreamFrameReader {
  constructor(stream, maxTotalBytes = FILE_SHARE_DEFAULT_MAX_BYTES + 65536) {
    const src = stream && stream.source ? stream.source : stream;
    if (!src || typeof src[Symbol.asyncIterator] !== 'function') {
      const e = new Error('stream is not readable'); e.code = 'E_P2P_STREAM'; throw e;
    }
    this.it = src[Symbol.asyncIterator]();
    this.buf = Buffer.alloc(0);
    this.total = 0;
    this.maxTotalBytes = maxTotalBytes;
  }
  async _fill(need) {
    while (this.buf.length < need) {
      const { value, done } = await this.it.next();
      if (done) return false;
      const chunk = Buffer.from(value && value.subarray ? value.subarray() : value);
      this.total += chunk.length;
      if (this.total > this.maxTotalBytes) {
        const e = new Error('file stream exceeded max allowed size'); e.code = 'E_P2P_TOO_LARGE'; throw e;
      }
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    }
    return true;
  }
  async readFrame(maxFrameBytes = 1024 * 1024) {
    if (!(await this._fill(4))) return null;
    const len = this.buf.readUInt32BE(0);
    if (len > maxFrameBytes) {
      const e = new Error('frame exceeds limit'); e.code = 'E_P2P_TOO_LARGE'; throw e;
    }
    if (len === 0) {
      this.buf = this.buf.subarray(4);
      return Buffer.alloc(0);
    }
    if (!(await this._fill(4 + len))) {
      const e = new Error('unexpected EOF in file stream'); e.code = 'E_P2P_STREAM'; throw e;
    }
    const out = Buffer.from(this.buf.subarray(4, 4 + len));
    this.buf = this.buf.subarray(4 + len);
    return out;
  }
}

class Libp2pAdapter extends NetworkAdapter {
  /**
   * @param {{ cfg: object, log: object, keyDir?: string, httpPort?: function }} opts
   */
  constructor(opts) {
    super();
    this.cfg = opts.cfg || {};
    this.log = opts.log || { debug() {}, info() {}, warn() {}, error() {} };
    this.keyDir = opts.keyDir || (this.cfg.keyDir) || path.join(this.cfg.dataDir || './data', 'keys');
    this._node = null;
    this._peerId = null;
    this._starting = null;
    this._loadError = null;
    this._state = 'stopped';
    this._missing = [];
    this._note = null;
    this._privateKey = null;
    this._startedAt = null;
    this._lastDialError = null;
    this._dialProblems = new Map();
    this._addressVerified = false;
    this._discoveryEnabled = false;
    this._discoveryMissing = [];
    this._natRelayEnabled = false;
    this._natRelayMissing = [];
    this._relayServer = false;
    this._reachability = 'unknown'; // unknown | public | private
    this._relayConnections = 0;
    this._knownPeers = new Map();
    this._knownRelays = new Set(); // multiaddrs of relays
    this._peerAccounts = new Map(); // peerId -> accountId
    this._trustedPrivatePeers = new Set(); // peerIds explicitly allowed in private mode
    this._ledgerCursors = new Map(); // peerId -> { pushedLid, syncedAt, pulledAt, lastPullReqAt }
    this._peerRecvCursors = new Map(); // peerId -> highest contiguous cursor_end received
    this._lanRegistry = new LanRegistry();
    this._mdnsEnabled = false;
    this._lanMissing = [];
    this._platformTransports = {
      wifiDirect: createNullPlatformTransport('wifi-direct'),
      bluetooth: createNullPlatformTransport('bluetooth'),
    };
    this._import = opts.importModule || compat.defaultImporter; // injectable for tests
    this._localMessaging = new LocalMessaging({
      toPeer: (id) => compat.toPeerId(id, this._import),
      getNode: () => this._node,
      db: opts.db || null,
      log: this.log,
      localPeerId: () => (this._peerId ? String(this._peerId) : null),
    });
    this._gossip = new GossipFacade({
      getPubsub: () => (this._node && this._node.services && this._node.services.pubsub) || null,
      log: this.log,
      ratePerMin: (this.cfg.p2p && this.cfg.p2p.gossipRatePerMin) || 120,
      maxMessageSize: (this.cfg.p2p && this.cfg.p2p.gossipMaxMessageSize) || 65536,
      localPeerId: () => (this._peerId ? String(this._peerId) : null),
    });
    this._sync = new SyncEngine({
      db: opts.db || null,
      log: this.log,
      localPeerId: () => (this._peerId ? String(this._peerId) : null),
      signFn: (payload) => this._signPeerPayload(payload),
      verifyFn: (payload, sig, peerId) => verifyPeerIdSignature(peerId, payload, sig),
      requireSignature: !!opts.requireSyncSignature,
    });
    this._pexLastAt = new Map();
    this._pubsubEnabled = false;
    this._pubsubMissing = [];
    this._netState = new NetworkStateManager({
      log: this.log,
      dwellMs: (this.cfg.p2p && this.cfg.p2p.stateDwellMs) || 8000,
      recoverMs: (this.cfg.p2p && this.cfg.p2p.stateRecoverMs) || 5000,
      onTransition: (from, to) => {
        // When recovering or gaining path, flush offline queue
        if (to !== STATES.OFFLINE && this._localMessaging) {
          this._localMessaging.flush().catch(() => {});
        }
      },
    });
    this._onHttpPeers = typeof opts.onHttpPeers === 'function' ? opts.onHttpPeers : null;
    this._bootstrap = new BootstrapManager({
      cfg: {
        ...(this.cfg.p2p || {}),
        allowPrivate: !!(this.cfg.allowPrivatePeers || (this.cfg.p2p && this.cfg.p2p.allowPrivate)),
      },
      db: opts.db || null,
      log: this.log,
      getPeerId: () => (this._peerId ? String(this._peerId) : null),
      getMultiaddrs: () => this._advertisedMultiaddrs(),
      getLanPeers: () => this._lanRegistry ? this._lanRegistry.listLan() : [],
      getReachability: () => this._reachability || 'unknown',
      getConnectedPeerIds: () => {
        try {
          if (!this._node) return [];
          return this._node.getConnections().map((c) => String(c.remotePeer));
        } catch { return []; }
      },
      sign: (payload) => this._signPeerPayload(payload),
      onHttpPeers: (list) => { if (typeof this._onHttpPeers === 'function') this._onHttpPeers(list); },
      dial: async (ma) => {
        if (this._state !== 'running' || !this._node) {
          const e = new Error('not running'); e.code = 'E_P2P_NOT_RUNNING'; throw e;
        }
        return this._dialSafe(ma);
      },
    });
    this._healthTimer = null;
    this._reconnectTimer = null;
    this._trust = new TrustEngine({ log: this.log, maxPeers: 500 });
    this._db = opts.db || null;
    this._hub = opts.hub || null; this._search = null; this._searchIndexer = null; this._peerHints = null;
    this._indexCoordinator = null; this._indexTimer = null;
    this._distributedIndex = new DistributedIndex({ db: opts.db || null, localPeerId: () => (this._peerId ? String(this._peerId) : null), log: this.log, maxDocuments: (this.cfg.p2p && this.cfg.p2p.indexMaxDocuments) || 50000, maxBytes: (this.cfg.p2p && this.cfg.p2p.indexMaxBytes) || 64 * 1024 * 1024 });
    this._selfHeal = new SelfHealEngine({
      log: this.log,
      getPublicIp: () => this._detectOwnPublicIp(),
      onIpChanged: async (prev, next) => {
        this.cfg.publicIp = next;
        try {
          if (typeof this.refreshPublicEndpoint === 'function') {
            this.refreshPublicEndpoint({ publicIp: next });
          }
        } catch { /* ignore */ }
        this.log.info('p2p public IP changed ' + prev + ' -> ' + next);
      },
      requestReconnect: () => this._runReconnect(),
      requestRelayPass: async () => {
        // Prefer relay transport for next reconnect cycle
        try {
          if (this._netState && this._netState.forcePreferRelay) this._netState.forcePreferRelay();
        } catch { /* ignore */ }
        await this._runReconnect();
      },
    });
    this._httpPort = typeof opts.httpPort === 'function' ? opts.httpPort : () => Number((this.cfg && this.cfg.port) || 0);
  }

  /** Build a public dial address through the HTTP/WebSocket gateway (port = P2P_PUBLIC_PORT / public URL). */
  _advertisedMultiaddrs() {
    if (!this._peerId) return [];
    const p2pCfg = this.cfg.p2p || {};
    if (!p2pCfg.wsGateway) return [];
    let raw = String(this.cfg.publicUrl || process.env.HUB_PUBLIC_URL || process.env.PUBLIC_URL || '').trim();
    const pubPort = Number(p2pCfg.publicPort || 0);
    const pubIp = String(this.cfg.publicIp || process.env.PUBLIC_IP || '').trim();
    if (!raw && pubIp && pubPort > 0) raw = 'http://' + pubIp + ':' + pubPort;
    if (!raw) return [];
    try {
      const u = new URL(raw);
      if (u.pathname && u.pathname !== '/') return [];
      const secure = u.protocol === 'https:';
      if (!secure && u.protocol !== 'http:') return [];
      let port = u.port ? Number(u.port) : (secure ? 443 : 80);
      if (!u.port) {
        if (!(Number.isInteger(pubPort) && pubPort > 0 && pubPort <= 65535)) return [];
        port = pubPort;
      }
      if (!Number.isInteger(port) || port < 1 || port > 65535) return [];
      const host = net.isIP(u.hostname) === 4 ? 'ip4' : net.isIP(u.hostname) === 6 ? 'ip6' : 'dns4';
      const transport = secure ? '/tls/ws' : '/ws';
      return [`/${host}/${u.hostname}/tcp/${port}${transport}/p2p/${String(this._peerId)}`];
    } catch { return []; }
  }

  _signPeerPayload(payload) {
    if (!this._privateKey || typeof this._privateKey.sign !== 'function') return null;
    try {
      const sig = this._privateKey.sign(Buffer.from(String(payload), 'utf8'));
      if (sig && typeof sig.then === 'function') return null;
      return Buffer.from(sig).toString('base64');
    } catch { return null; }
  }

  bootstrapInfo() {
    const peerId = this._peerId ? String(this._peerId) : null;
    const multiaddrs = this._advertisedMultiaddrs();
    const p2pCfg = this.cfg.p2p || {};
    const localRecord = this._bootstrap ? this._bootstrap.getSignedLocalRecord() : null;
    const peers = (this._bootstrap ? this._bootstrap.listRegistry(50) : []).filter((r) => !peerId || r.peer_id !== peerId);
    return {
      network: 'cannoi', protocol: '1',
      status: this._state === 'running' ? (multiaddrs.length ? 'advertised' : 'address-unverified') : (this._state || 'stopped'),
      peer_id: peerId, multiaddrs,
      peers,
      record: localRecord,
      registered_at: localRecord ? localRecord.registered_at : null,
      expires_at: localRecord ? localRecord.expires_at : null,
      signature: localRecord ? localRecord.signature : null,
      p2p_public_port: p2pCfg.publicPort || null,
      address_verified: !!this._addressVerified,
      ws_gateway: !!p2pCfg.wsGateway,
      public_url: this.cfg.publicUrl || null,
      updated_at: new Date().toISOString(),
    };
  }

  refreshPublicEndpoint({ publicUrl, publicIp } = {}) {
    if (publicUrl) this.cfg.publicUrl = String(publicUrl).replace(/\/+$/, '');
    if (publicIp) this.cfg.publicIp = String(publicIp).trim();
    // Re-register bootstrap record with new multiaddrs when running
    try {
      if (this._bootstrap && this._peerId) {
        if (typeof this._bootstrap._refreshLocalRecord === 'function') {
          this._bootstrap._refreshLocalRecord();
        }
        if (typeof this._bootstrap._publishLocalRecord === 'function') {
          this._bootstrap._publishLocalRecord().catch(() => {});
        }
      }
    } catch (_) {}
    return this._advertisedMultiaddrs();
  }

    kind() { return 'p2p'; }
  isEnabled() { return true; }

  status() {
    try {
    let peers = 0;
    let listeners = 0;
    let relayConns = 0;
    try {
      if (this._node) {
        const conns = this._node.getConnections();
        peers = conns.length;
        listeners = this._node.getMultiaddrs().length;
        for (const c of conns) {
          try {
            const ma = c.remoteAddr && String(c.remoteAddr);
            if (ma && ma.includes('/p2p-circuit')) relayConns++;
          } catch { /* ignore */ }
        }
      }
    } catch { /* stopping */ }
    this._relayConnections = relayConns;
    let bootstrap = undefined;
    try { bootstrap = this._bootstrap ? this._bootstrap.status() : undefined; } catch { bootstrap = undefined; }
    return {
      kind: 'p2p',
      enabled: true,
      peers,
      listeners,
      known_peers: this._knownPeers.size,
      relay_connections: relayConns,
      known_relays: this._knownRelays.size,
      lan_peers: this._lanRegistry.listLan().length,
      mdns: this._mdnsEnabled,
      pending_local_messages: this._localMessaging ? this._localMessaging.pendingCount() : 0,
      outbox: this._localMessaging && this._localMessaging.stats ? this._localMessaging.stats() : undefined,
      pubsub: this._pubsubEnabled,
      sync: this._sync ? this._sync.stats() : undefined,
      distributed_index: this._distributedIndex ? this._distributedIndex.stats() : undefined,
      index_replication: this._indexCoordinator ? this._indexCoordinator.status({ limit: 20 }) : { enabled: false },
      federated_search: this._search ? { enabled: true, metrics: this._search.fed.metrics, service: this._search.service.metrics, indexer: this._searchIndexer ? this._searchIndexer.stats : undefined } : { enabled: false },
      network_state: this._netState ? this._netState.state() : 'OFFLINE',
      preferred_transport: this._netState ? this._netState.preferredTransport() : 'store_and_forward',
      bootstrap: bootstrap,
      state: this._state,
      peer_id: this._peerId ? String(this._peerId) : null,
      discovery: this._discoveryEnabled,
      discovery_missing: this._discoveryEnabled ? undefined : (this._discoveryMissing.length ? this._discoveryMissing.slice(0, 6) : undefined),
      nat_relay: this._natRelayEnabled,
      nat_relay_missing: this._natRelayEnabled ? undefined : (this._natRelayMissing.length ? this._natRelayMissing.slice(0, 6) : undefined),
      relay_server: this._relayServer,
      reachability: this._reachability,
      error: this._loadError ? String(this._loadError).slice(0, 120) : null,
      last_dial_error: (peers > 0 || (this._dialProblems && this._dialProblems.size > 0)) ? undefined : (this._lastDialError ? String(this._lastDialError).slice(0, 120) : undefined),
      problems: this._problemsList ? this._problemsList() : [],
      self_heal: this._selfHeal ? this._selfHeal.status() : undefined,
      trust: this._trust ? this._trust.status() : undefined,
      address_verified: !!this._addressVerified,
      missing: this._state === 'unavailable' ? this._missing.slice(0, 12) : undefined,
      note: this._note || undefined,
      started_at: this._startedAt || undefined,
    };
    } catch (e) {
      return {
        kind: 'p2p', enabled: true, peers: 0, listeners: 0, state: this._state || 'error',
        error: String(e && e.message || e).slice(0, 120),
      };
    }
  }

  wsBackend() {
    if (!this._node || this._state !== 'running') return null;
    try {
      for (const a of this._node.getMultiaddrs()) {
        const m = /^\/ip4\/127\.0\.0\.1\/tcp\/(\d+)\/ws(?:\/|$)/.exec(String(a));
        if (m) return { host: '127.0.0.1', port: Number(m[1]) };
      }
    } catch { /* not ready */ }
    return null;
  }

  async start() {
    if (this._state === 'running') return;
    if (this._starting) return this._starting;
    this._starting = this._doStart().finally(() => { this._starting = null; });
    return this._starting;
  }

  async _doStart() {
    const avail = await checkModules();
    if (!avail.ok) {
      this._state = 'unavailable';
      this._missing = avail.missing;
      this._loadError = null;
      this._discoveryEnabled = false;
      this._discoveryMissing = avail.discoveryMissing || [];
      this._natRelayEnabled = false;
      this._natRelayMissing = avail.natRelayMissing || [];
      this._mdnsEnabled = false;
      this._lanMissing = avail.lanMissing || [];
      this._note = 'libp2p packages not installed';
      this.log.warn('p2p unavailable: libp2p packages are not installed (' + avail.missing.join(', ') + '). HTTPS federation is unaffected.');
      try { this._bootstrap.start(); } catch { /* ignore */ }
      return;
    }
    this._discoveryMissing = avail.discoveryMissing || [];
    this._natRelayMissing = avail.natRelayMissing || [];
    this._lanMissing = avail.lanMissing || [];
    this._state = 'starting';
    this._loadError = null;
    this._note = null;
    try {
      this._pubsubMissing = avail.pubsubMissing || [];
      const mods = await this._loadModules({
        discovery: avail.discovery,
        natRelay: avail.natRelay || (avail.natRelayMissing && avail.natRelayMissing.length < 3),
        lan: avail.lan || (avail.lanMissing && avail.lanMissing.length === 0),
        pubsub: avail.pubsub || false,
      });
      const id = await this._loadOrCreateKey(mods);
      this._privateKey = id.privateKey;
      this._peerId = id.peerId;
      this._sync.requireSignature = true;
      const p2pCfg = this.cfg.p2p || {};
      const maxConn = Number(p2pCfg.maxConnections) > 0 ? Number(p2pCfg.maxConnections) : DEFAULT_MAX_CONNECTIONS;
      const dialTimeout = Number(p2pCfg.dialTimeoutMs) > 0 ? Number(p2pCfg.dialTimeoutMs) : DEFAULT_DIAL_TIMEOUT_MS;

      const lp = normalizeListen(p2pCfg.listen, {
        httpPort: Number(this._httpPort()) || 0,
        allowPublic: !!p2pCfg.allowPublicListen,
      });
      for (const r of lp.rejected) this.log.warn('p2p listen address rejected (' + r.code + '): ' + r.addr);

      // Circuit relay listen address (enables receiving relayed connections)
      const listenAddrs = [...lp.listen];
      if (mods.circuitRelayTransport && p2pCfg.relay !== false) {
        if (!listenAddrs.includes('/p2p-circuit')) listenAddrs.push('/p2p-circuit');
      }

      const allowPrivate = !!this.cfg.allowPrivatePeers || !!p2pCfg.lanOnly || p2pCfg.mdns !== false;
      const bootstrapAddrs = [];
      for (const raw of Array.isArray(p2pCfg.bootstrap) ? p2pCfg.bootstrap : []) {
        try {
          checkDial(parseMultiaddr(raw), { allowPrivate });
          bootstrapAddrs.push(raw);
        } catch (e) {
          this.log.warn('p2p bootstrap entry ignored (' + (e.code || 'invalid') + ')');
        }
      }
      // Known relay multiaddrs
      for (const raw of Array.isArray(p2pCfg.relayBootstrap) ? p2pCfg.relayBootstrap : []) {
        try {
          checkDial(parseMultiaddr(raw), { allowPrivate });
          this._knownRelays.add(raw);
          if (!bootstrapAddrs.includes(raw)) bootstrapAddrs.push(raw);
        } catch (e) {
          this.log.warn('p2p relay bootstrap ignored (' + (e.code || 'invalid') + ')');
        }
      }

      // --- transports ---
      const transports = [mods.webSockets()];
      if (mods.circuitRelayTransport && p2pCfg.relay !== false) {
        try {
          transports.push(mods.circuitRelayTransport());
          this._natRelayEnabled = true;
        } catch (e) {
          this.log.warn('p2p circuit relay transport init failed: ' + (e && e.message));
        }
      }

      // --- services ---
      const services = {
        identify: mods.identify(),
        ping: mods.ping(),
      };

      // DHT
      if (mods.kadDHT && p2pCfg.dht !== false) {
        try {
          services.dht = mods.kadDHT({
            clientMode: !!p2pCfg.dhtClientMode,
            protocol: p2pCfg.dhtProtocol || '/cannoi/kad/1.0.0',
          });
          this._discoveryEnabled = true;
        } catch (e) {
          this.log.warn('p2p DHT init failed: ' + (e && e.message));
          this._discoveryEnabled = false;
        }
      } else {
        this._discoveryEnabled = false;
        if (p2pCfg.dht !== false && this._discoveryMissing.length) {
          this.log.info('p2p discovery packages missing; DHT disabled');
        }
      }

      // AutoNAT
      if (mods.autoNAT && p2pCfg.autonat !== false) {
        try {
          services.autoNAT = mods.autoNAT();
        } catch (e) {
          this.log.warn('p2p AutoNAT init failed: ' + (e && e.message));
        }
      }

      // DCUtR (hole punching)
      if (mods.dcutr && p2pCfg.dcutr !== false) {
        try {
          services.dcutr = mods.dcutr();
        } catch (e) {
          this.log.warn('p2p DCUtR init failed: ' + (e && e.message));
        }
      }

      // Circuit Relay server (opt-in only)
      if (mods.circuitRelayServer && p2pCfg.relayServer === true) {
        try {
          const maxRes = Number(p2pCfg.relayMaxReservations) > 0 ? Number(p2pCfg.relayMaxReservations) : 15;
          services.circuitRelay = mods.circuitRelayServer({
            reservations: { maxReservations: maxRes },
          });
          this._relayServer = true;
          this.log.info('p2p Circuit Relay server enabled (maxReservations=' + maxRes + ')');
        } catch (e) {
          this.log.warn('p2p relay server init failed: ' + (e && e.message));
          this._relayServer = false;
        }
      }

      // GossipSub
      if (mods.gossipsub && p2pCfg.gossipsub !== false) {
        try {
          services.pubsub = mods.gossipsub({
            allowPublishToZeroTopicPeers: true,
            emitSelf: false,
          });
          this._pubsubEnabled = true;
        } catch (e) {
          this.log.warn('p2p GossipSub init failed: ' + (e && e.message));
          this._pubsubEnabled = false;
        }
      } else {
        this._pubsubEnabled = false;
        if (p2pCfg.gossipsub !== false && this._pubsubMissing.length) {
          this.log.info('p2p GossipSub package missing; pubsub disabled');
        }
      }

      // Peer discovery
      const peerDiscovery = [];
      if (mods.bootstrap && bootstrapAddrs.length > 0) {
        try {
          peerDiscovery.push(mods.bootstrap({ list: bootstrapAddrs }));
        } catch (e) {
          this.log.warn('p2p bootstrap discovery init failed: ' + (e && e.message));
        }
      }

      // mDNS — LAN discovery, independent of Internet / DHT / bootstrap
      if (mods.mdns && p2pCfg.mdns !== false) {
        try {
          const mdnsOpts = {
            interval: Number(p2pCfg.mdnsIntervalMs) > 0 ? Number(p2pCfg.mdnsIntervalMs) : 20000,
          };
          if (p2pCfg.mdnsServiceTag) mdnsOpts.serviceTag = p2pCfg.mdnsServiceTag;
          peerDiscovery.push(mods.mdns(mdnsOpts));
          this._mdnsEnabled = true;
          this.log.info('p2p mDNS LAN discovery enabled');
        } catch (e) {
          this.log.warn('p2p mDNS init failed: ' + (e && e.message));
          this._mdnsEnabled = false;
        }
      } else {
        this._mdnsEnabled = false;
        if (p2pCfg.mdns !== false && this._lanMissing.length) {
          this.log.info('p2p mDNS package missing; LAN discovery disabled');
        }
      }

      const nodeOpts = {
        privateKey: this._privateKey,
        addresses: { listen: listenAddrs },
        transports,
        connectionEncrypters: [mods.noise()],
        streamMuxers: [mods.yamux()],
        connectionGater: {
          denyDialMultiaddr: async (ma) => {
            try {
              const s = String(ma);
              // Always allow circuit relay multiaddrs
              if (s.includes('/p2p-circuit')) return false;
              return denyPrivateHost(s, allowPrivate);
            } catch { return true; }
          },
        },
        services,
        connectionManager: {
          maxConnections: maxConn,
          dialTimeout,
        },
      };
      if (peerDiscovery.length) nodeOpts.peerDiscovery = peerDiscovery;

      const node = await mods.createLibp2p(nodeOpts);

      node.addEventListener('peer:connect', (evt) => {
        try {
          const id = String(evt.detail);
          this._rememberPeer(id, null);
          const kp = this._knownPeers.get(id);
          if (kp) { kp.failures = 0; kp.nextDialAt = 0; }
          this.log.debug('p2p peer:connect ' + id.slice(0, 24));
          if (this._hub) {
            setTimeout(() => {
              const cur = this._ledgerCursors.get(id);
              const recvCur = this._peerRecvCursors.get(id) || 0;
              this.syncLedgerPeer(id, null, {
                needReply: true,
                fromLid: (cur && cur.pushedLid) || 0,
                wantAfterLid: recvCur,
              }).then((ok) => {
                if (!ok && this._node && this._state === 'running') {
                  setTimeout(() => {
                    const still = this._node && this._node.getConnections().some((c) => String(c.remotePeer) === id);
                    if (still) {
                      const c2 = this._ledgerCursors.get(id);
                      const r2 = this._peerRecvCursors.get(id) || 0;
                      this.syncLedgerPeer(id, null, {
                        needReply: true,
                        fromLid: (c2 && c2.pushedLid) || 0,
                        wantAfterLid: r2,
                      }).catch(() => {});
                    }
                  }, 1500).unref?.();
                }
              }).catch(() => {});
            }, 250).unref?.();
          }
          if (!this._isPrivateMode() || this._trustedPrivatePeers.has(id)) {
            setTimeout(() => { this.exchangePeers(id).catch(() => {}); }, 400).unref?.();
          }
        } catch { /* ignore */ }
      });
      node.addEventListener('peer:disconnect', (evt) => {
        try {
          const id = String(evt.detail);
          this._peerAccounts.delete(id);
          this.log.debug('p2p peer:disconnect ' + id.slice(0, 24));
        } catch { /* ignore */ }
      });
      node.addEventListener('peer:discovery', (evt) => {
        try {
          const norm = normalizeDiscoveryDetail(evt && evt.detail);
          if (!norm || !norm.id) return;
          const id = norm.id;
          if (this._isPrivateMode() && !this._trustedPrivatePeers.has(id)) {
            this.log.debug('p2p peer:discovery skipped in private mode ' + id.slice(0, 24));
            return;
          }
          const addrs = norm.multiaddrs || [];
          // Classify source: private/link-local addresses → LAN/mDNS
          const isLan = addrs.some((a) =>
            /\/ip4\/(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a) ||
            /\/ip6\/(::1|fe80:)/.test(a) ||
            a.includes('.local')
          );
          const source = isLan ? (this._mdnsEnabled ? 'mdns' : 'lan') : 'dht';
          this._rememberPeer(id, addrs);
          this._lanRegistry.upsert(id, { multiaddrs: addrs, source });
          this.log.debug('p2p peer:discovery ' + id.slice(0, 24) + ' source=' + source + ' addrs=' + addrs.length);
          if (addrs.length && this._state === 'running') {
            const ma = addrs.find((a) => a.includes('/ws') || a.includes('/wss') || a.includes('/tcp'));
            if (ma) this._dialSafe(ma + (ma.includes('/p2p/') ? '' : '/p2p/' + id)).catch(() => {});
          }
        } catch { /* ignore */ }
      });
      // AutoNAT reachability updates (if the service emits them)
      node.addEventListener('self:peer:update', () => {
        try {
          this._updateReachability();
        } catch { /* ignore */ }
      });

      await node.start();
      this._node = node;
      this._state = 'running';
      this._startedAt = new Date().toISOString();
      this._loadError = null;
      this._updateReachability();

      // Register protocol handlers BEFORE dialing peers so immediate inbound dials after peer:connect never hit unsupported protocol.
      try { await this._localMessaging.start(); } catch (e) { this.log.debug('local-msg start: ' + (e && e.message)); }
      try { await this._gossip.start(); } catch (e) { this.log.debug('gossip start: ' + (e && e.message)); }
      try { await this._startLedgerSync(); } catch (e) { this.log.debug('ledger-sync start: ' + (e && e.message)); }
      try { await this._startPex(); } catch (e) { this.log.debug('pex start: ' + (e && e.message)); }
      try { await this._startFileShare(); } catch (e) { this.log.debug('file-share start: ' + (e && e.message)); }

      for (const addr of bootstrapAddrs) {
        this._dialSafe(addr).catch(() => {});
      }
      // Dial known relays to obtain reservations
      for (const ra of this._knownRelays) {
        this._dialSafe(ra).catch(() => {});
      }

      try { this._bootstrap._refreshLocalRecord(); } catch { /* ignore */ }
      this._startBackgroundLoops(p2pCfg);
      try { await this._startIndexReplication(); } catch (e) { this.log.warn('index replication start: ' + (e && e.message)); }
      try { await this._startFederatedSearch(); } catch (e) { this.log.warn('federated search start: ' + (e && e.message)); }
      try { this._bootstrap.start(); } catch (e) { this.log.debug('bootstrap start: ' + (e && e.message)); }
      this._evaluateNetworkState();

      this.log.info(
        'p2p started peer=' + String(node.peerId).slice(0, 20) +
        ' listeners=' + node.getMultiaddrs().length +
        ' discovery=' + (this._discoveryEnabled ? 'dht' : 'off') +
        ' nat_relay=' + (this._natRelayEnabled ? 'on' : 'off') +
        ' relay_server=' + (this._relayServer ? 'on' : 'off') +
        ' mdns=' + (this._mdnsEnabled ? 'on' : 'off') +
        ' pubsub=' + (this._pubsubEnabled ? 'on' : 'off')
      );
    } catch (e) {
      this._state = 'error';
      this._loadError = e.message || String(e);
      this._node = null;
      this.log.warn('p2p start failed: ' + this._loadError);
      try { this._bootstrap.start(); } catch { /* ignore */ }
    }
  }

  async stop() {
    this._stopBackgroundLoops();
    try { await this._stopFederatedSearch(); } catch { /* ignore */ }
    try { await this._stopIndexReplication(); } catch { /* ignore */ }
    try { await this._stopPex(); } catch { /* ignore */ }
    try { await this._stopFileShare(); } catch { /* ignore */ }
    try { await this._stopLedgerSync(); } catch { /* ignore */ }
    try { await this._localMessaging.stop(); } catch { /* ignore */ }
    try { this._gossip.stop(); } catch { /* ignore */ }
    try { await this._bootstrap.stop(); } catch { /* ignore */ }
    if (this._starting) {
      try { await this._starting; } catch { /* ignore */ }
    }
    const prev = this._state;
    this._state = 'stopped';
    this._startedAt = null;
    this._reachability = 'unknown';
    try {
      this._netState.evaluate({
        peers: 0, directPeers: 0, relayPeers: 0, lanPeers: 0, knownRelays: 0,
        reachability: 'unknown', nodeRunning: false, pendingMessages: 0,
        mdnsEnabled: false, discoveryEnabled: false,
      });
    } catch { /* ignore */ }
    const n = this._node;
    this._node = null;
    if (n) {
      try { await n.stop(); } catch (e) { this.log.debug('p2p stop: ' + (e && e.message)); }
    }
    if (prev === 'running' || prev === 'starting') {
      this.log.info('p2p stopped');
    }
  }

  async listPeers() {
    if (!this._node || this._state !== 'running') return [];
    try {
      const conns = this._node.getConnections();
      return conns.map((c) => {
        const endpoint = (c.remoteAddr && c.remoteAddr.toString()) || undefined;
        const viaRelay = !!(endpoint && endpoint.includes('/p2p-circuit'));
        return {
          id: String(c.remotePeer),
          endpoint,
          meta: { status: c.status || 'open', via_relay: viaRelay },
        };
      });
    } catch {
      return [];
    }
  }

  listKnownPeers() {
    const out = [];
    for (const [id, info] of this._knownPeers) {
      out.push({
        id,
        multiaddrs: (info.multiaddrs || []).slice(0, 8),
        lastSeen: info.lastSeen,
        failures: info.failures || 0,
      });
    }
    return out;
  }

  listKnownRelays() {
    return [...this._knownRelays];
  }

  /** Peers discovered on the local network (mDNS / LAN). Works without Internet. */
  listLanPeers() {
    return this._lanRegistry.listLan();
  }

  /**
   * Platform transport handles (Wi-Fi Direct / Bluetooth).
   * Always available as null implementations until native clients plug in.
   * isAvailable() returns false on Node.js backend.
   */
  platformTransports() {
    return {
      wifiDirect: this._platformTransports.wifiDirect,
      bluetooth: this._platformTransports.bluetooth,
    };
  }

  /** Send a local/LAN message. Queues if peer unreachable. */
  async sendLocalMessage(toPeerId, type, payload) {
    return this._localMessaging.send(toPeerId, type, payload);
  }

  onLocalMessage(handler) {
    return this._localMessaging.onMessage(handler);
  }

  pendingLocalMessages() {
    return this._localMessaging.pendingCount();
  }

  async flushLocalMessages() {
    return this._localMessaging.flush();
  }

  outboxStats() {
    return this._localMessaging.stats();
  }

  listPendingMessages(limit = 50) {
    return this._localMessaging.listPending(limit);
  }

  async connect(peer) {
    const target = peer && typeof peer === 'object'
      ? (peer.multiaddr || peer.endpoint || peer.addr)
      : peer;
    // Circuit addresses contain /p2p-circuit — allow them through policy
    const isCircuit = String(target || '').includes('/p2p-circuit');
    if (!isCircuit) {
      checkDial(parseMultiaddr(target), { allowPrivate: !!this.cfg.allowPrivatePeers });
    } else {
      // Still parse for basic structure
      try { parseMultiaddr(String(target).split('/p2p-circuit')[0] + '/p2p/12D3KooWplaceholder000000000000000001'); } catch { /* best effort */ }
    }
    if (this._state !== 'running' || !this._node) {
      const err = new Error('p2p node is not running');
      err.code = 'E_P2P_NOT_RUNNING';
      throw err;
    }
    return this._dialSafe(target);
  }

  /**
   * Connect via a known relay when direct dial fails.
   * multiaddr form: /.../p2p/<relayPeerId>/p2p-circuit/p2p/<targetPeerId>
   */
  async connectViaRelay(targetPeerId, relayMultiaddr) {
    if (!targetPeerId || !relayMultiaddr) {
      const err = new Error('targetPeerId and relayMultiaddr required');
      err.code = 'E_P2P_BAD_ADDR';
      throw err;
    }
    const base = String(relayMultiaddr).replace(/\/$/, '');
    const circuit = base.includes('/p2p-circuit')
      ? base + '/p2p/' + targetPeerId
      : base + '/p2p-circuit/p2p/' + targetPeerId;
    return this.connect(circuit);
  }

  async disconnect(peerId) {
    if (!this._node || !peerId || this._state !== 'running') return;
    try {
      this._peerAccounts.delete(String(peerId));
      const conns = this._node.getConnections(peerId);
      for (const c of conns) {
        try { await c.close(); } catch { /* ignore */ }
      }
    } catch (e) {
      this.log.debug('p2p disconnect: ' + (e && e.message));
    }
  }

  _isPrivateMode() {
    return !!(this._hub && this._hub.peers && typeof this._hub.peers.networkMode === 'function' && this._hub.peers.networkMode() === 'private');
  }

  allowPrivatePeer(peerId, addrs = []) {
    if (!peerId) return;
    const pid = String(peerId);
    this._trustedPrivatePeers.add(pid);
    if (Array.isArray(addrs) && addrs.length) {
      this._rememberPeer(pid, addrs);
    }
  }

  isConnectedAccount(accountId) {
    if (!accountId || !this._node || this._state !== 'running') return false;
    try {
      for (const c of this._node.getConnections()) {
        if (this._peerAccounts.get(String(c.remotePeer)) === accountId) return true;
      }
    } catch { /* ignore */ }
    return false;
  }

  async disconnectCommunity(trustedPeerIds = []) {
    const trusted = new Set([...this._trustedPrivatePeers, ...(trustedPeerIds || []).filter(Boolean).map(String)]);
    if (this._bootstrap) {
      this._bootstrap._crawlEnabled = false;
      if (this._bootstrap._directory) {
        this._bootstrap._directory.urls = [];
        this._bootstrap._directory._registeredUntil = 0;
        this._bootstrap._directory._lastOkAt = 0;
      }
      this._bootstrap._localRecord = null;
      if (this._bootstrap.cfg) {
        this._bootstrap.cfg.directorySeeds = [];
        this._bootstrap.cfg.fixedSeeds = [];
        this._bootstrap.cfg.peerCrawl = false;
      }
    }
    for (const pid of [...this._knownPeers.keys()]) {
      if (!trusted.has(pid)) {
        this._knownPeers.delete(pid);
        this._ledgerCursors.delete(pid);
      }
    }
    let closed = 0;
    if (this._node && this._state === 'running') {
      try {
        const peerIds = [...new Set(this._node.getConnections().map((c) => String(c.remotePeer)))];
        for (const pid of peerIds) {
          if (!trusted.has(pid)) {
            await this.disconnect(pid);
            closed++;
          }
        }
      } catch { /* ignore */ }
    }
    return closed;
  }

  async findPeer(peerIdStr, timeoutMs = 15000) {
    if (!this._node || this._state !== 'running') return null;
    if (!this._discoveryEnabled || !this._node.services || !this._node.services.dht) return null;
    try {
      const mods = await this._loadModules({ discovery: true });
      if (typeof mods.peerIdFromString !== 'function') return null;
      const peerId = await mods.peerIdFromString(peerIdStr);
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), timeoutMs);
      try {
        if (this._node.peerRouting && typeof this._node.peerRouting.findPeer === 'function') {
          const info = await this._node.peerRouting.findPeer(peerId, { signal: ac.signal });
          if (info) {
            const addrs = (info.multiaddrs || []).map(String);
            this._rememberPeer(String(info.id || peerId), addrs);
            return { id: String(info.id || peerId), multiaddrs: addrs };
          }
        }
      } finally {
        clearTimeout(t);
      }
    } catch (e) {
      this.log.debug('p2p findPeer: ' + (e && e.message));
    }
    return null;
  }

  async publish(topic, data, opts) {
    return this._gossip.publish(topic, data, opts || {});
  }

  subscribe(topic, handler) {
    return this._gossip.subscribe(topic, handler);
  }

  async syncRange(peerId, query = {}) {
    const topic = (query && query.topic) || 'cannoi/events';
    const after = (query && query.after_seq) || 0;
    // Return local events the remote may be missing
    const events = this._sync.listSince(topic, after, (query && query.limit) || 200);
    return { events, topic, after_seq: after };
  }

  /** Append a signed/local sync event (policy: public|private|local). */
  appendSyncEvent(topic, body, opts) {
    return this._sync.append(topic, body, opts || {});
  }

  /** Ingest remote sync event with conflict resolution. */
  ingestSyncEvent(event) {
    return this._sync.ingest(event);
  }

  applySyncBatch(peerId, topic, events) {
    return this._sync.applySyncBatch(peerId, topic, events);
  }

  buildSyncRequest(peerId, topic) {
    return this._sync.buildSyncRequest(peerId, topic);
  }

  syncStats() {
    return this._sync.stats();
  }

  // Phase 5: local PUBLIC index and shard coordination primitives.
  indexPublicDocument(document, opts) { return this._distributedIndex.upsertDocument(document, opts || {}); }
  searchLocalIndex(query, opts) { return this._distributedIndex.searchLocal(query, opts || {}); }
  removeIndexedDocument(originPeer, contentId) { return this._distributedIndex.removeDocument(originPeer, contentId); }
  planIndexShardAssignments(shardIds, candidates, opts) { return this._distributedIndex.planAssignments(shardIds, candidates, opts || {}); }
  applyIndexShardManifest(manifest, opts) { return this._distributedIndex.applyShardManifest(manifest, opts || {}); }
  exportIndexShard(shardId, opts) { return this._distributedIndex.exportShard(shardId, opts || {}); }
  importIndexShardSnapshot(snapshot, opts) { return this._distributedIndex.importShardSnapshot(snapshot, opts || {}); }
  indexStats() { return this._distributedIndex.stats(); }

  // Phase 5 completion: live shard replication (opt-in via P2P_INDEX_REPLICATION=1 until the multi-machine gate passes).
  async _startIndexReplication() {
    const p2p = this.cfg.p2p || {};
    if (!p2p.indexReplication || this._indexCoordinator || !this._node || !this._peerId || !this._privateKey || !this._db) return false;
    const trust = { stateOf: (p) => this._trust.stateOf(p), allow: (p, a) => this._trust.allow(p, a), observe: (p, o) => this._trust.observe(p, o) };   // late-bound: the engine can be re-created
    const signer = indexCrypto.createLibp2pSigner({ privateKey: this._privateKey, peerId: String(this._peerId), importer: this._import });
    const transport = new Libp2pIndexTransport({ getNode: () => this._node, toPeer: (id) => compat.toPeerId(id, this._import), log: this.log });
    const governor = new ResourceGovernor({ dataDir: this.cfg.dataDir || '.', index: this._distributedIndex });
    this._indexCoordinator = new ShardCoordinator({ index: this._distributedIndex, db: this._db, transport, signer, localPeerId: String(this._peerId), trust, governor, log: this.log, config: { replicas: p2p.indexReplicas || 3 } });
    await this._indexCoordinator.start();
    this._indexTimer = setInterval(() => { this._indexCoordinator.tick({ candidates: null }).catch((e) => this.log.debug('index tick: ' + (e && e.message))); }, 2000);
    if (this._indexTimer.unref) this._indexTimer.unref();
    return true;
  }
  async _stopIndexReplication() {
    if (this._indexTimer) { clearInterval(this._indexTimer); this._indexTimer = null; }
    if (this._indexCoordinator) { const c = this._indexCoordinator; this._indexCoordinator = null; await c.stop({ graceful: true }); }
  }
  // Phase 6: federated search / Global Explore. Read-only toward the network, bounded, PUBLIC content only.
  async _startLedgerSync() {
    if (!this._hub || !this._node || typeof this._node.handle !== 'function') return false;
    await this._node.handle(LEDGER_SYNC_PROTOCOL, async (a, b) => {
      const { stream, connection } = compat.handlerArgs(a, b);
      try {
        const raw = (await compat.readStream(stream, LEDGER_SYNC_MAX_BYTES)).toString('utf8');
        let msg;
        try { msg = JSON.parse(raw); } catch { return; }
        if (!msg || msg.kind !== 'cannoi-ledger-sync-v1') return;
        const fromPeer = connection && connection.remotePeer ? String(connection.remotePeer) : null;
        const applied = this._applyLedgerSyncPayload(fromPeer, msg);
        if (applied && !applied.rejected && fromPeer) {
          if (msg.needReply) {
            const wantFrom = Number.isSafeInteger(msg.want_after_lid) && msg.want_after_lid >= 0 ? msg.want_after_lid : 0;
            this.syncLedgerPeer(fromPeer, null, { needReply: false, fromLid: wantFrom }).catch(() => {});
          }
          if (applied.gaps > 0 && !msg.gap_recovery) {
            this.syncLedgerPeer(fromPeer, null, { needReply: true, fromLid: 0, wantAfterLid: 0, gapRecovery: true }).catch(() => {});
          }
        }
      } catch (e) {
        this.log.debug('ledger-sync recv: ' + (e && e.message));
      }
    });
    return true;
  }

  async _stopLedgerSync() {
    if (this._node && typeof this._node.unhandle === 'function') {
      try { await this._node.unhandle(LEDGER_SYNC_PROTOCOL); } catch { /* ignore */ }
    }
  }

  _buildPexRecords(limit = 32) {
    const records = [];
    const seen = new Set();
    const localRec = this._bootstrap ? this._bootstrap.getSignedLocalRecord() : null;
    if (localRec && verifyPeerRecord(localRec, { requireSignature: true }).ok && Array.isArray(localRec.multiaddrs) && localRec.multiaddrs.length) {
      records.push(localRec);
      seen.add(localRec.peer_id);
    }
    const list = this._bootstrap ? this._bootstrap.listRegistry(limit) : [];
    for (const r of list) {
      if (!r || !r.peer_id || seen.has(r.peer_id)) continue;
      if (!verifyPeerRecord(r, { requireSignature: true }).ok) continue;
      records.push(r);
      seen.add(r.peer_id);
      if (records.length >= limit) break;
    }
    return records;
  }

  async _startPex() {
    if (!this._node || typeof this._node.handle !== 'function') return false;
    await this._node.handle(PEX_PROTOCOL, async (a, b) => {
      const { stream, connection } = compat.handlerArgs(a, b);
      try {
        if (this._isPrivateMode()) {
          const fromPeer = connection && connection.remotePeer ? String(connection.remotePeer) : '';
          if (!this._trustedPrivatePeers.has(fromPeer)) return;
        }
        const raw = (await compat.readStream(stream, PEX_MAX_BYTES)).toString('utf8');
        let msg = {};
        try { msg = JSON.parse(raw || '{}'); } catch { msg = {}; }
        if (Array.isArray(msg.records) && this._bootstrap) {
          this._bootstrap.acceptExchange(msg.records.slice(0, 32), {
            requireSignature: true,
            allowPrivate: !!this.cfg.allowPrivatePeers,
          });
        }
        const reply = { kind: 'cannoi-pex-v1', records: this._buildPexRecords(32) };
        await compat.writeStream(stream, Buffer.from(JSON.stringify(reply), 'utf8'));
      } catch (e) {
        this.log.debug('pex recv: ' + (e && e.message));
      } finally {
        try { await stream.close(); } catch { /* ignore */ }
      }
    });
    return true;
  }

  async _stopPex() {
    if (this._node && typeof this._node.unhandle === 'function') {
      try { await this._node.unhandle(PEX_PROTOCOL); } catch { /* ignore */ }
    }
  }

  async exchangePeers(remotePeerId) {
    if (!this._node || this._state !== 'running' || !remotePeerId || !this._bootstrap) return { sent: 0, received: 0, accepted: 0 };
    const pid = String(remotePeerId);
    if (pid === String(this._peerId || '')) return { sent: 0, received: 0, accepted: 0 };
    if (this._isPrivateMode() && !this._trustedPrivatePeers.has(pid)) return { sent: 0, received: 0, accepted: 0 };
    const now = Date.now();
    const last = this._pexLastAt.get(pid) || 0;
    if (now - last < PEX_COOLDOWN_MS) return { sent: 0, received: 0, accepted: 0, skipped: 'cooldown' };
    this._pexLastAt.set(pid, now);
    if (this._pexLastAt.size > 500) {
      const first = this._pexLastAt.keys().next().value;
      this._pexLastAt.delete(first);
    }
    const target = await compat.toPeerId(pid, this._import);
    const stream = await this._node.dialProtocol(target, PEX_PROTOCOL);
    const sendRecords = this._buildPexRecords(32);
    try {
      await compat.writeStream(stream, Buffer.from(JSON.stringify({ kind: 'cannoi-pex-v1', records: sendRecords }), 'utf8'));
      try { await compat.closeWrite(stream); } catch { /* ignore */ }
      const raw = (await compat.readStream(stream, PEX_MAX_BYTES)).toString('utf8');
      const reply = JSON.parse(raw || '{}');
      const incoming = Array.isArray(reply.records) ? reply.records.slice(0, 32) : [];
      const res = this._bootstrap.acceptExchange(incoming, {
        requireSignature: true,
        allowPrivate: !!this.cfg.allowPrivatePeers,
      });
      return { sent: sendRecords.length, received: incoming.length, accepted: res.accepted || 0 };
    } finally {
      try { await stream.close(); } catch { /* ignore */ }
    }
  }

  async _startFileShare() {
    if (!this._hub || !this._hub.fileShare || !this._node || typeof this._node.handle !== 'function') return false;
    await this._node.handle(FILE_SHARE_PROTOCOL, async (a, b) => {
      const { stream, connection } = compat.handlerArgs(a, b);
      const sendErr = async (code, error) => {
        try {
          await compat.writeStream(stream, frameBuffer(Buffer.from(JSON.stringify({ ok: false, code, error }), 'utf8')));
          await compat.closeWrite(stream);
        } catch { /* ignore */ }
      };
      try {
        const fromPeer = connection && connection.remotePeer ? String(connection.remotePeer) : '';
        if (this._isPrivateMode() && !this._trustedPrivatePeers.has(fromPeer)) {
          await sendErr('E_PRIVATE_MODE', 'Private mode active');
          return;
        }
        const raw = (await compat.readStream(stream, FILE_SHARE_MAX_REQ_BYTES)).toString('utf8');
        let req;
        try { req = JSON.parse(raw || '{}'); } catch { await sendErr('E_INVALID', 'Invalid file request'); return; }
        let verifiedAcct = null;
        if (req.requester_account) {
          const ts = Number(req.ts);
          let pubMatches = false;
          try { pubMatches = !!(req.requester_pub && accountIdFromPub(fromB64u(req.requester_pub)) === req.requester_account); } catch { pubMatches = false; }
          if (!pubMatches || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 60 * 1000 ||
              !verify(req.requester_pub, 'cannoi-file-req-v1', `${req.share_id}|${req.ts}`, req.sig)) {
            await sendErr('E_BAD_SIG', 'Invalid requester signature');
            return;
          }
          verifiedAcct = req.requester_account;
        }
        const prep = await this._hub.fileShare.prepareRemoteDownload({
          shareId: req.share_id,
          passcode: req.passcode || '',
          requesterAccount: verifiedAcct,
        });
        const hdr = {
          ok: true,
          id: prep.id,
          name: prep.name,
          mime: prep.mime,
          size: prep.size,
          sha256: prep.sha256,
          owner_account: prep.owner_account,
          owner_pub: prep.owner_pub,
          signature: prep.signature,
        };
        await compat.writeStream(stream, frameBuffer(Buffer.from(JSON.stringify(hdr), 'utf8')));
        await new Promise((resolve, reject) => {
          const rs = fs.createReadStream(prep.absPath, { highWaterMark: 65536 });
          let pending = Promise.resolve();
          rs.on('data', (chunk) => {
            rs.pause();
            pending = pending.then(() => compat.writeStream(stream, frameBuffer(chunk))).then(() => rs.resume()).catch(reject);
          });
          rs.on('error', reject);
          rs.on('end', () => {
            pending.then(() => compat.writeStream(stream, frameBuffer(Buffer.alloc(0)))).then(resolve).catch(reject);
          });
        });
        await compat.closeWrite(stream);
        prep.commitDownload();
      } catch (e) {
        const code = (e && e.code) || 'E_FILE_SHARE';
        const message = (e && e.message) || 'File share failed';
        await sendErr(code, message);
      } finally {
        try { await stream.close(); } catch { /* ignore */ }
      }
    });
    return true;
  }

  async _stopFileShare() {
    if (this._node && typeof this._node.unhandle === 'function') {
      try { await this._node.unhandle(FILE_SHARE_PROTOCOL); } catch { /* ignore */ }
    }
  }

  async fetchSharedFile(remotePeerId, shareId, { passcode = '', requesterAccount = null, maxBytes } = {}) {
    if (!this._node || this._state !== 'running') {
      const e = new Error('p2p node is not running'); e.code = 'E_P2P_NOT_RUNNING'; throw e;
    }
    const maxAllowed = Number(maxBytes || (this.cfg && this.cfg.maxUploadBytes) || FILE_SHARE_DEFAULT_MAX_BYTES);
    const target = await compat.toPeerId(String(remotePeerId), this._import);
    const stream = await this._node.dialProtocol(target, FILE_SHARE_PROTOCOL);
    try {
      const req = { share_id: String(shareId || ''), passcode: String(passcode || '') };
      if (requesterAccount && this._hub && this._hub.ks && this._hub.ks.has(requesterAccount)) {
        const ts = Date.now();
        req.requester_account = requesterAccount;
        req.requester_pub = this._hub.ks.publicKey(requesterAccount);
        req.ts = ts;
        req.sig = this._hub.ks.sign(requesterAccount, 'cannoi-file-req-v1', `${req.share_id}|${ts}`);
      }
      await compat.writeStream(stream, Buffer.from(JSON.stringify(req), 'utf8'));
      try { await compat.closeWrite(stream); } catch { /* ignore */ }

      const reader = new StreamFrameReader(stream, maxAllowed + 256 * 1024);
      const hdrBuf = await reader.readFrame(64 * 1024);
      if (!hdrBuf || !hdrBuf.length) {
        const e = new Error('Empty response from peer'); e.code = 'E_P2P_STREAM'; throw e;
      }
      const hdr = JSON.parse(hdrBuf.toString('utf8'));
      if (!hdr.ok) {
        const e = new Error(hdr.error || 'Remote share error'); e.code = hdr.code || 'E_NOT_FOUND'; throw e;
      }
      if (!Number.isFinite(hdr.size) || hdr.size < 0 || hdr.size > maxAllowed) {
        const e = new Error('Remote file size exceeds limit'); e.code = 'E_TOO_LARGE'; throw e;
      }
      if (!/^[0-9a-f]{64}$/.test(String(hdr.sha256 || ''))) {
        const e = new Error('Missing integrity digest'); e.code = 'E_CORRUPT'; throw e;
      }
      const chunks = [];
      let received = 0;
      const hash = crypto.createHash('sha256');
      while (true) {
        const frame = await reader.readFrame(512 * 1024);
        if (frame === null) {
          const e = new Error('File stream ended before EOF'); e.code = 'E_CORRUPT'; throw e;
        }
        if (frame.length === 0) break;
        received += frame.length;
        if (received > hdr.size) {
          const e = new Error('File stream exceeded declared size'); e.code = 'E_CORRUPT'; throw e;
        }
        hash.update(frame);
        chunks.push(frame);
      }
      if (received !== hdr.size || hash.digest('hex') !== hdr.sha256) {
        const e = new Error('File integrity verification failed'); e.code = 'E_CORRUPT'; throw e;
      }
      return {
        ok: true,
        id: hdr.id,
        name: hdr.name,
        mime: hdr.mime || 'application/octet-stream',
        size: hdr.size,
        sha256: hdr.sha256,
        buffer: Buffer.concat(chunks),
      };
    } finally {
      try { await stream.close(); } catch { /* ignore */ }
    }
  }

  _buildLedgerSyncPayload(eventsOverride = null, { needReply = true, fromLid = 0, wantAfterLid = undefined, gapRecovery = false } = {}) {
    const hub = this._hub;
    if (!hub || !hub.peers || !hub.ledger) return null;
    const self = hub.peers.self();
    if (!self) return null;
    let dmPub = null;
    try {
      const u = hub.db && hub.db.get("SELECT dm_pub FROM users WHERE account_id=?", self.account);
      if (u && u.dm_pub) dmPub = u.dm_pub;
    } catch { /* ignore */ }
    const allowEvents = hub.peers.contentMode && hub.peers.contentMode() === 'trusted';
    const cursorStart = Math.max(0, Number(fromLid) || 0);
    let cursorEnd = cursorStart;
    let hasMore = false;
    let events = [];
    if (allowEvents) {
      if (Array.isArray(eventsOverride)) {
        events = eventsOverride.slice(0, 50);
      } else {
        const rows = hub.ledger.eventsAfter(cursorStart, 51);
        hasMore = rows.length > 50;
        const page = hasMore ? rows.slice(0, 50) : rows;
        events = page.map((r) => r.event);
        if (page.length) cursorEnd = page[page.length - 1].lid;
      }
    }
    const bindTs = Date.now();
    const bindNonce = crypto.randomBytes(12).toString('base64url');
    const canSign = !!(hub.ks && hub.ks.has(self.account));
    const accountPub = canSign ? hub.ks.publicKey(self.account) : null;
    const localPeerStr = this._peerId ? String(this._peerId) : null;
    let bindSig = null;
    let accountSig = null;
    let dmKeyTs = null;
    let dmKeySig = null;
    if (canSign) {
      if (localPeerStr) {
        bindSig = hub.ks.sign(self.account, 'p2p-peer-bind-v1', `${self.account}|${localPeerStr}|${bindTs}|${bindNonce}`);
      } else {
        accountSig = hub.ks.sign(self.account, 'p2p-ledger-acct-v1', `${self.account}|${bindTs}|${bindNonce}`);
      }
      if (dmPub) {
        dmKeyTs = bindTs;
        dmKeySig = hub.ks.sign(self.account, 'dm-key-v1', `${self.account}|${dmPub}|${dmKeyTs}`);
      }
    }
    const payload = {
      kind: 'cannoi-ledger-sync-v1',
      needReply: !!needReply,
      account: self.account,
      account_pub: accountPub,
      bind_ts: bindTs,
      bind_nonce: bindNonce,
      ...(bindSig ? { bind_sig: bindSig } : {}),
      ...(accountSig ? { account_sig: accountSig } : {}),
      name: self.name || null,
      endpoint: self.endpoint || '',
      network_mode: hub.peers.networkMode ? hub.peers.networkMode() : 'community',
      dm_pub: dmPub,
      ...(dmKeySig ? { dm_key_ts: dmKeyTs, dm_key_sig: dmKeySig } : {}),
      cursor_start: cursorStart,
      cursor_end: cursorEnd,
      has_more: hasMore,
      events,
    };
    if (Number.isSafeInteger(wantAfterLid) && wantAfterLid >= 0) payload.want_after_lid = wantAfterLid;
    if (gapRecovery) payload.gap_recovery = true;
    return payload;
  }

  _applyLedgerSyncPayload(fromPeerId, msg) {
    const hub = this._hub;
    if (!hub || !hub.peers || !hub.ledger) return { accepted: 0, gaps: 0 };
    const localMode = hub.peers.networkMode ? hub.peers.networkMode() : 'community';
    const remoteMode = msg.network_mode === 'private' ? 'private' : (msg.network_mode === 'community' ? 'community' : null);
    let verifiedAccountPub = null;
    if (msg.account !== undefined && msg.account !== null) {
      if (!isAccountId(msg.account) || typeof msg.account_pub !== 'string') {
        return { accepted: 0, gaps: 0, rejected: 'E_BAD_ACCOUNT_SIG' };
      }
      let pubMatches = false;
      try { pubMatches = accountIdFromPub(fromB64u(msg.account_pub)) === msg.account; } catch { pubMatches = false; }
      const ts = Number(msg.bind_ts);
      const tsOk = Number.isFinite(ts) && Math.abs(Date.now() - ts) <= 10 * 60 * 1000;
      const nonce = typeof msg.bind_nonce === 'string' ? msg.bind_nonce : '';
      let sigOk = false;
      if (pubMatches && tsOk && nonce.length >= 8 && nonce.length <= 64) {
        if (this._node && fromPeerId) {
          sigOk = typeof msg.bind_sig === 'string' && verify(msg.account_pub, 'p2p-peer-bind-v1', `${msg.account}|${String(fromPeerId)}|${msg.bind_ts}|${nonce}`, msg.bind_sig);
        } else if (typeof msg.bind_sig === 'string' && fromPeerId) {
          sigOk = verify(msg.account_pub, 'p2p-peer-bind-v1', `${msg.account}|${String(fromPeerId)}|${msg.bind_ts}|${nonce}`, msg.bind_sig);
        } else if (!this._node && typeof msg.account_sig === 'string') {
          sigOk = verify(msg.account_pub, 'p2p-ledger-acct-v1', `${msg.account}|${msg.bind_ts}|${nonce}`, msg.account_sig);
        }
      }
      if (!sigOk) {
        return { accepted: 0, gaps: 0, rejected: 'E_BAD_ACCOUNT_SIG' };
      }
      verifiedAccountPub = msg.account_pub;
      if (fromPeerId) this._peerAccounts.set(String(fromPeerId), msg.account);
      if (remoteMode && hub.peers.setPeerNetworkMode) hub.peers.setPeerNetworkMode(msg.account, remoteMode);
      if (localMode === 'private' && remoteMode === 'community') {
        if (fromPeerId) this.disconnect(String(fromPeerId)).catch(() => {});
        return { accepted: 0, gaps: 0, rejected: 'E_COMMUNITY_HUB_REJECTED' };
      }
      if (hub.ledger.isBlocked && hub.ledger.isBlocked(msg.account)) {
        return { accepted: 0, gaps: 0, rejected: 'E_PEER_BLOCKED' };
      }
      if (hub.peers.ensureRemoteUser) hub.peers.ensureRemoteUser(msg.account, verifiedAccountPub, msg.name || null);
      if (typeof msg.dm_pub === 'string' && msg.dm_pub.length >= 40 && msg.dm_pub.length <= 80 && typeof msg.dm_key_sig === 'string') {
        const dmTs = Number(msg.dm_key_ts);
        const dmSigOk = Number.isFinite(dmTs) && Math.abs(Date.now() - dmTs) <= 24 * 3600 * 1000 &&
          verify(verifiedAccountPub, 'dm-key-v1', `${msg.account}|${msg.dm_pub}|${msg.dm_key_ts}`, msg.dm_key_sig);
        if (dmSigOk) {
          try {
            hub.db.run("UPDATE users SET pubkey=COALESCE(NULLIF(pubkey,''),?), dm_pub=? WHERE account_id=? AND status='remote'", verifiedAccountPub, msg.dm_pub, msg.account);
          } catch { /* ignore */ }
        }
      }
      if (msg.endpoint && localMode === 'community' && hub.peers.addContact) {
        try { hub.peers.addContact(msg.account, msg.endpoint, msg.name || null); } catch { /* ignore */ }
      }
    }
    if (!hub.peers.contentMode || hub.peers.contentMode() !== 'trusted') return { accepted: 0, gaps: 0 };
    const events = Array.isArray(msg.events) ? msg.events.slice(0, 100) : [];
    if (!events.length) return { accepted: 0, gaps: 0 };
    let accepted = 0;
    let cachedCount = 0;
    let gaps = 0;
    const directEvents = [];
    const relayedEvents = [];
    for (const ev of events) {
      if (!ev || typeof ev.actor_id !== 'string') continue;
      if (msg.account && ev.actor_id === msg.account) directEvents.push(ev);
      else relayedEvents.push(ev);
    }
    const inc = relayedEvents.length ? hub.peers.filterIncoming(relayedEvents) : { keep: [], cached: 0 };
    cachedCount += inc.cached || 0;
    const toIngest = [...directEvents, ...(inc.keep || [])];
    const gapFallback = [];
    if (toIngest.length) {
      const batch = hub.ledger.ingestBatch(toIngest, { source: 'libp2p:' + (fromPeerId || 'peer') });
      accepted += (batch.summary && batch.summary.accepted) || 0;
      gaps += (batch.summary && batch.summary.gap) || 0;
      const gapIds = new Set(batch.results.filter((r) => r.status === 'gap').map((r) => r.event_id));
      for (const ev of toIngest) if (ev && gapIds.has(ev.event_id)) gapFallback.push(ev);
    }
    if (gapFallback.length && hub.remote && typeof hub.remote.cacheEvents === 'function') {
      try {
        const cr = hub.remote.cacheEvents(gapFallback);
        if (cr && cr.accepted) cachedCount += cr.accepted;
      } catch { /* ignore */ }
    }
    if (fromPeerId) {
      const pid = String(fromPeerId);
      if (!msg.gap_recovery && gaps === 0 && Number.isSafeInteger(msg.cursor_end) && msg.cursor_end > 0) {
        const prevRecv = this._peerRecvCursors.get(pid) || 0;
        const cStart = Number.isSafeInteger(msg.cursor_start) ? msg.cursor_start : 0;
        if (cStart <= prevRecv && msg.cursor_end > prevRecv) {
          this._peerRecvCursors.set(pid, msg.cursor_end);
        }
      }
      const prevLedgerCur = this._ledgerCursors.get(pid) || { pushedLid: 0, syncedAt: 0 };
      this._ledgerCursors.set(pid, { ...prevLedgerCur, pulledAt: Date.now() });
    }
    if (accepted + cachedCount > 0) {
      if (hub.peers.interest && typeof hub.peers.interest.invalidate === 'function') hub.peers.interest.invalidate();
      if (hub.bus) hub.bus.emit('events', { accepted: accepted + cachedCount });
    }
    return { accepted, cached: cachedCount, gaps };
  }

  async _sendLedgerPayload(remotePeerId, payload) {
    const target = await compat.toPeerId(String(remotePeerId), this._import);
    const stream = await this._node.dialProtocol(target, LEDGER_SYNC_PROTOCOL);
    await compat.writeStream(stream, Buffer.from(JSON.stringify(payload), 'utf8'));
    try { await stream.close(); } catch { /* ignore */ }
  }

  async syncLedgerPeer(remotePeerId, eventsOverride = null, { needReply = true, fromLid = undefined, wantAfterLid = undefined, gapRecovery = false } = {}) {
    if (!this._hub || !this._node || this._state !== 'running' || !remotePeerId) return false;
    const pid = String(remotePeerId);
    if (pid === String(this._peerId || '')) return false;
    if (Array.isArray(eventsOverride)) {
      const payload = this._buildLedgerSyncPayload(eventsOverride, { needReply: false });
      if (!payload) return false;
      try {
        await this._sendLedgerPayload(pid, payload);
        return true;
      } catch (e) {
        this.log.debug('ledger-sync dial ' + pid.slice(0, 20) + ': ' + (e && e.message));
        return false;
      }
    }
    const prevCur = this._ledgerCursors.get(pid) || { pushedLid: 0, syncedAt: 0, pulledAt: 0, lastPullReqAt: 0 };
    let cursor = Number.isSafeInteger(fromLid) && fromLid >= 0 ? fromLid : (prevCur.pushedLid || 0);
    let maxPushed = prevCur.pushedLid || 0;
    const wantFrom = Number.isSafeInteger(wantAfterLid) && wantAfterLid >= 0 ? wantAfterLid : (this._peerRecvCursors.get(pid) || 0);
    try {
      for (let pageIdx = 0; pageIdx < 20; pageIdx++) {
        const sendNeedReply = pageIdx === 0 ? !!needReply : false;
        const payload = this._buildLedgerSyncPayload(null, {
          needReply: sendNeedReply,
          fromLid: cursor,
          wantAfterLid: sendNeedReply ? wantFrom : undefined,
          gapRecovery: pageIdx === 0 ? gapRecovery : false,
        });
        if (!payload) return false;
        await this._sendLedgerPayload(pid, payload);
        if (payload.cursor_end > maxPushed) maxPushed = payload.cursor_end;
        const now = Date.now();
        const latestCur = this._ledgerCursors.get(pid) || prevCur;
        this._ledgerCursors.set(pid, {
          ...latestCur,
          pushedLid: maxPushed,
          syncedAt: now,
          ...(sendNeedReply ? { lastPullReqAt: now } : {}),
        });
        if (!payload.has_more || payload.cursor_end <= cursor) break;
        cursor = payload.cursor_end;
      }
      return true;
    } catch (e) {
      this.log.debug('ledger-sync dial ' + pid.slice(0, 20) + ': ' + (e && e.message));
      return false;
    }
  }

  async requestMissingForAccount(accountId) {
    if (!accountId || !this._node || this._state !== 'running') return 0;
    let targets = [];
    try {
      const conns = this._node.getConnections();
      for (const c of conns) {
        const pid = String(c.remotePeer);
        if (this._peerAccounts.get(pid) === accountId) targets.push(pid);
      }
      if (!targets.length) targets = [...new Set(conns.map((c) => String(c.remotePeer)))].slice(0, 5);
    } catch { targets = []; }
    let asked = 0;
    for (const pid of targets) {
      if (await this.syncLedgerPeer(pid, null, { needReply: true, fromLid: 0, wantAfterLid: 0, gapRecovery: true })) asked++;
    }
    return asked;
  }

  async broadcastLedgerEvents(events = []) {
    if (!this._hub || !this._node || this._state !== 'running' || !Array.isArray(events) || !events.length) return 0;
    let sent = 0;
    let peerIds = [];
    try { peerIds = [...new Set(this._node.getConnections().map((c) => String(c.remotePeer)))]; } catch { peerIds = []; }
    for (const pid of peerIds.slice(0, 20)) {
      try { if (await this.syncLedgerPeer(pid, events, { needReply: false })) sent++; } catch { /* ignore */ }
    }
    return sent;
  }

  async _startFederatedSearch() {
    const p2p = this.cfg.p2p || {};
    if (p2p.federatedSearch === false || this._search || !this._node || !this._peerId || !this._privateKey || !this._db) return false;
    const trust = { stateOf: (p) => this._trust.stateOf(p), allow: (p, a) => this._trust.allow(p, a), observe: (p, o) => this._trust.observe(p, o) };
    const self = String(this._peerId); const presence = this.cfg.presence || {};
    const signer = indexCrypto.createLibp2pSigner({ privateKey: this._privateKey, peerId: self, importer: this._import });
    const transport = new Libp2pIndexTransport({ getNode: () => this._node, toPeer: (id) => compat.toPeerId(id, this._import), log: this.log, protocol: SEARCH_PROTOCOL });
    const governor = new ResourceGovernor({ dataDir: this.cfg.dataDir || '.', index: this._distributedIndex });
    const indexer = new PostIndexer({ db: this._db, index: this._distributedIndex, selfId: () => String(this._peerId || ''), region: presence.region || 'ZZ', log: this.log });
    const contentProvider = createContentProvider({ db: this._db });
    const remote = this._hub && this._hub.remote;
    const service = new SearchService({ index: this._distributedIndex, signer, selfId: self, trust, governor, isStillPublic: (id) => indexer.isStillPublic(id), contentProvider, replicaProvider: remote && remote.cachedPost ? (id) => remote.cachedPost(id) : null, log: this.log });
    const fed = new FederatedSearch({ index: this._distributedIndex, transport, signer, selfId: self, peers: () => this._searchPeers(), trust, governor,
      profile: { region: presence.region || '', languages: presence.languages || ['vi', 'en'] }, contentProvider, contentStore: remote || null, log: this.log,
      verifyEvents: (events) => (remote && typeof remote.cacheEvents === 'function' ? remote.cacheEvents(events) : 0) });
    await transport.start((from, msg) => service.handle(from, msg));
    indexer.start({ bus: this._hub && this._hub.bus });
    if (this._hub && this._hub.healing) this._hub.healing.attachIndexer(indexer);
    this._searchRefresh = setInterval(() => { fed.revalidate({ max: 10 }).catch(() => {}); }, 60000); if (this._searchRefresh.unref) this._searchRefresh.unref();
    this._search = { transport, service, fed, governor };
    this._searchIndexer = indexer;
    return true;
  }
  async _stopFederatedSearch() {
    if (this._searchRefresh) { clearInterval(this._searchRefresh); this._searchRefresh = null; }
    if (this._searchIndexer) { this._searchIndexer.stop(); this._searchIndexer = null; }
    if (this._search) { const s = this._search; this._search = null; try { await s.transport.stop(); } catch { /* ignore */ } }
  }
  /** Routing HINTS only: connected peers + bootstrap registry. Region/languages/topics are used when a record advertises them. */
  _searchPeers() {
    const out = new Map(); const add = (id, rec = {}) => { id = String(id || ''); if (!id || id === String(this._peerId) || out.has(id)) return; out.set(id, { peer_id: id, region: rec.region || 'ZZ', languages: rec.languages || [], topics: rec.topics || [] }); };
    try { for (const c of (this._node && this._node.getConnections ? this._node.getConnections() : [])) add(c.remotePeer); } catch { /* ignore */ }
    try { if (this._bootstrap && this._bootstrap.registry) for (const r of this._bootstrap.registry.list({ limit: 200 })) add(r.peer_id, r); } catch { /* ignore */ }
    if (typeof this._peerHints === 'function') { try { for (const r of this._peerHints() || []) add(r.peer_id, r); } catch { /* ignore */ } }
    for (const id of this._knownPeers.keys()) add(id);
    return [...out.values()].slice(0, 400);
  }
  /** Let the presence/directory layer supply region/languages/topics for routing (optional). */
  setSearchPeerHints(fn) { this._peerHints = typeof fn === 'function' ? fn : null; }
  /** Global Explore API surface (used by routes). Returns null when federated search is not running. */
  get federatedSearch() { return this._search ? this._search.fed : null; }
  searchIndexerSync() { return this._searchIndexer ? this._searchIndexer.syncAll() : null; }

  indexReplicationStatus() { return this._indexCoordinator ? this._indexCoordinator.status() : { enabled: false }; }
  /** Adopt plans from planIndexShardAssignments(); a planned primary then starts its (quorum) election. */
  async adoptIndexAssignments(plans) { return this._indexCoordinator ? this._indexCoordinator.adoptPlan(plans) : []; }
  /** Safe replica repair / rebalance given verified+trusted candidates ({peer_id,verified,trust_state,capacity}). */
  async rebalanceIndex(candidates) { return this._indexCoordinator ? this._indexCoordinator.rebalance(candidates) : { started: [], completed: [], aborted: [] }; }

  // ---------- internals ----------

  networkState() {
    return this._netState.snapshot();
  }

  preferredTransport() {
    return this._netState.preferredTransport();
  }

  registerBootstrapPeer(record) {
    if (!this._bootstrap || !record) return { accepted: 0 };
    return this._bootstrap.acceptExchange([record]);
  }

  bootstrapStatus() {
    return this._bootstrap.status();
  }

  bootstrapState() {
    return this._bootstrap.state();
  }

  _evaluateNetworkState() {
    let direct = 0, relay = 0, peers = 0;
    try {
      if (this._node) {
        const conns = this._node.getConnections();
        peers = conns.length;
        for (const c of conns) {
          try {
            const ma = c.remoteAddr && String(c.remoteAddr);
            if (ma && ma.includes('/p2p-circuit')) relay++;
            else direct++;
          } catch { direct++; }
        }
      }
    } catch { /* ignore */ }
    const signals = {
      peers,
      directPeers: direct,
      relayPeers: relay,
      lanPeers: this._lanRegistry ? this._lanRegistry.listLan().length : 0,
      knownRelays: this._knownRelays ? this._knownRelays.size : 0,
      reachability: this._reachability || 'unknown',
      nodeRunning: this._state === 'running' && !!this._node,
      pendingMessages: this._localMessaging ? this._localMessaging.pendingCount() : 0,
      mdnsEnabled: !!this._mdnsEnabled,
      discoveryEnabled: !!this._discoveryEnabled,
    };
    return this._netState.evaluate(signals);
  }

  _updateReachability() {
    if (!this._node) { this._reachability = 'unknown'; return; }
    try {
      const addrs = this._node.getMultiaddrs().map(String);
      const hasPublic = addrs.some((a) => {
        const m = /\/ip4\/([^/]+)/.exec(a);
        if (!m) return false;
        const ip = m[1];
        if (ip.startsWith('127.') || ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('172.')) return false;
        if (ip === '0.0.0.0') return false;
        return true;
      });
      const hasCircuit = addrs.some((a) => a.includes('/p2p-circuit'));
      if (hasPublic) this._reachability = 'public';
      else if (hasCircuit) this._reachability = 'private';
      else this._reachability = 'private';
    } catch {
      this._reachability = 'unknown';
    }
  }

  _rememberPeer(id, multiaddrs) {
    if (!id) return;
    const prev = this._knownPeers.get(id) || { multiaddrs: [], lastSeen: 0, failures: 0 };
    const merged = new Set(prev.multiaddrs || []);
    for (const a of multiaddrs || []) if (a) merged.add(String(a));
    this._knownPeers.set(id, {
      multiaddrs: [...merged].slice(0, 16),
      lastSeen: Date.now(),
      failures: prev.failures || 0,
    });
    if (this._knownPeers.size > 500) {
      const oldest = [...this._knownPeers.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen);
      for (let i = 0; i < 50; i++) this._knownPeers.delete(oldest[i][0]);
    }
  }

  _startBackgroundLoops(p2pCfg) {
    this._stopBackgroundLoops();
    const healthMs = Number(p2pCfg.healthIntervalMs) > 0 ? Number(p2pCfg.healthIntervalMs) : 30000;
    this._healthIntervalMs = healthMs;
    const reconnectMs = Number(p2pCfg.reconnectIntervalMs) > 0 ? Number(p2pCfg.reconnectIntervalMs) : 15000;

    this._healthTimer = setInterval(() => { this._runHealthCheck().catch(() => {}); }, healthMs);
    if (this._healthTimer.unref) this._healthTimer.unref();

    this._reconnectTimer = setInterval(() => { this._runReconnect().catch(() => {}); }, reconnectMs);
    if (this._reconnectTimer.unref) this._reconnectTimer.unref();
    try { this._selfHeal && this._selfHeal.start(Math.max(15000, reconnectMs)); } catch { /* ignore */ }
  }

  async _detectOwnPublicIp() {
    if (this.cfg && this.cfg.disablePublicIpDetection) return this.cfg.publicIp || null;
    try {
      const { detectPublicIp } = require('../public-ip');
      if (typeof detectPublicIp === 'function') {
        return await detectPublicIp({ dataDir: this.cfg.dataDir, envIp: this.cfg.publicIp });
      }
    } catch { /* ignore */ }
    return this.cfg.publicIp || null;
  }

  _stopBackgroundLoops() {
    if (this._healthTimer) { clearInterval(this._healthTimer); this._healthTimer = null; }
    if (this._reconnectTimer) { clearInterval(this._reconnectTimer); this._reconnectTimer = null; }
    try { this._selfHeal && this._selfHeal.stop(); } catch { /* ignore */ }
    this._trust = new TrustEngine({ log: this.log, maxPeers: 500 });
    this._selfHeal = new SelfHealEngine({
      log: this.log,
      getPublicIp: () => this._detectOwnPublicIp(),
      onIpChanged: async (prev, next) => {
        this.cfg.publicIp = next;
        try {
          if (typeof this.refreshPublicEndpoint === 'function') {
            this.refreshPublicEndpoint({ publicIp: next });
          }
        } catch { /* ignore */ }
        this.log.info('p2p public IP changed ' + prev + ' -> ' + next);
      },
      requestReconnect: () => this._runReconnect(),
      requestRelayPass: async () => {
        // Prefer relay transport for next reconnect cycle
        try {
          if (this._netState && this._netState.forcePreferRelay) this._netState.forcePreferRelay();
        } catch { /* ignore */ }
        await this._runReconnect();
      },
    });
  }

  async _runHealthCheck() {
    if (!this._node || this._state !== 'running') {
      this._netState.evaluate({
        peers: 0, directPeers: 0, relayPeers: 0, lanPeers: 0, knownRelays: 0,
        reachability: 'unknown', nodeRunning: false,
        pendingMessages: this._localMessaging ? this._localMessaging.pendingCount() : 0,
        mdnsEnabled: this._mdnsEnabled, discoveryEnabled: this._discoveryEnabled,
      });
      return;
    }
    try {
      this._updateReachability();
      this._evaluateNetworkState();
      if (this._localMessaging && this._localMessaging.pendingCount() > 0) {
        await this._localMessaging.flush().catch(() => {});
      }
      const conns = this._node.getConnections();
      const headLid = (this._hub && this._hub.ledger && this._hub.ledger.head().lid) || 0;
      const syncedInTick = new Set();
      for (const c of conns) {
        const id = String(c.remotePeer);
        try {
          if (this._node.services && this._node.services.ping) {
            await this._node.services.ping.ping(c.remotePeer);
          }
          this._rememberPeer(id, c.remoteAddr ? [String(c.remoteAddr)] : null);
          const info = this._knownPeers.get(id);
          if (info) info.failures = 0;
          if (this._hub && !syncedInTick.has(id)) {
            syncedInTick.add(id);
            const cur = this._ledgerCursors.get(id);
            const healthMs = this._healthIntervalMs || 30000;
            const lastPullTs = cur ? Math.max(cur.pulledAt || 0, cur.lastPullReqAt || 0) : 0;
            const pullDue = !cur || (Date.now() - lastPullTs >= healthMs);
            if (!cur || headLid > (cur.pushedLid || 0) || pullDue) {
              const recvCur = this._peerRecvCursors.get(id) || 0;
              await this.syncLedgerPeer(id, null, {
                needReply: pullDue,
                fromLid: cur ? (cur.pushedLid || 0) : 0,
                wantAfterLid: recvCur,
              }).catch(() => {});
            }
          }
        } catch {
          const info = this._knownPeers.get(id);
          if (info) info.failures = (info.failures || 0) + 1;
        }
      }
    } catch { /* ignore */ }
  }

  async _runReconnect() {
    if (!this._node || this._state !== 'running') return;
    const isPrivate = this._isPrivateMode();
    const connected = new Set();
    try {
      for (const c of this._node.getConnections()) connected.add(String(c.remotePeer));
    } catch { return; }

    const preferred = this._netState.preferredTransport();
    const allowPrivate = !!this.cfg.allowPrivatePeers || !!(this.cfg.p2p && this.cfg.p2p.lanOnly) || (this.cfg.p2p && this.cfg.p2p.mdns !== false);

    // Order: prefer LAN/direct addresses first; relays later unless RELAY_ONLY
    const tryLanDirectFirst = preferred === 'lan' || preferred === 'direct' || preferred === 'direct_or_relay' || preferred === 'any';
    const tryRelay = !isPrivate && (preferred === 'relay' || preferred === 'direct_or_relay' || preferred === 'any' || preferred === 'store_and_forward');

    const now = Date.now();
    if (tryLanDirectFirst) {
      for (const [id, info] of this._knownPeers) {
        if (isPrivate && !this._trustedPrivatePeers.has(id)) continue;
        if (connected.has(id)) continue;
        if ((info.failures || 0) > 5) continue;
        if (info.nextDialAt && info.nextDialAt > now) continue;
        const addrs = info.multiaddrs || [];
        for (const ma of addrs) {
          try {
            const full = ma.includes('/p2p/') ? ma : ma + '/p2p/' + id;
            if (full.includes('/p2p-circuit')) continue; // save for relay pass
            checkDial(parseMultiaddr(full), { allowPrivate });
            await this._dialSafe(full);
            info.failures = 0;
            info.nextDialAt = 0;
            break;
          } catch {
            info.failures = (info.failures || 0) + 1;
            info.nextDialAt = Date.now() + Math.min(30 * 60 * 1000, 5000 * (2 ** Math.min(7, info.failures - 1)));
          }
        }
      }
    }

    if (tryRelay) {
      for (const ra of this._knownRelays) {
        try {
          const pidMatch = /\/p2p\/([^/]+)$/.exec(ra);
          if (pidMatch && connected.has(pidMatch[1])) continue;
          await this._dialSafe(ra);
        } catch { /* ignore */ }
      }
      // Connect known peers via relay as last resort
      for (const [id, info] of this._knownPeers) {
        if (connected.has(id)) continue;
        if ((info.failures || 0) > 8) continue;
        for (const ra of this._knownRelays) {
          try {
            await this.connectViaRelay(id, ra);
            break;
          } catch { /* ignore */ }
        }
      }
    }
  }

  _classifyDialError(msg) {
    const s = String(msg || '');
    if (/does not match expected remote|peer id.*match|Payload peer id/i.test(s)) return 'wrong_peer';
    if (/same_public_ip/i.test(s)) return 'same_public_ip';
    if (/non-101|status code|Received network error|upgrade/i.test(s)) return 'ws_upgrade_failed';
    if (/ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|Could not connect|timed out|timeout/i.test(s)) return 'unreachable';
    if (/protocol|unsupported/i.test(s)) return 'protocol';
    return 'unreachable';
  }

  _recordDialProblem(key, code, message) {
    if (!this._dialProblems) this._dialProblems = new Map();
    this._dialProblems.set(String(key).slice(0, 160), { code, message: String(message).slice(0, 160), at: Date.now() });
    if (this._dialProblems.size > 40) {
      const first = this._dialProblems.keys().next().value;
      this._dialProblems.delete(first);
    }
  }

  _problemsList() {
    if (!this._dialProblems) return [];
    const byCode = new Map();
    for (const [, v] of this._dialProblems) {
      const b = byCode.get(v.code) || { code: v.code, count: 0, sample: v.message, at: v.at };
      b.count++;
      if (v.at > (b.at || 0)) { b.at = v.at; b.sample = v.message; }
      byCode.set(v.code, b);
    }
    return [...byCode.values()].sort((a, b) => b.at - a.at).slice(0, 5);
  }

  /** Parse /ip4|dns4/HOST/tcp/PORT from multiaddr string. */
  _parseHostPort(ma) {
    const parts = String(ma || '').split('/').filter(Boolean);
    let host = null, port = null;
    for (let i = 0; i < parts.length; i++) {
      if ((parts[i] === 'ip4' || parts[i] === 'dns4' || parts[i] === 'dns') && parts[i + 1]) host = parts[i + 1];
      if (parts[i] === 'tcp' && parts[i + 1]) port = Number(parts[i + 1]);
    }
    return { host, port };
  }

  _ownPublicPort() {
    const p2pCfg = this.cfg.p2p || {};
    let port = Number(p2pCfg.publicPort || 0);
    if (!port) {
      try {
        const u = new URL(String(this.cfg.publicUrl || ''));
        if (u.port) port = Number(u.port);
      } catch { /* ignore */ }
    }
    return port || 0;
  }

  /**
   * true = exact self (do not dial).
   * { rewrite } = same public IP, different port → dial via 127.0.0.1 (two Hubs on one machine).
   * false = normal remote dial.
   */
  _isSelfMultiaddr(ma) {
    const s = String(ma || '');
    const selfId = this._peerId ? String(this._peerId) : '';
    if (selfId && s.includes('/p2p/' + selfId)) return true;
    try {
      for (const a of this._advertisedMultiaddrs()) {
        const base = a.replace(/\/p2p\/[^/]+$/, '');
        if (base && s.startsWith(base)) return true;
      }
    } catch { /* ignore */ }
    const pubIp = String(this.cfg.publicIp || process.env.PUBLIC_IP || '').trim();
    const { host, port } = this._parseHostPort(s);
    if (pubIp && host === pubIp && port) {
      const ownPort = this._ownPublicPort();
      if (ownPort && port === ownPort) return true; // same IP+port = self
      // same public IP, other port: hairpin often fails → rewrite to loopback
      const peerPart = (s.match(/\/p2p\/[^/]+/) || [''])[0];
      const rewrite = '/ip4/127.0.0.1/tcp/' + port + '/ws' + peerPart;
      return { rewrite, reason: 'same_public_ip_local' };
    }
    return false;
  }

  async _dialSafe(multiaddr) {
    if (!this._node) {
      const err = new Error('p2p node is not running');
      err.code = 'E_P2P_NOT_RUNNING';
      throw err;
    }
    let maStr = String(multiaddr);
    // Trust gate: extract peer id if present
    try {
      const m = /\/p2p\/([^/]+)/.exec(maStr);
      const pid = m && m[1];
      if (pid && this._trust) {
        const v = this._trust.validatePeerId(pid);
        if (!v.ok) {
          const err = new Error('invalid peer id');
          err.code = 'E_P2P_BAD_PEER';
          throw err;
        }
        const a = this._trust.allow(pid, 'dial');
        if (!a.ok) {
          const err = new Error('trust_denied:' + a.reason);
          err.code = 'E_P2P_TRUST';
          throw err;
        }
      }
    } catch (e) {
      if (e.code === 'E_P2P_TRUST' || e.code === 'E_P2P_BAD_PEER') throw e;
    }
    const self = this._isSelfMultiaddr(maStr);
    if (self === true) {
      const err = new Error('refusing to dial self');
      err.code = 'E_P2P_SELF';
      try { netLog.push('info', 'skip_self', maStr.slice(0, 60)); } catch { /* ignore */ }
      throw err;
    }
    if (self && self.rewrite) {
      try { netLog.push('info', 'local_rewrite', maStr.slice(0, 50) + ' -> ' + self.rewrite.slice(0, 50)); } catch { /* ignore */ }
      maStr = self.rewrite;
    }
    try {
      const targetMa = await compat.toMultiaddr(maStr, this._import);
      try {
        await this._node.dial(targetMa);
      } catch (firstErr) {
        const em = String((firstErr && firstErr.message) || firstErr || '');
        if (this._state === 'running' && !maStr.includes('/p2p-circuit') && /Remote closed connection during opening|ConnectionClosedError/i.test(em)) {
          await new Promise((r) => setTimeout(r, 80));
          if (!this._node || this._state !== 'running') throw firstErr;
          await this._node.dial(targetMa);
        } else {
          throw firstErr;
        }
      }
      if (this._dialProblems) this._dialProblems.delete(String(multiaddr).slice(0, 160));
      this._lastDialError = null;
      try { netLog.push('info', 'dial_ok', 'connected ' + maStr.slice(0, 60)); } catch { /* ignore */ }
      try { this._selfHeal && this._selfHeal.noteDialResult(maStr, true); } catch { /* ignore */ }
      try {
        const m = /\/p2p\/([^/]+)/.exec(maStr);
        if (m && this._trust) this._trust.observe(m[1], { success: true });
      } catch { /* ignore */ }
    } catch (e) {
      const msg = e.message || String(e);
      const code = this._classifyDialError(msg);
      this._recordDialProblem(String(multiaddr), code, msg);
      // Do not overwrite global last_dial_error with random registry noise when we already have links
      let peerCount = 0;
      try { peerCount = this._node.getConnections ? this._node.getConnections().length : 0; } catch { /* ignore */ }
      if (peerCount === 0) this._lastDialError = msg;
      if (code === 'wrong_peer') {
        const m = /(?:peer id|Payload peer id)\s+(\w+)/i.exec(msg);
        try {
          if (this._bootstrap && typeof this._bootstrap.noteWrongPeer === 'function') {
            this._bootstrap.noteWrongPeer(String(multiaddr), m && m[1]);
          }
        } catch { /* ignore */ }
      }
      this.log.debug('p2p dial failed ' + maStr.slice(0, 60) + ': ' + msg);
      try { netLog.push('warn', code, 'dial ' + maStr.slice(0, 50) + ': ' + msg.slice(0, 120)); } catch { /* ignore */ }
      try { this._selfHeal && this._selfHeal.noteDialResult(maStr, false); } catch { /* ignore */ }
      try {
        const m = /\/p2p\/([^/]+)/.exec(maStr);
        if (m && this._trust) this._trust.observe(m[1], { failure: true });
      } catch { /* ignore */ }
      throw e;
    }
  }

  async _loadModules({ discovery = false, natRelay = false, lan = false, pubsub = false } = {}) {
    const [
      libp2pMod, wsMod, noiseMod, yamuxMod,
      identifyMod, pingMod, peerIdMod, cryptoMod,
    ] = await Promise.all([
      import('libp2p'),
      import('@libp2p/websockets'),
      import('@libp2p/noise'),
      import('@libp2p/yamux'),
      import('@libp2p/identify'),
      import('@libp2p/ping'),
      import('@libp2p/peer-id'),
      import('@libp2p/crypto'),
    ]);
    let keysMod = null;
    try { keysMod = await import('@libp2p/crypto/keys'); } catch { /* older layouts */ }
    const k = keysMod || cryptoMod;

    const mods = {
      createLibp2p: libp2pMod.createLibp2p,
      webSockets: wsMod.webSockets,
      noise: noiseMod.noise,
      yamux: yamuxMod.yamux,
      identify: identifyMod.identify,
      ping: pingMod.ping,
      peerIdFromPrivateKey: peerIdMod.peerIdFromPrivateKey,
      peerIdFromString: peerIdMod.peerIdFromString,
      generateKeyPair: k.generateKeyPair || cryptoMod.generateKeyPair,
      privateKeyToProtobuf: k.privateKeyToProtobuf || cryptoMod.privateKeyToProtobuf,
      privateKeyFromProtobuf: k.privateKeyFromProtobuf || cryptoMod.privateKeyFromProtobuf,
    };

    if (discovery) {
      try {
        const dhtMod = await import('@libp2p/kad-dht');
        mods.kadDHT = dhtMod.kadDHT || dhtMod.create || dhtMod.default;
      } catch { /* optional */ }
      try {
        const bootMod = await import('@libp2p/bootstrap');
        mods.bootstrap = bootMod.bootstrap || bootMod.create || bootMod.default;
      } catch { /* optional */ }
    }

    if (natRelay) {
      try {
        const relayMod = await import('@libp2p/circuit-relay-v2');
        mods.circuitRelayTransport = relayMod.circuitRelayTransport || relayMod.default?.circuitRelayTransport;
        mods.circuitRelayServer = relayMod.circuitRelayServer || relayMod.default?.circuitRelayServer;
      } catch { /* optional */ }
      try {
        const dcutrMod = await import('@libp2p/dcutr');
        mods.dcutr = dcutrMod.dcutr || dcutrMod.default;
      } catch { /* optional */ }
      try {
        const autonatMod = await import('@libp2p/autonat');
        mods.autoNAT = autonatMod.autoNAT || autonatMod.default;
      } catch { /* optional */ }
    }

    if (lan) {
      try {
        const mdnsMod = await import('@libp2p/mdns');
        mods.mdns = mdnsMod.mdns || mdnsMod.default;
      } catch { /* optional */ }
    }

    if (pubsub) {
      try {
        // @libp2p/gossipsub is pinned to the published 17.2.1 line.
        const gsMod = await import('@libp2p/gossipsub');
        mods.gossipsub = gsMod.gossipsub || gsMod.default;
      } catch { /* optional */ }
    }

    const requiredFns = ['createLibp2p', 'webSockets', 'noise', 'yamux', 'identify', 'ping', 'peerIdFromPrivateKey', 'generateKeyPair', 'privateKeyToProtobuf', 'privateKeyFromProtobuf'];
    const absent = requiredFns.filter((n) => typeof mods[n] !== 'function');
    if (absent.length) {
      const e = new Error('libp2p API mismatch, missing exports: ' + absent.join(', '));
      e.code = 'E_P2P_API_MISMATCH';
      throw e;
    }
    return mods;
  }

  async _loadOrCreateKey(mods) {
    fs.mkdirSync(this.keyDir, { recursive: true, mode: 0o700 });
    const keyPath = path.join(this.keyDir, 'p2p-peer.pb');
    if (fs.existsSync(keyPath)) {
      try {
        const pk = mods.privateKeyFromProtobuf(fs.readFileSync(keyPath));
        try { fs.chmodSync(keyPath, 0o600); } catch { /* best effort */ }
        return { privateKey: pk, peerId: await mods.peerIdFromPrivateKey(pk) };
      } catch (e) {
        const q = keyPath + '.corrupt-' + Date.now();
        try { fs.renameSync(keyPath, q); } catch { /* ignore */ }
        this._note = 'peer key was unreadable; a new Peer ID was created (old file kept as ' + path.basename(q) + ')';
        this.log.warn('p2p: ' + this._note);
      }
    }
    const pk = await mods.generateKeyPair('Ed25519');
    const tmp = keyPath + '.tmp';
    fs.writeFileSync(tmp, Buffer.from(mods.privateKeyToProtobuf(pk)), { mode: 0o600 });
    fs.renameSync(tmp, keyPath);
    return { privateKey: pk, peerId: await mods.peerIdFromPrivateKey(pk) };
  }
}

module.exports = { Libp2pAdapter };
