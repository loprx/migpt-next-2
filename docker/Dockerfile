FROM node:22-slim AS build

ENV CI=1 \
    TURBO_TELEMETRY_DISABLED=1

RUN npm install -g pnpm@9.15.9

WORKDIR /app

# Manifests and lockfile first, so a source edit reuses the install layer.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/config/package.json packages/config/
COPY packages/utils/package.json packages/utils/
COPY packages/stream/package.json packages/stream/
COPY packages/openai/package.json packages/openai/
COPY packages/miot/package.json packages/miot/
COPY packages/chat/package.json packages/chat/
COPY packages/engine/package.json packages/engine/
COPY packages/next/package.json packages/next/
COPY packages/server/package.json packages/server/

RUN --mount=type=cache,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store

COPY . .

RUN pnpm build

# Self-contained runtime bundle: /out holds the built server and its production deps only.
RUN --mount=type=cache,target=/pnpm/store \
    pnpm --filter @mi-gpt/server deploy --prod --store-dir /pnpm/store /out

FROM node:22-slim AS runtime

ENV NODE_ENV=production \
    PORT=3000

# The app writes its Mi account token cache (.mi.json) into the working directory;
# /data is a persistent volume so a restart does not have to log in again.
WORKDIR /data

COPY --from=build /out /app

EXPOSE 3000

CMD ["node", "/app/dist/index.js"]