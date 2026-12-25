# 部署指南

## 架构

```
GitHub Actions (美国)                         百度服务器 (北京)
┌───────────────────────────────┐            ┌──────────────────────────────┐
│ 验证: push main / PR           │            │ 运行（edge 入口层 + 应用）     │
│  typecheck + 单元测试          │            │                              │
│  docker build + Trivy 扫描     │            │  edge-caddy (~/edge/)        │
│                               │            │    │ edge-net: fin-trace:3001  │
│ 发布: push tag vX.Y.Z          │    SSH     │    ▼                         │
│  tag-on-main 校验              │──触发──→   │  fin-trace (:3001)           │
│  typecheck + 单元测试          │            │    ├─ /api/health            │
│  单次构建 OCI 归档             │            │    └─ data/ (volume)         │
│  Trivy CRITICAL 扫描(阻断)     │            │                              │
│  Skopeo 保留 digest 推送       │            │  edge-cloudflared            │
│  bash scripts/deploy.sh        │            │    └─ Cloudflare Tunnel      │
│    目标 tag 配置快照            │            │                              │
│    digest pull→健康检查         │            │ 镜像: GHCR public             │
└───────────────────────────────┘            └──────────────────────────────┘
```

**核心原则**：build once, deploy many —— 镜像只在 CI 构建一次，扫描与推送使用同一个 OCI 归档，服务器按 digest 拉取运行。**打 tag 即发布**。

- 镜像：`ghcr.io/yiwufen/fin-trace@sha256:...`（`:vX.Y.Z` 与 `:latest` 指向同一 digest；GHCR package 为 public，服务器匿名拉取；带 provenance + SBOM；Trivy 扫描归档解包出的 OCI layout 通过后才推送）
- 服务器 dockerd 走代理（`127.0.0.1:7890`）拉取 ghcr.io
- **tag 必须打在 main 分支的提交上**（`deploy.yml` 校验 tag commit 是 main 祖先；服务器 `git pull origin main` 只同步部署工具，Compose 配置取目标 tag 的提交快照）
- 版本号 `vX.Y.Z`：X 破坏性变更、Y 功能、Z 修复
- 入口层：Caddy 与 Cloudflare Tunnel 属于独立的 `edge` 项目（`~/edge/`，容器 `edge-caddy` / `edge-cloudflared`），通过 external 网络 `edge-net` 反代 `fin-trace:3001`。fin-trace 只使用 `edge-net`。

## CI/CD 流水线

| Workflow | 触发 | 作用 |
|----------|------|------|
| `ci.yml` | push main / PR | 质量门禁：`npm ci` → typecheck → 单元测试 → buildx OCI 构建 → 解包 OCI layout → Trivy 扫描（应用依赖 CRITICAL 阻断，与发布同一规则；不推送） |
| `deploy.yml` | push tag `vX.Y.Z` | 发布：tag-on-main + 版本一致性校验 → 测试 → 单次构建 OCI 归档 → Trivy 扫描（应用依赖阻断 / OS 报告）→ Skopeo 保留 digest 推送同一归档（`:vX.Y.Z` + `:latest`，provenance/SBOM）→ SSH 按 digest 部署 → 健康检查/自动回滚 |
| `rollback.yml` | 手动 `workflow_dispatch` | 解析旧 tag 的 digest，连同该 tag 的配置快照重新部署（不构建、不扫描）；与 Release 共用 `production-deploy` 并发组 |

发布质量门禁：

- **单元测试**：`npm run test:unit`（`tests/unit/` + `tests/archive-restore.test.ts` + `tests/deploy-script.test.ts`；不依赖外部 KG/LLM，部署脚本测试使用假 docker/curl）
- **镜像扫描**：Trivy 对应用依赖的 `CRITICAL`（且已有修复）阻断——PR 阶段与 tag 发布使用同一规则；Release 扫描 OCI 归档解包出的 layout，通过后才推送原归档，带已知 CRITICAL 的镜像不会进入 GHCR。OS 包 `CRITICAL` 仅报告（通过升级基础镜像修复，不阻塞业务发布）
- **供应链**：所有 GitHub Actions 固定到 commit SHA；镜像带 OCI labels、provenance 与 SBOM。Release 只构建一次，Skopeo 使用 `--all --preserve-digests` 推送扫描后的同一归档，并校验 GHCR 中两个 tag 的 digest 都与归档一致
- **版本一致性**：tag `vX.Y.Z` 必须等于 `package.json` 的 `version`（`deploy.yml` 校验）；发布前在 PR 中执行 `npm version X.Y.Z --no-git-tag-version`，避免镜像版本号与代码漂移
- **依赖更新**：Dependabot（`.github/dependabot.yml`）每周检查 npm / GitHub Actions、每月检查基础镜像，PR 同样经过上述门禁
- **可复现**：`npm ci` 失败即构建失败，不再回退到 `npm install`

### 配置快照与版本记录

- Release 只构建一个 OCI 归档，Trivy 扫描该归档解包出的 OCI layout，Skopeo 推送原归档。`SOURCE_DATE_EPOCH` 用于稳定构建时间戳，扫描与发布的一致性由 digest 校验保证。
- 服务器通过 `git archive` 把目标 tag 的已提交内容导出到 `.deploy/releases/<commit>/`，Compose 使用 `--project-directory ~/fin-trace`，因此 `data/` 与 `config.json` 仍来自部署目录，不混入 tag 外文件。
- `.env` 保存 `IMAGE_TAG` 与 `IMAGE_REFERENCE`。新 Compose 按 `IMAGE_REFERENCE` 拉取；回滚旧 tag 时仍使用旧 Compose，并通过 `IMAGE_TAG=vX.Y.Z@sha256:...` 固定 digest。
- Release 与 Rollback 的 GitHub Actions 并发组均为 `production-deploy`。服务器手工操作仍应避免与工作流同时执行。

## 初次部署

> 本节为一次性迁移 / 全新服务器初始化指南，**已于 2026-08-16 全部执行完毕**（v1.0.0 上线）；日常操作见下方"日常发布"。勿无脑重跑 §1——下方 drop-in 是覆盖写，会抹掉服务器现有 `NO_PROXY` 中的 `baidubce.com` 项。

### 1. 服务器一次性配置

dockerd 代理（拉取 ghcr.io 用）+ 下线旧本地 registry。

本服务器现状（2026-08-15 已配）：`/etc/systemd/system/docker.service.d/http-proxy.conf` 已存在且生效，`NO_PROXY=localhost,127.0.0.1,baidubce.com`——代理部分**无需执行**；下方片段仅用于全新服务器：

```bash
ssh deployer@182.61.1.77

# dockerd 代理（仅全新服务器需要；本服务器已配置，勿覆盖）
sudo mkdir -p /etc/systemd/system/docker.service.d
sudo tee /etc/systemd/system/docker.service.d/proxy.conf > /dev/null <<'EOF'
[Service]
Environment="HTTP_PROXY=http://127.0.0.1:7890"
Environment="HTTPS_PROXY=http://127.0.0.1:7890"
Environment="NO_PROXY=localhost,127.0.0.1"
EOF
sudo systemctl daemon-reload
sudo systemctl restart docker   # ⚠ 所有容器短暂中断，选低峰执行

# 下线本地 registry（镜像分发已迁移 GHCR；已执行）
# git 走代理（服务器无法直连 GitHub）
export http_proxy=http://127.0.0.1:7890
export https_proxy=http://127.0.0.1:7890
export no_proxy=localhost,127.0.0.1
cd ~/fin-trace
git pull origin main
docker rm -f fin-trace-registry
# registry-data/ registry-auth/ 目录暂保留，确认稳定后可手动清理
```

### 2. GitHub Secrets

仓库 **Settings → Secrets and variables → Actions**：

| Secret | 值 |
|--------|-----|
| `SSH_HOST` | `182.61.1.77` |
| `SSH_USER` | `deployer` |
| `SSH_PRIVATE_KEY` | CI 专用密钥对的私钥内容（`ssh-keygen -t ed25519 -C "fin-trace-ci"` 生成，公钥在服务器 `~/.ssh/authorized_keys`） |

GHCR 推送用 `GITHUB_TOKEN`（workflow 内置 `packages: write`），无需配置。**删除** 旧的 `REGISTRY_USER` / `REGISTRY_PASSWORD`。

### 3. 启动服务（首次）

```bash
ssh deployer@182.61.1.77 'cd ~/fin-trace && docker compose up -d'
```

首次启动需在首个 release tag 推送之后执行（此前 GHCR 上尚无 latest 镜像）；存量服务器迁移无需此步。

### 4. 获取 admin_token

首次启动自动生成，写入 `data/settings.json`（不打印到日志）：

```bash
ssh deployer@182.61.1.77 'grep admin_token ~/fin-trace/data/settings.json'
```

浏览器访问 `https://fin.yiyiyiwufeng.cn/admin`，输入令牌登录管理后台。

## 日常发布

**push main 对所有人禁止**（见 AGENTS.md「git 工作流拦截」）：改动一律经分支 + PR 合并进 main，再打 tag。

```bash
# 1. 改动在 feature 分支提交；发布前在同一 PR 执行 npm version X.Y.Z --no-git-tag-version
#    （deploy.yml 要求 tag 与 package.json version 一致）→ PR 合并进 main
# 2. 同步本地 main，打 tag 触发部署
git checkout main && git pull origin main
git tag vX.Y.Z main && git push origin vX.Y.Z
```

CI 自动完成：

1. 校验 tag commit 在 main 上，且 `vX.Y.Z` 与 `package.json` 的 `version` 一致（否则立即失败）
2. typecheck + 单元测试
3. buildx 单次构建带 provenance/SBOM 的 OCI 归档 → 解包为 OCI layout 后由 Trivy 扫描（应用依赖 CRITICAL 且已有修复才阻断；OS 包仅报告）
4. 扫描通过后用 Skopeo 保留 digest 推送同一归档到 GHCR（`:vX.Y.Z` + `:latest`，附 provenance/SBOM）
5. SSH 服务器先执行 `git pull --ff-only origin main` 同步部署工具，再调用 `bash scripts/deploy.sh --tag vX.Y.Z --digest sha256:...`；Release 与 Rollback 都在调用脚本前同步，避免旧脚本不识别新参数
6. 部署脚本：预检 → `git pull --ff-only` 同步工具 → 生成目标 tag 配置快照 → 按 digest 拉取（失败自动重试，最多 3 次）并校验 Compose → 原子写 `.env` → `up -d --wait` → `/api/health` → 校验运行镜像 ID
7. 切换后失败：自动回滚到部署前的 digest 与 Compose 配置快照（仅当旧 tag 也是 `vX.Y.Z`）；配置校验失败发生在写 `.env` 之前，不会留下错误版本记录

**Trivy 阻断处理**：日志会列出包名 / CVE / 修复版本。在分支执行 `npm audit fix`（或升级对应依赖）→ `npm audit --omit=dev` 清零 → PR 合并（CI 用同一规则扫描）→ `npm version` 升版 → 打**新** tag。已推送的 tag 不要复用或强推；2026-12-21 之前发布的镜像是在推送后才扫描，`v1.2.2` 是唯一一个带已知 CRITICAL 进入 GHCR 的版本（未部署），可删除。

注意 Trivy 扫描的是**整个镜像**：基础镜像自带的 npm/corepack 捆绑依赖也会计入 `library` 类型，且它们只能等 Node 官方发新版才能修复。本仓库因此在运行时镜像中移除了 npm/corepack（见 `Dockerfile`）；若将来再出现来自 `/usr/local/lib/node_modules/` 的阻断，优先移除或升级基础镜像，而不是加 ignore。

**package 可见性**：公开仓库经 Actions 推送的 GHCR package **自动 public**（2026-08-16 v1.0.0 首发实测），服务器匿名拉取，无需手动设置。仅当仓库转为私有后，才需在 GitHub UI 将 package 保持 public（或给服务器配置 ghcr 登录）。

## 回滚

优先使用 GitHub Actions 的 **Rollback** workflow（`rollback.yml`）：填入旧 tag（如 `v1.2.0`）即可，不重新构建。

手动回滚（等价）：

```bash
ssh deployer@182.61.1.77 'cd ~/fin-trace && bash scripts/deploy.sh --tag vX.Y.Z --digest sha256:... --rollback'
```

- `--rollback` 表示人工回滚：使用目标 tag 的配置快照，仍执行 digest 拉取、健康检查与镜像 ID 校验；失败时不再自动重启上一版，但会恢复部署前的 `.env`，避免版本记录指向未确认版本。
- 健康检查兼容旧镜像：优先 `/api/health`，旧版本没有该端点时回退到 `/`。
- GHCR 保留全部历史 tag。`.env` 同时记录 `IMAGE_TAG` 与 `IMAGE_REFERENCE`；回滚后下一个正常 release 会原子更新两者，无需手动恢复。

## 运维

```bash
# 应用容器状态 / 日志 / 重启
ssh deployer@182.61.1.77 'cd ~/fin-trace && docker compose ps'
ssh deployer@182.61.1.77 'cd ~/fin-trace && docker compose logs -f fin-trace'
ssh deployer@182.61.1.77 'cd ~/fin-trace && docker compose restart fin-trace'

# 当前运行版本
ssh deployer@182.61.1.77 'cat ~/fin-trace/.env'
ssh deployer@182.61.1.77 'curl -fsS http://127.0.0.1:3001/api/health'

# 入口层（Caddy 属 edge 项目）
ssh deployer@182.61.1.77 'docker logs edge-caddy'
ssh deployer@182.61.1.77 'docker logs edge-cloudflared'
ssh deployer@182.61.1.77 'docker restart edge-caddy'   # 应用 Caddyfile 变更
ssh deployer@182.61.1.77 'docker network inspect edge-net'
```

`docker network inspect edge-net` 应看到 `fin-trace` / `lura-web` / `edge-caddy` / `edge-cloudflared` 四个成员。

**端口**：compose 只把 3001 绑到 `127.0.0.1`，公网流量一律经 `edge-caddy`（Cloudflare Tunnel）进入；不要改回 `0.0.0.0:3001`。

## 生产加固

- **非 root**：容器以 `node`（uid 1000）运行，与宿主机 `deployer` 的 uid 一致，`data/` 卷可读写
- **read-only rootfs**：`read_only: true` + `/tmp` tmpfs；`config.json` 以 `:ro` 挂载；运行时只写 `data/`
- **最小权限**：`cap_drop: [ALL]` + `security_opt: [no-new-privileges:true]` + `pids_limit: 256`
- **日志轮转**：json-file，单文件 10m × 5，避免磁盘被日志打满
- **资源限制**：`mem_limit: 1536m`、`mem_reservation: 256m`、`cpus: 1.5`
- **优雅退出**：应用处理 `SIGTERM`/`SIGINT`，排空空闲连接；SSE 最多保留 15s，compose `stop_grace_period: 30s`
- **健康检查**：独立 `/api/health`（无需 admin token），返回 `status/version/uptime`；容器 HEALTHCHECK 优先用它，旧镜像回退 `/`
- **情报模块不在健康检查内**：`/api/health` 通过不代表 V3.0 情报模块可用。发版后看一眼日志：`docker logs fin-trace 2>&1 | grep 情报模块`，应出现"情报模块已启动"；出现"情报模块启动失败，已降级"时聊天不受影响，但页面加载后不显示情报入口，优先检查 `data/` 卷是否对 uid 1000 可写；出现"情报模块已按配置关闭"说明 `intelligence.enabled=false`
- **情报模块的配置与开关**：`config.json` 没有 `intelligence` 节时使用代码默认值（与 `config.example.json` 逐键一致，有测试锁定），默认开启。开关是全局的，没有账号白名单，发版后对所有账号生效。`intelligence.enabled=false` 关闭整个模块并回退为原聊天界面，`intelligence.indirect_enabled=false` 只关间接提醒；改完 `config.json` 执行 `docker compose restart fin-trace` 生效。回退到不含本模块的旧版本前，先按"数据备份"做一致性备份；旧版本不读取 `intelligence.db`，文件留在原地即可
- **运行时**：`node:22-slim`（Node 22 LTS）；`npm ci --omit=dev`，不回退 `npm install`；装完依赖后**移除 npm / corepack 及其捆绑 node_modules**（运行时只需 `node`，镜像更小，且 Trivy 不再扫到基础镜像自带 npm 的漏洞）

## 数据备份

```bash
ssh deployer@182.61.1.77 'tar czf - ~/fin-trace/data' > fin-trace-data-backup-$(date +%F).tar.gz
```

`data/` 自 V3.0 起含 SQLite 数据库 `intelligence.db`（WAL 模式，运行时旁边会有 `-wal` / `-shm` 文件），保存关注的公司、事件缓存、情报、已读与收藏。上面的命令会把整个目录一起打包，但服务运行中打包不保证数据库快照一致。发版或回退前需要可恢复的一致备份时，先停服务再打包，打完立即启动：

```bash
ssh deployer@182.61.1.77 'cd ~/fin-trace && docker compose stop fin-trace && tar czf - data > /tmp/fin-trace-data.tgz; docker compose start fin-trace; cat /tmp/fin-trace-data.tgz; rm -f /tmp/fin-trace-data.tgz' > fin-trace-data-backup-$(date +%F).tar.gz
```

## 环境参考

| 项目 | 值 |
|------|-----|
| 服务器 | 182.61.1.77 (百度云, 3.8 GB) |
| 用户 | deployer (uid 1000) |
| 代理 | 127.0.0.1:7890（dockerd systemd drop-in） |
| 项目路径 | ~/fin-trace/（compose/配置载体，不再构建） |
| 镜像 | ghcr.io/yiwufen/fin-trace（public，provenance/SBOM） |
| 入口层 | ~/edge/（edge-caddy / edge-cloudflared，external 网络 edge-net） |
| 域名 | https://fin.yiyiyiwufeng.cn（Caddy → fin-trace:3001） |
| Admin token | 见服务器 `~/fin-trace/data/settings.json`（**不要写入文档/git**） |

## Web 前端与账户系统

- **无独立前端服务**：镜像构建已包含 web 前端（Dockerfile 多阶段构建中执行 `npm run build -w web`），由同一容器托管
- **账户注册需邀请码**：邀请码在管理后台（`/admin`）维护，存于 `data/settings.json` 的 `web.invite_codes`
- **用户数据**：`data/users.json`；备份 `data/` 目录即覆盖会话、设置（admin_token/邀请码）、分享令牌、用户与情报数据库 `data/intelligence.db`
- **健康检查**：容器 HEALTHCHECK + CI 部署脚本均使用 `/api/health`（旧镜像回退 `/`）
- **Service Worker 更新**：注册 URL 为 `/sw.js?v=<package.json version>`，每个版本都是全新的缓存 key，浏览器与 CDN 边缘都必然回源拿最新 `sw.js`。源站虽对 `sw.js` 返回 `no-cache`，但 Cloudflare 的 Browser Cache TTL 会按 `.js` 扩展名把响应头改写成 `max-age=14400`，不能依赖源站头。`CACHE_VERSION` 只在需要丢弃旧缓存内容时才升

## 踩坑记录

### ghcr.io 拉取失败

pull 走 dockerd 代理（systemd drop-in）。失败时依次检查：`systemctl show docker --property=Environment`（代理是否生效）、`curl -x http://127.0.0.1:7890 -sI https://ghcr.io/v2/`（代理规则是否放行 GitHub CDN）。

`scripts/deploy.sh` 对 `docker pull` 与切换前的 `compose pull` 做有限次重试（`RETRY_ATTEMPTS`，默认 3 次；退避 `RETRY_BASE_DELAY` × 次序，默认 15s / 30s）。已观察到的失败形态有 TLS handshake timeout、拉到一半 EOF、以及对真实存在的 digest 报 not found（代理链路假阴性，本机匿名 HEAD 同一 digest 返回 200）。重试耗尽才视为失败，此时仍发生在写 `.env` 之前，线上不受影响。Release / Rollback 的 ssh `command_timeout` 为 40 分钟，覆盖最坏情况（3 次拉取 + `up --wait` 180s + 健康检查），不要调回 10 分钟。

### 服务器 checkout 必须保持干净

部署脚本的预检会拒绝脏工作区（`git status --porcelain --untracked-files=no` 非空即失败）。2026-08-16 首次部署曾因服务器手改 `docker-compose.yml` 阻塞 `git pull`；2026-12-21 入口层迁移时也出现过同样的本地改动。处理原则：

1. 确认仓库已包含等价改动（本仓库 compose 已指向 `edge-net`）
2. `git status` 确认改动归属
3. `git checkout -- <file>` 丢弃服务器手改，再重新执行部署

服务器上的配置修改一律提交进仓库、随 release 下发，不在服务器上手改。服务器 `main` 保留最新部署工具；实际运行配置来自 `.deploy/releases/<commit>/` 的目标 tag 快照，二者用途不同。

### 部署失败 / 健康检查失败

`scripts/deploy.sh` 会打印容器日志并自动回滚到部署前的 digest 与配置快照（仅当旧 tag 为 `vX.Y.Z`）。若自动回滚也失败，脚本会恢复部署前的 `.env`；此时仍须立即检查实际运行容器：

```bash
ssh deployer@182.61.1.77 'cd ~/fin-trace && docker compose logs --tail 100 fin-trace'
ssh deployer@182.61.1.77 'cd ~/fin-trace && docker compose ps'
```

修复后重新打 tag，或用 `Rollback` workflow 部署已知可用版本。**不要**在服务器上手工 `docker compose up` 绕过脚本，否则 `.env` 与实际运行版本可能不一致。

### 历史遗留：本地 Registry（已于 2026-08 下线）

早期部署使用 `localhost:5000` 本地 registry + htpasswd 认证 + 服务器端构建（`--network host` + `BUILD_PROXY`）。迁移 GHCR 后相关复杂度全部移除；服务器上 `registry-data/`、`registry-auth/` 目录与 `docker-compose.yml.bak.20260815` 手改备份待清理。

### 历史遗留：凭据轮换

2026-08 之前的文档版本曾明文写入 Registry 密码与 admin token（已进 git 历史）。若使用旧环境，请轮换：删除 `data/settings.json` 中的 `admin_token` 字段让服务重新生成。
