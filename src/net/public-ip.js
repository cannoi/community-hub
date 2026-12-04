'use strict';
/**
 * Auto-detect this machine's public IPv4 for P2P multiaddr advertising.
 * Zero-config: no operator input. Order: env → cache file → HTTPS probes → null.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');

const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const PROBES = [
  { url: 'https://api.ipify.org', parse: (b) => String(b).trim() },
  { url: 'https://ifconfig.me/ip', parse: (b) => String(b).trim() },
  { url: 'https://icanhazip.com', parse: (b) => String(b).trim() },
  { url: 'https://checkip.amazonaws.com', parse: (b) => String(b).trim() },
];

function isPublicV4(ip) {
  if (!IPV4_RE.test(ip)) return false;
  const p = ip.split('.').map(Number);
  if (p.some((n) => n > 255)) return false;
  if (p[0] === 10) return false;
  if (p[0] === 127) return false;
  if (p[0] === 0) return false;
  if (p[0] === 169 && p[1] === 254) return false;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return false;
  if (p[0] === 192 && p[1] === 168) return false;
  if (p[0] >= 224) return false;
  return true;
}

function fetchText(url, timeoutMs, redirectsLeft = 2) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(e); return; }
    if (u.protocol !== 'https:') {
      reject(new Error('https_required'));
      return;
    }
    const req = https.get(url, { timeout: timeoutMs, headers: { 'User-Agent': 'community-hub-public-ip/2' } }, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
        res.resume();
        let nextUrl;
        try { nextUrl = new URL(res.headers.location, url).toString(); } catch (e) { reject(e); return; }
        fetchText(nextUrl, timeoutMs, redirectsLeft - 1).then(resolve, reject);
        return;
      }
      if (res.statusCode && res.statusCode >= 400) {
        res.resume();
        reject(new Error('HTTP ' + res.statusCode));
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (total > 4096) { req.destroy(); reject(new Error('too_large')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
  });
}

function cachePath(dataDir) {
  return path.join(dataDir || 'data', 'public-ip.cache.json');
}

function readCache(dataDir, maxAgeMs) {
  try {
    const j = JSON.parse(fs.readFileSync(cachePath(dataDir), 'utf8'));
    if (!j || !j.ip || !isPublicV4(j.ip)) return null;
    if (maxAgeMs && j.at && Date.now() - j.at > maxAgeMs) return { ip: j.ip, stale: true };
    return { ip: j.ip, stale: false };
  } catch { return null; }
}

function writeCache(dataDir, ip) {
  try {
    fs.mkdirSync(path.dirname(cachePath(dataDir)), { recursive: true });
    fs.writeFileSync(cachePath(dataDir), JSON.stringify({ ip, at: Date.now() }), 'utf8');
  } catch { /* ignore */ }
}

/**
 * Resolve public IPv4 using HTTPS quorum (>= 2 agreeing probes).
 * @returns {Promise<string|null>}
 */
async function detectPublicIp(opts = {}) {
  const envIp = String(opts.envIp || process.env.PUBLIC_IP || process.env.HUB_PUBLIC_IP || '').trim();
  if (isPublicV4(envIp)) return envIp;

  const dataDir = opts.dataDir || process.env.DATA_DIR || 'data';
  const timeoutMs = opts.timeoutMs || 4000;
  const cached = opts.skipCache ? null : readCache(dataDir, opts.maxAgeMs || 7 * 86400000);
  if (cached && !cached.stale) return cached.ip;

  const rawProbes = Array.isArray(opts.probes) && opts.probes.length ? opts.probes : PROBES;
  const probes = [];
  for (const item of rawProbes) {
    const p = typeof item === 'string' ? { url: item } : item;
    if (!p || typeof p.url !== 'string') continue;
    if (!/^https:\/\//i.test(p.url)) {
      if (Array.isArray(opts.probes) && opts.probes.length) throw new Error('https_required');
      continue;
    }
    probes.push(p);
  }
  const fetchFn = typeof opts.fetchText === 'function' ? opts.fetchText : fetchText;
  const minQuorum = Math.max(2, Number(opts.minQuorum) || 2);

  const results = await Promise.allSettled(probes.map(async (probe) => {
    const body = await fetchFn(probe.url, timeoutMs);
    const parse = typeof probe.parse === 'function' ? probe.parse : (b) => String(b).trim();
    const ip = String(parse(body)).replace(/[^\d.]/g, '');
    return isPublicV4(ip) ? ip : null;
  }));

  const counts = new Map();
  let bestIp = null;
  let bestCount = 0;
  for (const r of results) {
    if (r.status !== 'fulfilled' || !r.value) continue;
    const n = (counts.get(r.value) || 0) + 1;
    counts.set(r.value, n);
    if (n > bestCount) { bestCount = n; bestIp = r.value; }
  }

  if (bestIp && bestCount >= minQuorum) {
    writeCache(dataDir, bestIp);
    return bestIp;
  }
  if (cached && cached.ip) return cached.ip; // stale fallback offline
  return null;
}

/** Build http(s) public root for this Hub when operator left URL empty. */
function buildPublicUrl(ip, port, secure) {
  if (!ip || !port) return '';
  return (secure ? 'https://' : 'http://') + ip + ':' + Number(port);
}

module.exports = { detectPublicIp, buildPublicUrl, isPublicV4, readCache, writeCache, PROBES };
