# syntax=docker/dockerfile:1
# ---------------------------------------------
# CodexGate · Codex 反代网关
# 默认基础镜像：node:24-bookworm-slim（官方 slim，体积小、无额外运行时）
# ---------------------------------------------

# ---- 1. 前端构建 ----
FROM node:24-bookworm-slim AS web
WORKDIR /build/web
# 先只拷依赖清单，命中缓存
COPY apps/web/package.json apps/web/package-lock.json* ./
RUN npm install --no-audit --no-fund
COPY apps/web/ ./
RUN npm run build

# ---- 2. 运行依赖 ----
FROM node:24-bookworm-slim AS deps
WORKDIR /build
COPY apps/package.json apps/package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

# ---- 3. 运行时 ----
FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    DATA_DIR=/data

# 只用 root 读文件、非 root 跑服务
RUN useradd -r -u 10001 -m -d /home/codex codex
COPY --from=deps /build/node_modules ./node_modules
COPY apps/package.json ./package.json
COPY apps/server ./server
COPY --from=web /build/web/dist ./web/dist
RUN mkdir -p /data && chown -R codex:codex /data /app
VOLUME ["/data"]
USER codex

EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "const p=process.env.PANEL_PATH||'/panel';fetch('http://127.0.0.1:'+(process.env.PORT||8787)+p+'/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.ts"]
