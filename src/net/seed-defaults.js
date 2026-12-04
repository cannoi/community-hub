'use strict';
/**
 * Directory seeds come ONLY from configuration (PRESENCE_SEEDS, alias HUB_SEEDS). The source code ships no IP address:
 * a seed is infrastructure the operator chooses, not something baked into every user's Hub.
 */
function configuredSeeds(cfg) {
  const rawList = (cfg && cfg.presence && Array.isArray(cfg.presence.seeds))
    ? cfg.presence.seeds
    : String(process.env.PRESENCE_SEEDS || process.env.HUB_SEEDS || '').split(/[\s,]+/);
  const out = [];
  const seen = new Set();
  for (const s of rawList) {
    const clean = String(s || '').trim().replace(/\/+$/, '');
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}
/** First configured seed (kept for the optional "default" trusted-peer shortcut); '' when none is configured. */
function resolveDefaultSeed(cfg) { return configuredSeeds(cfg)[0] || ''; }

module.exports = { configuredSeeds, resolveDefaultSeed, seeds: Object.freeze([]) };
