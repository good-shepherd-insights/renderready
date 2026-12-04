# Lean image: slim Node + chrome-headless-shell only (the mcr Playwright image
# ships three browsers, ~956MB compressed). Alpine is unsupported by Playwright.
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    HOME=/tmp

WORKDIR /app
COPY package.json package-lock.json ./
# Install deps, then the headless shell that matches the locked playwright-core,
# with its system libraries, and tini to reap Chromium children on recycle.
RUN npm ci --omit=dev \
 && npx --no-install playwright-core install --with-deps --only-shell chromium \
 && apt-get update && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/* /root/.npm /tmp/*

COPY src ./src

USER node
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/server.mjs"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8610)+'/__gateway/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
