'use strict';
/**
 * Pure worker_threads task executor for CPU-bound compression, hashing, and batch crypto/tokenizing.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parentPort } = require('worker_threads');

const { packDirToZip, unpackZip } = require('./backup-zip');
const { buildCleanSourceZip } = require('../scripts/build-source-zip');
const ST = require('./net/p2p/search-text');
const { verifyEnvelope } = require('./ledger');

function executeTask(task, payload = {}) {
  switch (task) {
    case 'packZip': {
      return packDirToZip(String(payload.srcDir), String(payload.destZip));
    }
    case 'unpackZip': {
      return unpackZip(String(payload.zipPath), String(payload.destDir));
    }
    case 'buildSourceZip': {
      return buildCleanSourceZip(payload.destZip ? String(payload.destZip) : undefined);
    }
    case 'sha256File': {
      const filePath = path.resolve(String(payload.filePath || ''));
      const h = crypto.createHash('sha256');
      const fd = fs.openSync(filePath, 'r');
      const buf = Buffer.allocUnsafe(65536);
      let bytes = 0;
      try {
        let n = 0;
        while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
          h.update(n === buf.length ? buf : buf.subarray(0, n));
          bytes += n;
        }
      } finally {
        fs.closeSync(fd);
      }
      return { sha256: h.digest('hex'), bytes };
    }
    case 'prepareIndexDocs': {
      const rows = Array.isArray(payload.rows) ? payload.rows : [];
      const selfId = String(payload.selfId || '');
      const region = String(payload.region || 'ZZ').toUpperCase().slice(0, 2) || 'ZZ';
      const out = [];
      for (const r of rows) {
        const text = String(r.content || '').slice(0, 1600);
        if (!text.trim()) continue;
        const lang = ST.detectLanguage(text).lang;
        const tags = Array.isArray(r.tags) ? r.tags : [];
        const topics = [...new Set([...ST.mapTopics(text), ...tags])].slice(0, 12);
        const contentHash = crypto.createHash('sha256').update('\n' + text).digest('hex');
        const terms = ST.tokenize(text + ' ' + topics.join(' '));
        out.push({
          origin_peer: selfId,
          content_id: r.event_id,
          visibility: 'public',
          title: '',
          text,
          language: lang,
          region,
          topics,
          content_hash: contentHash,
          updated_at: Number(r.edited_at || r.sort_ts) || Date.now(),
          terms,
        });
      }
      return out;
    }
    case 'verifyEventsBatch': {
      const items = Array.isArray(payload.events) ? payload.events : [];
      const now = Number(payload.now) || Date.now();
      const results = [];
      for (const item of items) {
        let problem = null;
        try {
          const ev = typeof item.body === 'string' ? JSON.parse(item.body) : item.ev;
          if (!ev || ev.event_id !== item.event_id || ev.actor_id !== item.actor_id || ev.sequence !== item.sequence) {
            problem = 'row_mismatch';
          } else {
            verifyEnvelope(ev, now);
          }
        } catch (e) {
          problem = (e && e.code) || 'unreadable';
        }
        results.push({ lid: item.lid, problem });
      }
      return results;
    }
    default:
      throw new Error('Unknown worker task: ' + String(task));
  }
}

if (parentPort) {
  parentPort.on('message', (msg) => {
    try {
      const result = executeTask(msg && msg.task, msg && msg.payload);
      parentPort.postMessage({ id: msg.id, ok: true, result });
    } catch (e) {
      parentPort.postMessage({ id: msg && msg.id, ok: false, error: (e && e.message) || String(e) });
    }
  });
}

module.exports = { executeTask };
