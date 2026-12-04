# bot-gateway: one image, runs the HTTP server (webhooks, web channel, panel).
# Build from the repo root:  docker build -f infra/Dockerfile -t bot-gateway .
FROM node:24-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable
WORKDIR /app

# Dependencies first, for layer caching.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.json ./
COPY packages ./packages
RUN pnpm install --frozen-lockfile

# Runtime: non-root, SQLite file on a volume, no secrets baked in.
RUN mkdir -p /data && chown node:node /data
USER node
ENV NODE_ENV=production PORT=8787 DB_PATH=/data/bot-gateway.db LLM_PROVIDER=fake
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["pnpm", "--filter", "@bot-gateway/server", "exec", "tsx", "src/main.ts"]
