# Build context is the repo root (see compose.yaml): the gateway runs on the
# renderready library from this same repo, not on the npm release.

# 1. Build the library.
FROM node:22-bookworm-slim AS lib
WORKDIR /src
COPY package.json package-lock.json tsconfig.json tsup.config.ts ./
COPY src ./src
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci && npm run build

# 2. Runtime: slim Node + chrome-headless-shell only (the mcr Playwright image
# ships three browsers, ~956MB compressed). Alpine is unsupported by Playwright.
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    HOME=/tmp

# Library at /app (its runtime deps in /app/node_modules), gateway at /app/gateway
# linking to it through `"renderready": "file:.."`.
WORKDIR /app
COPY package.json package-lock.json ./
# Runtime deps, the headless shell matching the locked playwright-core with its
# system libraries, and tini to reap Chromium children on recycle.
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --omit=dev \
 && npx --no-install playwright-core install --with-deps --only-shell chromium \
 && apt-get update && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/* /root/.npm /tmp/*
COPY --from=lib /src/dist ./dist

WORKDIR /app/gateway
COPY gateway/package.json gateway/package-lock.json ./
RUN npm ci --omit=dev && rm -rf /root/.npm /tmp/*
COPY gateway/src ./src

# The render store's volume mount point: a new named volume takes this owner.
RUN mkdir -p /renders && chown node /renders
USER node
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/server.mjs"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8610)+'/__renderready/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
