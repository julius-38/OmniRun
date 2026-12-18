# syntax=docker/dockerfile:1.7
# Multi-stage production image for OmniRun (Next.js + Express + OpenAI /v1 gateway)

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci

FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

FROM node:22-bookworm-slim AS runner
WORKDIR /app

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOST=0.0.0.0 \
    PORT=3000 \
    OMNIRUN_LOG_FORMAT=json \
    HOME=/home/omnirun

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 1001 omnirun \
    && useradd --system --uid 1001 --gid omnirun --create-home --home-dir /home/omnirun omnirun \
    && mkdir -p /home/omnirun/.omnirun \
    && chown -R omnirun:omnirun /home/omnirun /app

COPY --from=builder --chown=omnirun:omnirun /app/package.json ./package.json
COPY --from=builder --chown=omnirun:omnirun /app/node_modules ./node_modules
COPY --from=builder --chown=omnirun:omnirun /app/.next ./.next
COPY --from=builder --chown=omnirun:omnirun /app/public ./public
COPY --from=builder --chown=omnirun:omnirun /app/app ./app
COPY --from=builder --chown=omnirun:omnirun /app/components ./components
COPY --from=builder --chown=omnirun:omnirun /app/lib ./lib
COPY --from=builder --chown=omnirun:omnirun /app/server ./server
COPY --from=builder --chown=omnirun:omnirun /app/server.ts ./server.ts
COPY --from=builder --chown=omnirun:omnirun /app/next.config.ts ./next.config.ts
COPY --from=builder --chown=omnirun:omnirun /app/tsconfig.json ./tsconfig.json
COPY --from=builder --chown=omnirun:omnirun /app/omnirun.yaml ./omnirun.yaml

USER omnirun
EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=25s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/healthz || exit 1

CMD ["npm", "start"]
