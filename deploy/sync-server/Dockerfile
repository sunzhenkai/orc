# syntax=docker/dockerfile:1

FROM node:22-slim AS builder

WORKDIR /app

RUN corepack enable

COPY package.json pnpm-lock.yaml tsconfig.json ./
COPY vendor ./vendor
RUN pnpm install --frozen-lockfile

COPY src ./src
RUN pnpm build && pnpm prune --prod

FROM node:22-slim AS runtime

WORKDIR /app

RUN groupadd --system orc && useradd --system --gid orc --home-dir /data --create-home orc

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

ENV NODE_ENV=production
ENV ORC_SYNC_DATA_DIR=/data

VOLUME ["/data"]
EXPOSE 8787

USER orc

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/api/v1/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/cli/bin.js", "serve", "--host", "0.0.0.0", "--port", "8787", "--data-dir", "/data", "--bootstrap-token-env", "ORC_SYNC_BOOTSTRAP_TOKEN"]
