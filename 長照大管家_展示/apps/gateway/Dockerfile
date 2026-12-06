# gateway（TypeScript／Hono）。建置時的工作目錄是專案根目錄（npm workspaces 共用 package-lock.json）。
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/gateway/package.json apps/gateway/
COPY apps/web/package.json apps/web/
RUN npm ci -w apps/gateway --include-workspace-root=false --no-audit --no-fund
COPY apps/gateway apps/gateway
RUN npm run build -w apps/gateway

FROM node:22-slim
ENV NODE_ENV=production TZ=Asia/Taipei
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/gateway/package.json apps/gateway/package.json
COPY --from=build /app/apps/gateway/dist apps/gateway/dist
COPY shared shared
WORKDIR /app/apps/gateway
USER node
CMD ["node", "dist/main.js"]
