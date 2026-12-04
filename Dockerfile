# Community Hub 2.4.5 — production image (SoloHost / GHCR)
FROM node:22-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    DATA_DIR=/app/data \
    P2P_ENABLED=true \
    P2P_WS_GATEWAY=true \
    PRESENCE_SERVE=true \
    npm_config_fetch_retries=5 \
    npm_config_fetch_retry_mintimeout=20000 \
    npm_config_fetch_retry_maxtimeout=120000 \
    npm_config_fetch_timeout=300000 \
    npm_config_maxsockets=10 \
    npm_config_registry=https://registry.npmjs.org/

WORKDIR /app

# Copy manifests first for better layer caching when only app code changes
COPY --chown=node:node package.json package-lock.json ./

# npm ci is deterministic; ignore-scripts for supply-chain safety in CI
# Exit-handler npm bug is often OOM or hung registry — keep retries + explicit registry
RUN node -v && npm -v \
 && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && node -e "import('@libp2p/gossipsub').then(m=>{if(typeof (m.gossipsub||m.default)!=='function') throw new Error('gossipsub export missing'); console.log('GossipSub module OK')}).catch(e=>{console.error(e);process.exit(1)})"

COPY --chown=node:node . .

RUN mkdir -p /app/data /app/data/uploads /app/data/keys \
 && chown -R node:node /app/data \
 && chmod +x /app/docker-entrypoint.sh

USER node
EXPOSE 8080/tcp
# No VOLUME — anonymous volumes are often root-owned and break smoke as USER node.
HEALTHCHECK --interval=15s --timeout=5s --start-period=25s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/app/docker-entrypoint.sh"]
