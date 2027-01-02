# 部署指南

## 架构

```
GitHub Actions (发布构建)                     个人主机（与 news 同机，NAT 后无公网 SSH）
┌───────────────────────────────┐            ┌───────────────────────────────────────┐
│ 验证: push main / PR           │            │ 每日定时拉取（或随时手动触发）          │
│  typecheck + 单元测试          │            │  host-auto-updater.timer (03:30)      │
│  docker build + Trivy 扫描     │            │    └→ host_updater.py (通用更新器)     │
│                               │   GHCR     │        ├─ 查 origin/main 最新 vX.Y.Z  │
│ 发布: push tag vX.Y.Z          │──拉取──→   │        ├─ HEAD 校验镜像已发布并取 digest│
│  tag-on-main 校验              │  (Pull)    │        └─ bash scripts/deploy.sh      │
│  typecheck + 单元测试          │            │            ├─ 目标 tag 配置快照       │
│  单次构建 OCI 归档             │            │            ├─ digest pull → 健康检查  │
│  Trivy CRITICAL 扫描(阻断)     │            │            └─ 失败阻断，人工配套恢复            │
│  Skopeo 保留 digest 推送       │            │                                       │
│  输出 tag + digest 发布摘要    │            │ 运行: fin-trace (:3001, 127.0.0.1)     │
└───────────────────────────────┘            │   ├─ /api/health  └─ data/ (volume)   │
                                             └───────────────────────────────────────┘
```

**核心原则**：build once, deploy many —— 镜像只在 CI 构建一次，扫描与推送使用同一个 OCI 归档，个人主机按 digest 拉取运行。**打 tag 发布镜像，主机每日定时拉取生效（也可随时一键立即拉取）**。

- 镜像：`ghcr.io/yiwufen/fin-trace@sha256:...`（`:vX.Y.Z` 与 `:latest` 指向同一 digest；GHCR package 为 public，主机匿名拉取；带 provenance + SBOM；Trivy 扫描归档解包出的 OCI layout 通过后才推送）
- **CI 不再 SSH 推部署**：原百度云服务器（`182.61.1.77`）已停用，个人主机位于 NAT 后无公网 SSH 入口，改为由主机侧通用更新器（见 `news` 仓库 `deploy/updater/`）统一拉取 `fin-trace` 与 `news`
- **tag 必须打在 main 分支的提交上**（`deploy.yml` 与 `host_updater.py` 均校验 tag commit 是 main 祖先；主机 `git pull origin main` 只同步部署脚本，Compose 配置取目标 tag 的提交快照）
- 版本号 `vX.Y.Z`：X 破坏性变更、Y 功能、Z 修复
- 入口网络：`docker-compose.yml` 默认接入外部共享入口网络 `edge-net`（由主机 `~/edge/` 的 `edge-caddy` / `edge-cloudflared` 反代 `fin-trace:3001`，同时可通过 `edge-net` 直连同机 `http://knowledge-mcp:8000/mcp`，且与 `knowledge-net` 中的 `knowledge-neo4j` 隔离）；如需覆盖可在 `.env` 中设置 `INGRESS_NETWORK`；端口只绑 `127.0.0.1:3001`

## CI/CD 流水线

| Workflow | 触发 | 作用 |
|----------|------|------|
| `ci.yml` | push main / PR | 质量门禁：`npm ci` → typecheck → 单元测试 → buildx OCI 构建 → 解包 OCI layout → Trivy 扫描（应用依赖 CRITICAL 阻断，与发布同一规则；不推送） |
| `deploy.yml` | push tag `vX.Y.Z` | 发布（pull-only）：tag-on-main + 版本一致性校验 → 测试 → 单次构建 OCI 归档 → Trivy 扫描（应用依赖阻断 / OS 报告）→ Skopeo 保留 digest 推送同一归档（`:vX.Y.Z` + `:latest`，provenance/SBOM）→ 输出带 digest 与立即拉取命令的 Job Summary |

> 原 `rollback.yml`（SSH 触发百度云回滚）已随百度云下线移除；回滚改为在个人主机本地执行配套恢复流程（见下方「回滚」节）。

发布质量门禁：

- **单元测试**：`npm run test:unit`（`tests/unit/` + `tests/archive-restore.test.ts` + `tests/deploy-script.test.ts`；不依赖外部 KG/LLM，部署脚本测试使用假 docker/curl）
- **镜像扫描**：Trivy 对应用依赖的 `CRITICAL`（且已有修复）阻断——PR 阶段与 tag 发布使用同一规则；Release 扫描 OCI 归档解包出的 layout，通过后才推送原归档，带已知 CRITICAL 的镜像不会进入 GHCR。OS 包 `CRITICAL` 仅报告（通过升级基础镜像修复，不阻塞业务发布）
- **供应链**：所有 GitHub Actions 固定到 commit SHA；镜像带 OCI labels、provenance 与 SBOM。Release 只构建一次，Skopeo 使用 `--all --preserve-digests` 推送扫描后的同一归档，并校验 GHCR 中两个 tag 的 digest 都与归档一致
- **版本一致性**：tag `vX.Y.Z` 必须等于 `package.json` 的 `version`（`deploy.yml` 校验）；发布前在 PR 中执行 `npm version X.Y.Z --no-git-tag-version`，避免镜像版本号与代码漂移
- **依赖更新**：Dependabot（`.github/dependabot.yml`）每周检查 npm / GitHub Actions、每月检查基础镜像，PR 同样经过上述门禁
- **可复现**：`npm ci` 失败即构建失败，不再回退到 `npm install`

### 配置快照与版本记录

- Release 只构建一个 OCI 归档，Trivy 扫描该归档解包出的 OCI layout，Skopeo 推送原归档。`SOURCE_DATE_EPOCH` 用于稳定构建时间戳，扫描与发布的一致性由 digest 校验保证。
- 主机通过 `git archive` 把目标 tag 的已提交内容导出到 `.deploy/releases/<commit>/`，Compose 使用 `--project-directory ~/fin-trace`，因此 `data/`、`config.json` 与 `.env` 仍来自部署目录，不混入 tag 外文件。
- `.env` 保存 `IMAGE_TAG`、`IMAGE_REFERENCE` 以及主机级覆盖变量（如 `INGRESS_NETWORK`、`BASE_URL`、`FIN_TRACE_UID`、`FIN_TRACE_GID`）；`scripts/deploy.sh` 写入版本记录时会自动保留其余自定义键。

## 迁移到个人主机（初次部署）

### 1. 准备目录与配置

在个人主机（与 `news` 同机，已建好 `edge-net` 与 `~/edge/` 入口层）上克隆仓库并准备数据与配置：

```bash
git clone https://github.com/yiwufen/fin-trace.git ~/fin-trace
cd ~/fin-trace

# 1. 恢复备份的 data/ 与 config.json（或首次初始化）
mkdir -p data
cp config.example.json config.json
# 编辑 config.json：填入 LLM API key；由于 knowledge-mcp 同样挂载在 edge-net，
# 可将 mcp.servers.knowledge-graph.url 指向同机内网 http://knowledge-mcp:8000/mcp

# 2. 确认 data/ 权限与容器运行 UID 一致（默认 1000:1000）
id -u && id -g
# 若主机用户非 1000:1000，可在 .env 中写入 FIN_TRACE_UID / FIN_TRACE_GID

# 3. 核对共享入口网络 edge-net 已存在（compose 默认即使用 edge-net，无需额外覆盖）
docker network inspect edge-net
```

> 确保 `~/edge/Caddyfile` 包含 `http://fin.yiyiyiwufeng.cn → fin-trace:3001`，且 Cloudflare Zero Trust 面板已添加 `fin.yiyiyiwufeng.cn → http://edge-caddy:80`。

### 2. 首次拉起服务

```bash
cd ~/fin-trace
# 使用通用更新器拉取最新已发布 tag 并完成首次部署（推荐）：
python3 ~/knowledge/repo/deploy/updater/host_updater.py \
  --config ~/ops/updater-apps.json \
  --app fin-trace

# 或手工指定已发布 tag 与 digest：
# bash scripts/deploy.sh --tag v3.0.2 --digest sha256:...
```

### 3. 启用每日定时自动更新

通用更新器与 systemd 单元维护在 `news` 仓库的 `deploy/updater/`（统一纳管 `fin-trace` 与 `news`，完整安装步骤见该目录 `README.md`）：

```bash
mkdir -p ~/ops
cp ~/knowledge/repo/deploy/updater/apps.example.json ~/ops/updater-apps.json
# 按本机实际路径核对 updater-apps.json 中的 fin-trace / news 条目
python3 ~/knowledge/repo/deploy/updater/host_updater.py --config ~/ops/updater-apps.json --dry-run

sudo cp ~/knowledge/repo/deploy/updater/host-auto-updater.service /etc/systemd/system/
sudo cp ~/knowledge/repo/deploy/updater/host-auto-updater.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now host-auto-updater.timer
```

### 4. 获取 admin_token

首次启动自动生成，写入 `data/settings.json`（不打印到日志）：

```bash
grep admin_token ~/fin-trace/data/settings.json
```

### 5. 清理旧 GitHub Secrets（可选）

原百度云的 `SSH_HOST` / `SSH_USER` / `SSH_PRIVATE_KEY` Secrets 已不再被任何 workflow 引用，可在仓库 **Settings → Secrets and variables → Actions** 中清理。GHCR 推送使用内置 `GITHUB_TOKEN`。

## 日常发布

**push main 对所有人禁止**（见 AGENTS.md「git 工作流拦截」）：改动一律经分支 + PR 合并进 main，再打 tag。

```bash
# 1. 改动在 feature 分支提交；发布前在同一 PR 执行 npm version X.Y.Z --no-git-tag-version
#    （deploy.yml 要求 tag 与 package.json version 一致）→ PR 合并进 main
# 2. 同步本地 main，打 tag 触发镜像构建与发布
git checkout main && git pull origin main
git tag vX.Y.Z main && git push origin vX.Y.Z
```

发布与生效分为两段：

1. **GitHub Actions（自动）**：校验 tag 在 main 且与 `package.json` 版本一致 → typecheck + 单元测试 → 单次构建 OCI 归档 → Trivy 扫描 → Skopeo `--preserve-digests` 推送 `:vX.Y.Z` 与 `:latest` 到 GHCR。
2. **个人主机（自动定时 / 随时手动）**：
   - 默认每天 `03:30`（± 10 分钟）由 `host-auto-updater.timer` 触发 `host_updater.py` 检查新 tag、探测 GHCR 拿到精确 `sha256` digest，并调用 `bash scripts/deploy.sh --tag vX.Y.Z --digest sha256:...`（未通过 Trivy 扫描或尚在构建的 tag 会自动跳过）。
   - 如需立即生效，在个人主机执行：
     ```bash
     python3 ~/knowledge/repo/deploy/updater/host_updater.py \
       --config ~/ops/updater-apps.json \
       --app fin-trace
     ```
     或直接复制 GitHub Actions Job Summary 中输出的 `scripts/deploy.sh --tag ... --digest ...` 命令执行。

**Trivy 阻断处理**：日志会列出包名 / CVE / 修复版本。在分支执行 `npm audit fix`（或升级对应依赖）→ `npm audit --omit=dev` 清零 → PR 合并（CI 用同一规则扫描）→ `npm version` 升版 → 打**新** tag。已推送的 tag 不要复用或强推；被阻断的 tag 不会进入 GHCR，主机更新器也会自动跳过它。

注意 Trivy 扫描的是**整个镜像**：基础镜像自带的 npm/corepack 捆绑依赖也会计入 `library` 类型，且它们只能等 Node 官方发新版才能修复。本仓库因此在运行时镜像中移除了 npm/corepack（见 `Dockerfile`）；若将来再出现来自 `/usr/local/lib/node_modules/` 的阻断，优先移除或升级基础镜像，而不是加 ignore。

**package 可见性**：公开仓库经 Actions 推送的 GHCR package **自动 public**，主机匿名拉取，无需手动设置。仅当仓库转为私有后，才需在 GitHub UI 将 package 保持 public（或给主机配置 `docker login ghcr.io`）。

## 切换前检查

- 主机需安装 Python 3、util-linux 的 `flock`。手工和更新器调用同一脚本时均对 `.deploy/` 目录加非阻塞独占锁，贯穿预检和切换。主机更新器自身的互斥仍负责脚本外的解析、冻结与人工操作协调。不要在运行中替换锁目录。
- 仅当 `data/` 为空（含隐藏项）、没有同名容器（含已停机）且没有 `.deploy/releases` 历史时，首次部署才可省略两个版本键。首次预检中断若已生成快照，须先人工核验并归档快照。已有安装须各有一条规范的 `IMAGE_TAG=vX.Y.Z`、`IMAGE_REFERENCE=ghcr.io/yiwufen/fin-trace@sha256:…`。缺项、重复、冲突时先按已验证的清单核对现场，禁止猜测补写。
- 升级前保留原 digest 的本地镜像。脚本检查原版和目标版的 OCI `org.opencontainers.image.version`、`org.opencontainers.image.revision` 与对应 Git tag 和完整提交一致。标签缺失或不符即停止。标签不替代发布来源和 digest 核验。
- 正向部署在冻结期间拒绝执行。经批准切换前，在主机更新器互斥保护下，仅临时解除 FinTrace 冻结，执行已核验的目标命令，验收完成前重新冻结（含失败或中断），再释放主机互斥。回滚全程保留冻结。

## 回滚

**涉及持久化迁移的发布**（含 v3.3.0）：在打 tag 前按主机更新器互斥流程确认无人部署，创建并核实 FinTrace 专用的 `~/fin-trace/.deploy-hold`。发布前确认主机实际执行的是已审核的新脚本，不能依赖旧脚本执行途中的 git pull。预拉取并核实新旧镜像的 digest、镜像 ID 和版本，记录旧 tag、提交及配置快照。关闭流量并暂停写入，完成下文的配套备份和恢复核验后才允许切换。启动后还要检查情报模块可用性、数据库版本、业务数据和镜像 ID；仅健康检查通过不能证明迁移完整。

1. 切换失败时保持冻结和流量隔离，确认部署进程已退出，核实容器已停止、无其他写入者。脚本会尝试停止 FinTrace，强制中断或停止失败时须人工确认。保留失败后的完整数据、配置、日志和 `.deploy/recovery-required/`，单独存放并限制访问。禁止直接重启旧镜像。
2. 经批准后，从同一备份点在隔离目录恢复完整数据和配置，核对下文的检查项及旧镜像。保留失败现场，核实切换回已验证的配套目录、权限和挂载；不要把旧库与失败后的 WAL 混用。若切换后已有写入，先评估差异和可接受的数据损失。任何证据缺失都保持停机。
3. 核对已恢复的 `.env` 中 `IMAGE_TAG` 和 `IMAGE_REFERENCE` 与旧版清单完全一致（后者为 `ghcr.io/yiwufen/fin-trace@sha256:…`）。在互斥保护下将恢复标记目录移入受保护的故障档案，再按实际清单执行下列命令。`--paired-restore-verified` 是运维对上述核验的显式确认；脚本检查冻结、版本和 digest，不代替数据验证。

```bash
cd ~/fin-trace
bash scripts/deploy.sh --tag "$OLD_TAG" --digest "$OLD_DIGEST" --rollback --paired-restore-verified
```

4. 复核实际镜像 ID、健康、情报状态、会话与关注数据后才开放流量。仅旧版回滚的健康端点返回 HTTP 404 时允许首页 HTTP 200 作为兼容检查。超时、其他错误和异常响应均不回退。继续保留冻结，待修复版本验收和批准后再解除。重复失败须重新保全现场并验证恢复。

## 运维

```bash
# 应用容器状态 / 日志 / 重启
cd ~/fin-trace && docker compose ps
cd ~/fin-trace && docker compose logs -f fin-trace
cd ~/fin-trace && docker compose restart fin-trace

# 当前运行版本与健康检查
cat ~/fin-trace/.env
curl -fsS http://127.0.0.1:3001/api/health

# 通用更新器状态与日志
systemctl list-timers host-auto-updater.timer
journalctl -u host-auto-updater.service -n 100 --no-pager
sudo systemctl start host-auto-updater.service   # 手动立即巡检全部应用
```

**端口**：compose 只把 3001 绑到 `127.0.0.1`，公网流量一律经入口反代进入；不要改回 `0.0.0.0:3001`。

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

在无写入者的同一时间点，将完整 `data/`（用户、设置、会话、分享和 SQLite 及其 WAL 配套文件）、实际数据库路径（如另配）、`config.json`、`.env` 与运行镜像和 Compose 快照标识一起保存到受保护的独立位置。记录校验和、属主权限、数据库版本、关键表计数和业务文件清单。在线 SQLite 备份可用于预演，不能单独保证文件与数据库一致。

在隔离副本中核对校验和与清单、SQLite `integrity_check`、`foreign_key_check`、`user_version`、关键表计数和业务文件可读性，禁用外联与投递，用匹配的旧镜像验证副本。切换前保持写入暂停，禁止自动覆盖在线数据。

## 环境参考

| 项目 | 值 |
|------|-----|
| 主机 | 个人主机（WSL2，与 `news` 同机，NAT 后无公网 SSH） |
| 用户 | `ywf`（uid 1000；若主机用户非 1000，在 `.env` 中通过 `FIN_TRACE_UID`/`FIN_TRACE_GID` 覆盖） |
| 项目路径 | `~/fin-trace/`（compose/配置载体，不再构建） |
| 镜像 | `ghcr.io/yiwufen/fin-trace`（public，provenance/SBOM） |
| 入口网络 | 共享外部网络 `edge-net`（由 `~/edge/` 的 `edge-caddy` / `edge-cloudflared` 反代；可通过 `.env` 的 `INGRESS_NETWORK` 覆盖） |
| 自动更新 | `news/deploy/updater/host_updater.py` + `host-auto-updater.timer`（每日 03:30 定时拉取，支持随时手动触发） |
| Admin token | 见主机 `~/fin-trace/data/settings.json`（**不要写入文档/git**） |

## Web 前端与账户系统

- **无独立前端服务**：镜像构建已包含 web 前端（Dockerfile 多阶段构建中执行 `npm run build -w web`），由同一容器托管
- **账户注册需邀请码**：邀请码在管理后台（`/admin`）维护，存于 `data/settings.json` 的 `web.invite_codes`
- **用户数据**：`data/users.json`；备份 `data/` 目录即覆盖会话、设置（admin_token/邀请码）、分享令牌、用户与情报数据库 `data/intelligence.db`
- **健康检查**：容器 HEALTHCHECK + 部署脚本均使用 `/api/health`（旧镜像回退 `/`）
- **Service Worker 更新**：注册 URL 为 `/sw.js?v=<package.json version>`，每个版本都是全新的缓存 key，浏览器与 CDN 边缘都必然回源拿最新 `sw.js`。源站虽对 `sw.js` 返回 `no-cache`，但 Cloudflare 的 Browser Cache TTL 会按 `.js` 扩展名把响应头改写成 `max-age=14400`，不能依赖源站头。`CACHE_VERSION` 只在需要丢弃旧缓存内容时才升

## 踩坑记录

### ghcr.io 拉取失败

如果个人主机无法直连 `ghcr.io`，需给 dockerd 配置代理（systemd drop-in），并在 `host-auto-updater.service` 中配置 `HTTPS_PROXY` 环境变量。失败时依次检查：`systemctl show docker --property=Environment`、`curl -sI https://ghcr.io/v2/`。

`scripts/deploy.sh` 对 `docker pull` 与切换前的 `compose pull` 做有限次重试（`RETRY_ATTEMPTS`，默认 3 次；退避 `RETRY_BASE_DELAY` × 次序，默认 15s / 30s）。已观察到的失败形态有 TLS handshake timeout、拉到一半 EOF、以及对真实存在的 digest 报 not found（代理链路假阴性，本机匿名 HEAD 同一 digest 返回 200）。重试耗尽才视为失败，此时仍发生在写 `.env` 之前，线上不受影响。

### 主机 checkout 必须保持干净

部署脚本的预检会拒绝脏工作区（`git status --porcelain --untracked-files=no` 非空即失败）。处理原则：

1. 确认仓库已包含等价改动（网络名、外网 URL、UID 等主机差异统一放 `.env`，不手改 `docker-compose.yml`）
2. `git status` 确认改动归属
3. `git checkout -- <file>` 丢弃本地手改，再重新执行部署

仓库内配置的修改一律提交进仓库、随 release 下发，不在主机上手改。主机 `main` 保留最新部署工具；实际运行配置来自 `.deploy/releases/<commit>/` 的目标 tag 快照，二者用途不同。

### 部署失败 / 健康检查失败

拉取或 Compose 校验失败时尚未启动候选容器。切换前脚本建立 `.deploy/recovery-required/`，保存原有 `.env` 副本（若存在），再写入候选配置。目录存在时拒绝后续部署和回滚；此时 `.env` 只表示尝试过的目标。即使 `up` 报错也可能已执行迁移。请按[回滚](#回滚)保全并核验现场，禁止绕过脚本执行 `compose up`。

### 历史遗留：本地 Registry（已于 2026-08 下线）

早期部署使用 `localhost:5000` 本地 registry + htpasswd 认证 + 服务器端构建（`--network host` + `BUILD_PROXY`）。迁移 GHCR 后相关复杂度全部移除；服务器上 `registry-data/`、`registry-auth/` 目录与 `docker-compose.yml.bak.20260815` 手改备份待清理。

### 历史遗留：凭据轮换

2026-08 之前的文档版本曾明文写入 Registry 密码与 admin token（已进 git 历史）。若使用旧环境，请轮换：删除 `data/settings.json` 中的 `admin_token` 字段让服务重新生成。
