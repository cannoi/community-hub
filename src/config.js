'use strict';
const path = require('path');

const int = (v, d, min = -Infinity, max = Infinity) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
};
const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(String(v)));
const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

/** Build the runtime configuration from an env-like object (process.env by default). */
function loadConfig(env = process.env, overrides = {}) {
  const root = path.resolve(__dirname, '..');
  const dataDir = path.resolve(env.DATA_DIR || path.join(root, 'data'));
  const cfg = {
    root,
    port: int(env.PORT, 8080, 0, 65535),
    host: env.HOST || '0.0.0.0',
    dataDir,
    dbFile: path.join(dataDir, 'community.db'), // same path as the original app
    uploadDir: path.resolve(env.UPLOAD_DIR || path.join(dataDir, 'uploads')),
    legacyUploadDir: path.join(root, 'uploads'), // old location, still served read-only for old links
    keyDir: path.join(dataDir, 'keys'),
    publicDir: path.join(root, 'public'),
    logLevel: env.LOG_LEVEL || 'info',
    nodeEnv: env.NODE_ENV || 'development',

    // identity / auth
    keyPassphrase: env.HUB_KEY_PASSPHRASE || '',
    setupToken: env.HUB_SETUP_TOKEN || '',
    allowRegistration: bool(env.HUB_ALLOW_REGISTRATION, false),
    sessionDays: int(env.HUB_SESSION_DAYS, 14, 1, 90),
    cookieSecure: env.HUB_COOKIE_SECURE === undefined ? 'auto' : bool(env.HUB_COOKIE_SECURE, false),
    trustProxy: bool(env.HUB_TRUST_PROXY, false) ? int(env.HUB_TRUST_PROXY_HOPS, 1, 1, 5) : 0,
    scryptN: int(env.HUB_SCRYPT_N, 16384, 1024, 1 << 20),
    loginLockThreshold: int(env.HUB_LOGIN_LOCK_THRESHOLD, 6, 3, 50),
    loginLockMs: int(env.HUB_LOGIN_LOCK_MS, 15 * 60000, 1000, 24 * 3600000),

    // limits
    maxUploadBytes: int(env.MAX_UPLOAD_MB, 512, 1, 4096) * 1024 * 1024, // default 512 MiB videos
    userQuotaBytes: int(env.HUB_USER_QUOTA_MB, 2048, 1, 1048576) * 1024 * 1024, // default 2 GiB per user
    remoteCacheBytes: int(env.HUB_REMOTE_CACHE_MB, 0, 0, 1048576) * 1024 * 1024, // 0 = never mirror remote media to disk (opt-in)
    maxJsonBytes: 256 * 1024,
    maxRangeBytes: int(env.HUB_MAX_RANGE_MB, 8, 1, 256) * 1024 * 1024,
    maxPostChars: 2000,
    rateLimit: { // requests per window (60s) per client IP unless noted
      general: int(env.HUB_RL_GENERAL, 600, 1),
      write: int(env.HUB_RL_WRITE, 90, 1),
      login: int(env.HUB_RL_LOGIN, 8, 1),
      upload: int(env.HUB_RL_UPLOAD, 20, 1),
      federation: int(env.HUB_RL_FEDERATION, 240, 1),
      assistant: int(env.HUB_RL_ASSISTANT, 20, 1),
      presence: int(env.HUB_RL_PRESENCE, 120, 1),
      p2pws: int(env.HUB_RL_P2P_WS, 30, 1),
    },

    // federation
    publicUrl: (env.HUB_PUBLIC_URL || env.PUBLIC_URL || env.SOLOHOST_PUBLIC_URL || env.APP_PUBLIC_URL || '').replace(/\/+$/, ''),
    // Public IP of THIS Hub (optional). Combined with p2p.publicPort to advertise dialable multiaddrs when publicUrl is empty.
    publicIp: (() => {
      const d = String(env.PUBLIC_IP || env.HUB_PUBLIC_IP || '').trim();
      if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(d)) return d;
      try { const h = new URL(String(env.HUB_PUBLIC_URL || env.PUBLIC_URL || '')).hostname; if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return h; } catch {}
      return d;
    })(),
    bootstrapPeers: list(env.HUB_BOOTSTRAP_PEERS),
    federationEnabled: bool(env.HUB_FEDERATION, true),
    federationMode: env.HUB_FEDERATION_MODE === 'allowlist' ? 'allowlist' : 'open',
    allowPrivatePeers: bool(env.HUB_ALLOW_PRIVATE_PEERS, false), // SSRF guard; enable for LAN/test only
    allowInsecureHttpFederation: bool(env.ALLOW_INSECURE_HTTP_FEDERATION, false), // explicit lab opt-out for cleartext public WAN HTTP federation
    syncIntervalMs: int(env.HUB_SYNC_INTERVAL_MS, 30000, 200),
    syncBatch: int(env.HUB_SYNC_BATCH, 100, 1, 200),
    syncMaxBatchesPerCycle: 20,
    maxPeers: int(env.HUB_MAX_PEERS, 50, 1, 500),
    backoffBaseMs: int(env.HUB_BACKOFF_BASE_MS, 5000, 10),
    antiEntropyMs: int(env.HUB_ANTI_ENTROPY_MS, 600000, 100), // Phase 7: head comparison with sync peers
    healing: { intervalMs: int(env.HUB_HEAL_INTERVAL_MS, 60000, 0), cycleBudgetMs: int(env.HUB_HEAL_BUDGET_MS, 250, 10) }, // Phase 7: 0 disables the supervisor
    backoffMaxMs: int(env.HUB_BACKOFF_MAX_MS, 900000, 100),
    peerTimeoutMs: int(env.HUB_PEER_TIMEOUT_MS, 8000, 100),

    // Global Presence, Local Content
    // Content (posts/media/timelines) is NOT synchronised in bulk by default; remote content is fetched on demand.
    contentSync: env.HUB_CONTENT_SYNC === 'off' ? 'off' : 'trusted', // default ON — joining the network means sharing public posts
    // When bulk sync is on: 'interest' (default) keeps only accounts I follow / engage with in the ledger and routes the rest to the bounded
    // discovery cache; 'all' replicates everything a peer holds (storage grows with the network).
    syncScope: env.HUB_SYNC_SCOPE === 'all' ? 'all' : 'interest',
    syncNewActorsPerDay: int(env.HUB_SYNC_NEW_ACTORS_PER_DAY, 50, 0, 10000), // strangers replying to my posts that may be admitted per day
    presence: {
      enabled: bool(env.PRESENCE_ENABLED, true),
      seeds: list(env.PRESENCE_SEEDS !== undefined ? env.PRESENCE_SEEDS : (env.HUB_SEEDS !== undefined ? env.HUB_SEEDS : '')), // optional presence seeds; Cloudflare directorySeeds is used by default
      serve: bool(env.PRESENCE_SERVE, true),               // act as a directory seed (register / heartbeat / resolve only)
      heartbeatMs: int(env.PRESENCE_HEARTBEAT_MS, 300000, 200),
      timeoutMs: int(env.PRESENCE_TIMEOUT_MS, 3000, 100, 30000),
      onlineMs: int(env.PRESENCE_ONLINE_MS, 900000, 1000),
      retainMs: int(env.PRESENCE_RETAIN_DAYS, 7, 1, 365) * 86400000,
      maxEntries: int(env.PRESENCE_MAX_ENTRIES, 20000, 10, 1000000),
      region: String(env.PRESENCE_REGION || env.HUB_REGION || '').toUpperCase().slice(0, 2),
      // Preferred languages for discovery bias (comma-separated), e.g. vi,en
      languages: list(env.HUB_LANGUAGES || env.PRESENCE_LANGUAGES || 'vi,en'),
    },
    remote: { // on-demand remote content cache (bounded, never part of the ledger)
      maxEvents: int(env.HUB_REMOTE_VIEW_MAX_EVENTS, 3000, 100, 100000),
      perActor: 80,
      ttlMs: int(env.HUB_REMOTE_VIEW_TTL_MIN, 1440, 1) * 60000,
      freshMs: 120000,
    },

    // optional AI (never required)
    ai: {
      baseUrl: (env.AI_BASE_URL || '').replace(/\/+$/, ''),
      apiKey: env.AI_API_KEY || '',
      model: env.AI_MODEL || '',
      timeoutMs: int(env.AI_TIMEOUT_MS, 30000, 1000),
    },

    // P2P network adapter (Phase 1 foundation). Disabled by default.
    // When false (default), HTTPS federation + Presence behave exactly as before.
    // libp2p is not required and is not loaded until Phase 2+.
    p2p: {
      enabled: bool(env.P2P_ENABLED, true), // zero-config: P2P on unless explicitly disabled
      maxConnections: int(env.P2P_MAX_CONNECTIONS, 50, 1, 500),
      dialTimeoutMs: int(env.P2P_DIAL_TIMEOUT_MS, 15000, 1000, 120000),
      bootstrap: list(env.P2P_BOOTSTRAP),
      listen: list(env.P2P_LISTEN),            // default (empty) = ONE loopback ephemeral /ws port; never 0.0.0.0 unless allowPublicListen
      allowPublicListen: bool(env.P2P_ALLOW_PUBLIC_LISTEN, false), // explicit opt-in for a non-loopback listener (advanced; still never the HTTP port)
      allowPrivate: bool(env.P2P_ALLOW_PRIVATE, false),
      wsGateway: bool(env.P2P_WS_GATEWAY, true), // SoloHost: same HTTP port for libp2p WebSocket
      maxTunnels: int(env.P2P_WS_MAX_TUNNELS, 64, 1, 1000),
      // Phase 2 — discovery
      dht: bool(env.P2P_DHT, true),             // enable Kademlia DHT when packages available
      dhtClientMode: bool(env.P2P_DHT_CLIENT, false), // true = client-only (no serve records)
      dhtProtocol: String(env.P2P_DHT_PROTOCOL || '/cannoi/kad/1.0.0').slice(0, 64),
      discoverIntervalMs: int(env.P2P_DISCOVER_INTERVAL_MS, 60000, 5000, 600000),
      healthIntervalMs: int(env.P2P_HEALTH_INTERVAL_MS, 30000, 5000, 300000),
      reconnectIntervalMs: int(env.P2P_RECONNECT_INTERVAL_MS, 15000, 3000, 120000),
      // Phase 3 — NAT / Relay
      relay: bool(env.P2P_RELAY, true),              // use circuit relay transport when packages present
      relayServer: bool(env.P2P_RELAY_SERVER, false), // act as a relay server (opt-in; never mandatory)
      relayMaxReservations: int(env.P2P_RELAY_MAX_RESERVATIONS, 15, 1, 200),
      dcutr: bool(env.P2P_DCUTR, true),              // hole punching via DCUtR
      autonat: bool(env.P2P_AUTONAT, true),          // AutoNAT reachability detection
      relayBootstrap: list(env.P2P_RELAY_BOOTSTRAP), // known relay multiaddrs
      // Phase 4 — LAN / mDNS
      mdns: bool(env.P2P_MDNS, true),                 // local network discovery (no Internet required)
      mdnsIntervalMs: int(env.P2P_MDNS_INTERVAL_MS, 20000, 5000, 120000),
      mdnsServiceTag: String(env.P2P_MDNS_SERVICE_TAG || '_cannoi-hub._udp.local').slice(0, 64),
      lanOnly: bool(env.P2P_LAN_ONLY, false),         // force private-peer mode for pure LAN operation
      // Phase 6 — GossipSub / sync
      gossipsub: bool(env.P2P_GOSSIPSUB, true),
      gossipMaxMessageSize: int(env.P2P_GOSSIP_MAX_MSG, 65536, 1024, 1048576),
      gossipRatePerMin: int(env.P2P_GOSSIP_RATE, 120, 1, 10000),
      indexReplication: ['1','true','yes','on'].includes(String(env.P2P_INDEX_REPLICATION || '').toLowerCase()), // Phase 5: live shard replication; OFF until the multi-machine release gate passes
      indexReplicas: int(env.P2P_INDEX_REPLICAS, 3, 1, 5),
      federatedSearch: !['0','false','no','off'].includes(String(env.P2P_FEDERATED_SEARCH || '1').toLowerCase()), // Phase 6: network-wide search / Global Explore (read-only, bounded)
      // Phase 7 — network state manager
      stateDwellMs: int(env.P2P_STATE_DWELL_MS, 8000, 1000, 120000),
      stateRecoverMs: int(env.P2P_STATE_RECOVER_MS, 5000, 500, 60000),
      // Auto-bootstrap multi-source
      directorySeeds: list(env.P2P_DIRECTORY_SEEDS !== undefined
        ? env.P2P_DIRECTORY_SEEDS
        : 'https://cannoi-community-bootstrap.huunghitran-datxanh.workers.dev'), // rendezvous only; never self
      cloudflareKey: String(env.CLOUDFLARE_SYNC_KEY || '').trim(),
      cloudflareStrict: bool(env.CLOUDFLARE_SYNC_STRICT, false),
      fixedSeeds: list(env.P2P_FIXED_SEEDS || ''), // optional fixed Hub peers (not directory)
      // Port advertised in multiaddrs for P2P WebSocket dials (SoloHost maps this public port → HTTP 8080)
      // 0 = unknown — never invent 8181. Prefer explicit URL port, then P2P_PUBLIC_PORT, HOST_PORT, SOLOHOST_HOST_PORT.
      publicPort: (() => {
        try {
          const u = new URL(String(env.HUB_PUBLIC_URL || env.PUBLIC_URL || ''));
          if (u.port) return int(u.port, 0, 1, 65535);
        } catch { /* ignore */ }
        const raw = env.P2P_PUBLIC_PORT || env.HOST_PORT || env.SOLOHOST_HOST_PORT || '';
        if (raw === '' || raw === undefined || raw === null) return 0;
        return int(raw, 0, 1, 65535);
      })(),
      httpsSeedManifests: list(env.P2P_HTTPS_SEED_MANIFESTS),
      dnsSeeds: list(env.P2P_DNS_SEEDS),
      bootstrapIntervalMs: int(env.P2P_BOOTSTRAP_INTERVAL_MS, 30000, 5000, 600000),
      peerCrawl: bool(env.P2P_PEER_CRAWL, true),
      crawlPerCycle: int(env.P2P_CRAWL_PER_CYCLE, 4, 1, 20),
      minPeers: int(env.P2P_MIN_PEERS, 3, 1, 50),
    },
    maxConnections: int(env.HUB_MAX_CONNECTIONS, 512, 32, 4096),
    maxSocketsPerIp: int(env.HUB_MAX_SOCKETS_PER_IP, 128, 16, 1024),
  };
  // Zero-config advertise: PUBLIC_IP + P2P_PUBLIC_PORT → publicUrl when operator did not set HUB_PUBLIC_URL
  if (!cfg.publicUrl && cfg.publicIp && cfg.p2p && cfg.p2p.publicPort) {
    cfg.publicUrl = 'http://' + cfg.publicIp + ':' + cfg.p2p.publicPort;
  }
  for (const [k, v] of Object.entries(overrides || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && cfg[k] && typeof cfg[k] === 'object' && !Array.isArray(cfg[k])) {
      cfg[k] = Object.assign({}, cfg[k], v);
    } else if (v !== undefined) {
      cfg[k] = v;
    }
  }
  return cfg;
}

module.exports = { loadConfig };
