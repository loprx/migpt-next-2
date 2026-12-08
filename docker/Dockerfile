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
# 控制台也要有自己的 manifest，否则它不在 pnpm workspace 里：`COPY . .` 之后
# turbo 照样会去构建 @mi-gpt/console，而它没有 node_modules，tsup 找不到 → 构建失败。
COPY packages/console/package.json packages/console/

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

# 控制台静态产物（index.html + assets/）。`pnpm deploy` 只带 server 的生产依赖，
# 静态文件不在其中，所以单独拷到 /app/console-dist —— 与 packages/server/src/console.ts
# 的 kContainerDist 一致。缺了这一行构建照样成功，但打开 /console 只会看到
# 「控制台尚未构建」的说明页。
COPY --from=build /app/packages/console/dist /app/console-dist

EXPOSE 3000

CMD ["node", "/app/dist/index.js"]