'use strict';
/**
 * Phase 2 — Self-Healing coordinator (zero-config).
 * Does not replace libp2p; schedules heal actions with backoff+jitter.
 *
 * Peer lifecycle (plain language for diagnostics):
 *   discovered → reachable → connected → authenticated → syncing → synced
 *   any state → degraded | offline
 */
const dgram = require('dgram');
const netLog = require('../network-log');

const PEER_LIFECYCLE = Object.freeze({
  DISCOVERED: 'discovered',
  REACHABLE: 'reachable',
  CONNECTED: 'connected',
  AUTHENTICATED: 'authenticated',
  SYNCING: 'syncing',
  SYNCED: 'synced',
  DEGRADED: 'degraded',
  OFFLINE: 'offline',
});

function jitter(ms) {
  const base = Math.max(100, Number(ms) || 1000);
  return Math.floor(base * (0.7 + Math.random() * 0.6));
}

/**
 * Best-effort, short-timeout SSDP IGD probe to classify router NAT/UPnP availability.
 * Never throws or blocks startup/tick.
 */
function probeUpnpGateway(timeoutMs = 500) {
  return new Promise((resolve) => {
    let sock;
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      try { sock && sock.close(); } catch { /* ignore */ }
      resolve(res);
    };
    try {
      sock = dgram.createSocket('udp4');
      const timer = setTimeout(() => finish({ available: false, reason: 'no_gateway_reply' }), Math.min(1200, Math.max(100, Number(timeoutMs) || 500)));
      if (timer.unref) timer.unref();
      sock.on('error', (e) => { clearTimeout(timer); finish({ available: false, reason: (e && e.code) || 'udp_error' }); });
      sock.on('message', (msg, rinfo) => {
        const text = msg.toString('utf8');
        if (/InternetGatewayDevice|WANIPConnection|WANPPPConnection/i.test(text)) {
          clearTimeout(timer);
          finish({ available: true, gateway_ip: rinfo.address, reason: 'igd_discovered' });
        }
      });
      const payload = Buffer.from(
        'M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n'
      );
      sock.send(payload, 0, payload.length, 1900, '239.255.255.250', (err) => {
        if (err) { clearTimeout(timer); finish({ available: false, reason: err.code || 'send_failed' }); }
      });
    } catch {
      finish({ available: false, reason: 'udp_unavailable' });
    }
  });
}

class SelfHealEngine {
  /**
   * @param {{
   *   log?: object,
   *   getPublicIp?: () => Promise<string|null>,
   *   onIpChanged?: (prev: string, next: string) => void|Promise<void>,
   *   requestReconnect?: () => void|Promise<void>,
   *   requestRelayPass?: () => void|Promise<void>,
   *   attemptNatTraversal?: () => Promise<object>,
   *   maxBackoffMs?: number,
   * }} opts
   */
  constructor(opts = {}) {
    this.log = opts.log || { debug() {}, info() {}, warn() {} };
    this.getPublicIp = opts.getPublicIp || null;
    this.onIpChanged = opts.onIpChanged || null;
    this.requestReconnect = opts.requestReconnect || null;
    this.requestRelayPass = opts.requestRelayPass || null;
    this.attemptNatTraversal = opts.attemptNatTraversal || probeUpnpGateway;
    this.maxBackoffMs = opts.maxBackoffMs || 120000;
    this._lastPublicIp = null;
    this._backoffMs = 2000;
    this._failStreak = 0;
    this._timer = null;
    this._peerLife = new Map(); // peerId -> { state, at, fails }
    this._natProbe = null;
    this._lastNatProbeAt = 0;
    this._stats = { heals: 0, ip_changes: 0, relay_escalations: 0, nat_probes: 0 };
  }

  start(intervalMs = 20000) {
    this.stop();
    this._timer = setInterval(() => { this.tick().catch(() => {}); }, intervalMs);
    if (this._timer.unref) this._timer.unref();
    this.tick().catch(() => {});
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }

  notePeer(peerId, state) {
    if (!peerId) return;
    const id = String(peerId).slice(0, 80);
    const prev = this._peerLife.get(id);
    this._peerLife.set(id, {
      state: PEER_LIFECYCLE[state] ? state : (state || PEER_LIFECYCLE.DISCOVERED),
      at: Date.now(),
      fails: state === PEER_LIFECYCLE.OFFLINE || state === PEER_LIFECYCLE.DEGRADED
        ? ((prev && prev.fails) || 0) + 1
        : 0,
    });
    if (this._peerLife.size > 200) {
      const first = this._peerLife.keys().next().value;
      this._peerLife.delete(first);
    }
  }

  noteDialResult(peerIdOrAddr, ok) {
    if (ok) {
      this._failStreak = 0;
      this._backoffMs = 2000;
      if (peerIdOrAddr) this.notePeer(peerIdOrAddr, PEER_LIFECYCLE.CONNECTED);
    } else {
      this._failStreak++;
      this._backoffMs = Math.min(this.maxBackoffMs, Math.floor(this._backoffMs * 1.5));
      if (peerIdOrAddr) this.notePeer(peerIdOrAddr, PEER_LIFECYCLE.DEGRADED);
    }
  }

  async tick() {
    // IP change detection
    if (typeof this.getPublicIp === 'function') {
      try {
        const ip = await this.getPublicIp();
        if (ip && this._lastPublicIp && ip !== this._lastPublicIp) {
          this._stats.ip_changes++;
          try { netLog.push('warn', 'ip_change', this._lastPublicIp + ' -> ' + ip); } catch { /* ignore */ }
          if (typeof this.onIpChanged === 'function') {
            await this.onIpChanged(this._lastPublicIp, ip);
          }
          this._failStreak = 0;
          this._backoffMs = 2000;
        }
        if (ip) this._lastPublicIp = ip;
      } catch { /* ignore */ }
    }

    // Best-effort UPnP/NAT discovery (at most once every 10 minutes) when probing connectivity
    if (typeof this.attemptNatTraversal === 'function' && (!this._lastNatProbeAt || Date.now() - this._lastNatProbeAt > 600000)) {
      this._lastNatProbeAt = Date.now();
      this._stats.nat_probes++;
      try { this._natProbe = await this.attemptNatTraversal(400); } catch { this._natProbe = { available: false, reason: 'error' }; }
    }

    // Escalate to relay if many consecutive dial failures
    if (this._failStreak >= 3 && typeof this.requestRelayPass === 'function') {
      this._stats.relay_escalations++;
      try { netLog.push('info', 'heal_relay', 'fail_streak=' + this._failStreak); } catch { /* ignore */ }
      try { await this.requestRelayPass(); } catch { /* ignore */ }
    }

    // Reconnect pass with backoff gate
    const due = !this._lastHealAt || (Date.now() - this._lastHealAt >= jitter(this._backoffMs));
    if (due && typeof this.requestReconnect === 'function') {
      this._lastHealAt = Date.now();
      this._stats.heals++;
      try { await this.requestReconnect(); } catch { /* ignore */ }
    }
  }

  status() {
    const peers = [];
    for (const [id, v] of this._peerLife) {
      peers.push({ peer_id: id.slice(0, 24), state: v.state, fails: v.fails, at: v.at });
    }
    return {
      phase: 2,
      self_heal: true,
      fail_streak: this._failStreak,
      backoff_ms: this._backoffMs,
      last_public_ip: this._lastPublicIp,
      nat_probe: this._natProbe,
      stats: { ...this._stats },
      peers: peers.slice(0, 30),
    };
  }
}

module.exports = { SelfHealEngine, PEER_LIFECYCLE, jitter, probeUpnpGateway };
