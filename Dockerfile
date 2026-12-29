# ⚡ Memora Browser — Production Docker Image
# Ultra-lightweight, zero-GPU headless browser engine for AI Agents
FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production

# Exactly the versions of the lock file, without development packages
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy compiled assets
COPY dist/ ./dist/
COPY README.md ./

# Session files; everything else is read-only for the unprivileged user
RUN mkdir -p /data/sessions && chown -R node:node /data
ENV ORBIS_SESSION_DIR=/data/sessions
USER node

# Expose CDP & HTTP REST port
EXPOSE 9222

# Needs no key; answers 503 while the memory limit refuses new pages
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:9222/health || exit 1

# Run Memora Browser daemon
ENTRYPOINT ["node", "./dist/cli/index.js"]
# Stealth is on by default (there is no --stealth flag; use --no-stealth to disable it)
# Set ORBIS_API_KEY when starting the container: 0.0.0.0 is reachable from outside it
CMD ["--port", "9222", "--host", "0.0.0.0", "--supervise"]

