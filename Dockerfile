# 多阶段构建：构建阶段装依赖 + 编译 TS + 构建 web；运行阶段只含产物。
#
# 构建只在 GitHub Actions 执行（buildx + GHA cache），推送 GHCR；
# 服务器只 docker compose pull，不本地构建。本地验证：docker build .
#
# 运行时约束：非 root（node uid 1000）、read-only rootfs、/tmp tmpfs，
# 数据与配置均通过 volume 挂载，镜像不含任何密钥。

# ─── 构建阶段 ───
FROM node:22-slim AS builder

WORKDIR /app
ENV npm_config_update_notifier=false

# 先拷包描述以利用 docker 层缓存
COPY package.json package-lock.json ./
COPY web/package.json web/package-lock.json ./web/

# 装依赖（含 devDependencies，构建需要 tsc/vite）
RUN --mount=type=cache,target=/root/.npm npm ci --include-workspace-root

# 拷全部源码（.dockerignore 已排除 node_modules/dist/data/config.json）
COPY . .

# 编译后端 TS → dist/，构建前端 → web/dist/
RUN npm run build

# ─── 运行阶段（slim）───
FROM node:22-slim AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV HEADLESS=true
ENV PORT=3001

# 镜像版本由 CI 注入（tag 名）；健康检查会返回该值
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION

# 只装运行时依赖；npm ci 失败即构建失败（不允许 npm install 兜底）
COPY package.json package-lock.json ./
COPY web/package.json ./web/
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --include-workspace-root

# 拷构建产物
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/web/dist ./web/dist
COPY --from=builder /app/config.example.json ./config.example.json

# data/ 通过 volume 挂载，持久化 sessions / settings / users / share tokens
RUN mkdir -p data

# 运行时只需要 node：移除 npm / corepack 及其捆绑的 node_modules（约 80MB）。
# 应用依赖在上一条 npm ci 时已装好；之后不再需要包管理器。顺带消除基础镜像自带
# npm 的漏洞面——Trivy 会把它当作 library 扫描，2026-12 曾因其捆绑的
# cross-spawn@7.0.6（CVE-2026-137199，Windows 命令注入）阻断发布。
RUN rm -rf /usr/local/lib/node_modules \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg /usr/local/bin/pnpm /usr/local/bin/pnpx

# node:22-slim 自带 uid 1000 的 node 用户。
# 让 /app 整体归 node 用户，使以 user 1000 运行时能写 data 卷。
RUN chown -R node:node /app

LABEL org.opencontainers.image.source="https://github.com/yiwufen/fin-trace" \
      org.opencontainers.image.licenses="AGPL-3.0"

EXPOSE 3001

# 健康检查：优先 /api/health；旧镜像无该端点时回退到 /（保证回滚兼容）
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "const p=process.env.PORT||3001;fetch('http://localhost:'+p+'/api/health').then(r=>r.ok?r.json().then(b=>process.exit(b.status==='ok'?0:1)):fetch('http://localhost:'+p+'/').then(x=>process.exit(x.ok?0:1))).catch(()=>process.exit(1))"

# 以非 root 用户运行（uid 1000，匹配宿主机 deployer，使 data 卷文件 deployer 可读写）
USER node

CMD ["node", "dist/index.js"]
