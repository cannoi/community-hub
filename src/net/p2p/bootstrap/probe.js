'use strict';
/**
 * Probe-back verification for published multiaddrs.
 * Fetches GET <base>/p2p/bootstrap and checks peer_id matches the claimed record.
 * Blocks private IPs (SSRF). Short timeout. Result cached briefly.
 */
const http = require('http');
const https = require('https');
const { URL } = require('url');
const net = require('net');
const { isPublicIp, guardedLookup } = require('../../../federation/transport');
const { getKey, open } = require('./crypto');

const cache = new Map(); // key -> { at, ok, reason, peer_id }
const CACHE_MS = 60000;
const MAX_PROBE_BYTES = 64 * 1024;

function isPrivateIp(ip) {
  if (!net.isIP(ip)) return true;
  return !isPublicIp(ip);
}

function multiaddrToHttpBase(ma, { allowPrivate = false } = {}) {
  // /ip4/1.2.3.4/tcp/8182/ws/p2p/ID  or /dns4/host/tcp/8182/ws/...
  const parts = String(ma).split('/').filter(Boolean);
  let host = null, port = null, tls = false;
  for (let i = 0; i < parts.length; i++) {
    if ((parts[i] === 'ip4' || parts[i] === 'ip6' || parts[i] === 'dns4' || parts[i] === 'dns6' || parts[i] === 'dns') && parts[i + 1]) {
      host = parts[i + 1];
    }
    if (parts[i] === 'tcp' && parts[i + 1]) port = Number(parts[i + 1]);
    if (parts[i] === 'tls' || parts[i] === 'wss') tls = true;
  }
  if (!host || !port || port < 1 || port > 65535) return null;
  if (!allowPrivate) {
    if (net.isIP(host) && isPrivateIp(host)) return null;
    if (/(^|\.)localhost$/i.test(host) || /\.(local|internal|lan|home|corp)$/i.test(host)) return null;
  }
  const proto = tls ? 'https' : 'http';
  const formattedHost = net.isIP(host) === 6 ? `[${host}]` : host;
  return `${proto}://${formattedHost}:${port}`;
}

function fetchJson(url, timeoutMs, { allowPrivate = false, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(e); return; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new Error('bad scheme'));
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (!allowPrivate) {
      if (net.isIP(host) && isPrivateIp(host)) return reject(new Error('private'));
      if (/(^|\.)localhost$/i.test(host) || /\.(local|internal|lan|home|corp)$/i.test(host)) return reject(new Error('private'));
    }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(url, {
      timeout: timeoutMs,
      agent: false,
      lookup: guardedLookup(!!allowPrivate),
      headers: { Accept: 'application/json', 'User-Agent': 'cannoi-probe/1', ...headers },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400) {
        res.resume();
        return reject(new Error('redirect blocked'));
      }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (total > MAX_PROBE_BYTES) {
          res.destroy();
          return reject(new Error('response too large'));
        }
        chunks.push(c);
      });
      res.on('end', () => {
        try {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, json: JSON.parse(body) });
        } catch (e) { reject(e); }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
  });
}

/**
 * @param {object} record - { peer_id, multiaddrs }
 * @param {object} opts - { timeoutMs, sourceIp, cloudflareKey, allowPrivate }
 * @returns {Promise<{ verified: boolean, reason?: string, observed_peer_id?: string }>}
 */
async function probePeerRecord(record, opts = {}) {
  const timeoutMs = opts.timeoutMs || 4000;
  const allowPrivate = !!opts.allowPrivate;
  const peerId = record && record.peer_id;
  const mas = (record && record.multiaddrs) || [];
  if (!peerId || !mas.length) return { verified: false, reason: 'invalid' };
  const rawKey = (opts.cloudflareKey !== undefined ? opts.cloudflareKey : process.env.CLOUDFLARE_SYNC_KEY) || '';

  for (const ma of mas.slice(0, 3)) {
    const base = multiaddrToHttpBase(ma, { allowPrivate });
    if (!base) continue;
    const key = base + '|' + peerId + '|' + (rawKey ? 'enc' : 'plain');
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) {
      return { verified: hit.ok, reason: hit.reason, observed_peer_id: hit.peer_id };
    }
    try {
      // optional: require source IP matches multiaddr host
      if (opts.sourceIp && !allowPrivate) {
        const host = new URL(base).hostname;
        if (net.isIP(host) === 4 && host !== opts.sourceIp) {
          cache.set(key, { at: Date.now(), ok: false, reason: 'ip_mismatch', peer_id: null });
          return { verified: false, reason: 'ip_mismatch' };
        }
      }
      const reqHeaders = rawKey ? { 'X-Cannoi-Encrypted': '1' } : { 'X-Cannoi-Signed': '1' };
      const { status, json } = await fetchJson(base + '/p2p/bootstrap', timeoutMs, { allowPrivate, headers: reqHeaders });
      if (status !== 200 || !json) {
        cache.set(key, { at: Date.now(), ok: false, reason: 'unreachable', peer_id: null });
        return { verified: false, reason: 'unreachable' };
      }
      let payload = json;
      if (json && json.encrypted === true) {
        try {
          payload = open(json, getKey(rawKey));
        } catch {
          cache.set(key, { at: Date.now(), ok: false, reason: 'decrypt_failed', peer_id: null });
          return { verified: false, reason: 'decrypt_failed' };
        }
      }
      const observed = (payload && payload.peer_id) || null;
      if (observed && observed === peerId) {
        cache.set(key, { at: Date.now(), ok: true, reason: null, peer_id: observed });
        return { verified: true, observed_peer_id: observed };
      }
      cache.set(key, { at: Date.now(), ok: false, reason: 'wrong_peer', peer_id: observed });
      return { verified: false, reason: 'wrong_peer', observed_peer_id: observed };
    } catch {
      cache.set(key, { at: Date.now(), ok: false, reason: 'unreachable', peer_id: null });
      return { verified: false, reason: 'unreachable' };
    }
  }
  return { verified: false, reason: 'unreachable' };
}

module.exports = { probePeerRecord, multiaddrToHttpBase, isPrivateIp };
