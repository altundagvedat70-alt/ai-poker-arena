# AI Poker Arena: production images (one build, two targets: arena, web).
#   docker build -f deploy/Dockerfile --target arena -t ai-poker-arena/arena .
#   docker build -f deploy/Dockerfile --target web   -t ai-poker-arena/web .
FROM node:22.23.2-bookworm-slim AS base
ENV CI=1 NEXT_TELEMETRY_DISABLED=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile

FROM base AS web-build
RUN pnpm --filter @arena/web build

# Game server: engine, actors, agents, persistence, WebSocket. Holds the OpenRouter key (if any).
FROM base AS arena
RUN mkdir -p /app/.arena && chown -R node:node /app/.arena
USER node
EXPOSE 4100
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.ARENA_PORT||4100)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--import", "tsx", "apps/arena/src/server/main.ts"]

# Web app: pages and the server-side proxy routes. No OpenRouter key, no database settings.
FROM web-build AS web
USER node
WORKDIR /app/apps/web
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/login',{redirect:'manual'}).then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"
CMD ["node_modules/.bin/next", "start", "--hostname", "0.0.0.0", "--port", "3000"]
