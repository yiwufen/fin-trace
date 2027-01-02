# AGENTS.md

This file provides guidance to AI coding agents (e.g. ZCode Agent) when working with code in this repository.

## Project Status

Deployed to production (CI/CD via GitHub Actions) and under active development. The product has shipped beyond the original agent core: web frontend with account system, admin console, share tokens, mobile PWA, and a golden-set eval framework. `design-docs/` holds the agent-core specification — note parts of it predate the v3 refactor and are pending rewrite (see Design Doc Index below). All design documents are written in Chinese with English technical terms.

## What This Is

fin-trace (Graph Explorer) is a multi-hop relationship reasoning agent for financial knowledge graphs, packaged as a self-hosted web product. One process (:3001) serves four interfaces:

- **Web app** — Vite + React frontend (`web/`): chat UI, company watchlist with periodic event sync and an evidence-backed intelligence feed (V3.0; `src/intelligence/`, spec in `docs/intelligence/`), account registration with invite codes, admin console (`/admin`), share tokens (`/s/:token`), public landing page, mobile PWA; served from `web/dist/` plus `/api/*` HTTP endpoints (auth, sessions, admin, share, settings)
- **A2A Agent** — `graph_explore` skill; Agent Card at `/.well-known/agent-card.json`, JSON-RPC at `/a2a`; called by host agents (e.g. OpenClaw)
- **MCP server** — `/mcp`, exposing `graph_explore_start/status/cancel` (async submit + poll)
- **Internal agent** — the Agent Loop (EXPLORING → FINALIZE) talks to the knowledge-graph MCP service

## Architecture at a Glance

```
Browser (web app)          Host Agent (OpenClaw)      MCP client
    │ /api/* + static          │ /a2a (JSON-RPC)          │ /mcp
    ▼                          ▼                          ▼
┌──────────────────────── fin-trace (:3001) ───────────────────────┐
│  HTTP server (src/index.ts, src/api.ts, src/static-files.ts)     │
│  Auth / accounts / settings / share tokens                       │
│                                                                  │
│  Chat loop (src/chat/) — multi-turn conversation                 │
│    └→ Agent Loop (src/agent/): EXPLORING → FINALIZE              │
│              ↕ MCP (internal)                                    │
│         knowledge-graph MCP service (external)                   │
└──────────────────────────────────────────────────────────────────┘
    └→ Returns: findings + event_threads + meta (A2A Artifacts / API / SSE)
```

Core constraint: **"Library over framework"** — no agent framework, the loop is entirely in own code.

## 开发任务启动流程（每个开发任务第一步，强制）

任何会修改文件的任务，动手前必须先完成 git 环境准备——不可在 main 上直接开始编辑：

```bash
git status                                   # 工作区必须干净；有遗留改动先确认归属
git checkout main && git pull origin main    # 新分支基于最新 main
git checkout -b <type>/<short-desc>          # feature / fix / chore / docs
```

- **禁止直接在 main 上开发和提交**：main 是发布通道，只经 PR 合并更新。`.zcode/config.json` 的 PreToolUse hook（`.zcode/hooks/block-git-commit-main.py`）会**硬拦截** main 上的 `git commit` / `merge` / `cherry-pick` / `revert` / `rebase`（`--dry-run` 放行）。
- **忘切分支的补救**：未提交改动会随 `git checkout -b <branch>` 带到新分支，补切后再提交即可，不丢工作。
- push 规则：只 push 显式命名的 feature 分支；**push main 对所有人禁止**（本机 git hook + GitHub ruleset 拦截，含仓库所有者），影响远程 main 的唯一途径是 PR 合并；tag 推送（`v*` / `plugin-v*`）仍由人工执行（见下文拦截规则）。

## Build & Test Commands

```bash
npm run build       # tsc && build web workspace → dist/ + web/dist/
npm run dev         # build web then tsx src/index.ts (development run)
npm start           # node dist/index.js (production run)
npm run typecheck   # tsc --noEmit (type check only)
npm test            # deterministic unit + integration tests
```

Verification tooling:

- `npm run typecheck`
- `npm test` / `npm run test:unit` — deterministic tests (`tests/unit/`, `tests/archive-restore.test.ts`); no external KG/LLM required
- `tests/e2e/` — smoke scenarios with captured outputs (`npx tsx tests/e2e/run-scenarios.ts`)
- `eval/` — golden-set evaluation: `npx tsx eval/cli.ts run | judge | report` (specs in `docs/superpowers/specs/`; `eval/runs/`, `eval/judgments/` artifacts are gitignored)

> **开发环境注意事项**: Node.js 通过 nvm 管理（当前 v20.20.2），位于 `~/.nvm/versions/node/`。ZCode Agent 的 Bash 工具使用非交互式 shell，不会自动 source `.bashrc`，因此执行 node/npm 命令前需先 `source ~/.nvm/nvm.sh`。

## Project Structure

- `src/` — TypeScript server: agent core (`src/agent/`), chat loop (`src/chat/`), A2A (`src/a2a/`), MCP server (`src/mcp-server.ts`), HTTP API (`src/api.ts`), auth & accounts (`src/auth/`, `src/account-handler.ts`, `src/user-store.ts`), settings/share/session stores, LLM clients (`src/llm/`), personalized intelligence (`src/intelligence/`: KG gateway, SQLite store, scheduler, account routes)
- `design-docs/` — agent-core specification; `README.md` is the master index
- `web/` — npm workspace for the frontend (Vite + React + Tailwind, PWA)
- `eval/` — golden-set evaluation framework
- `tests/` — deterministic unit/integration tests (`tests/unit/`, `tests/archive-restore.test.ts`) and e2e smoke scenarios (`tests/e2e/`)
- `scripts/` — deployment automation (`deploy.sh` runs on the server; never edit deploy logic inline in workflows)
- `skills/` — cross-platform skill definitions (e.g. `fin-trace.md`)
- `docs/` — deployment guide (`deploy.md`), dsh plugin release guide (`plugin-release.md`), ops runbook, intelligence module plan and validation (`docs/intelligence/`, `README.md` is its index), historical specs/plans (`docs/superpowers/`)
- `.github/workflows/` — CI/CD pipeline (`ci.yml` quality gate, `deploy.yml` pull-only release to GHCR, plugin lanes)

## Deployment Architecture

```
GitHub Actions                       个人主机（与 news 同机，NAT 后无公网 SSH）
push tag vX.Y.Z ─→ tag/版本校验       host-auto-updater.timer (每日 03:30)
                    typecheck+tests   └→ host_updater.py (见 news/deploy/updater/)
                    单次 OCI 构建         git fetch + GHCR HEAD 校验 digest
                    解包扫描 OCI layout   git pull origin main（同步部署脚本）
                    Skopeo 保留 digest    bash scripts/deploy.sh --tag --digest
                    推送同一归档到 GHCR    目标 tag 快照 + digest pull + up -d --wait
                                          /api/health + 镜像 ID 校验（失败阻断，人工配套恢复）
push main / PR ─→ CI 质量门禁（typecheck + tests + 镜像构建 + Trivy）

镜像: ghcr.io/yiwufen/fin-trace@sha256:...（:vX.Y.Z 与 :latest 指向同一 digest，package public，provenance/SBOM）
环境: 个人主机 ~/fin-trace/（配置载体，不构建；原百度云 182.61.1.77 已停用）
```

### 部署关键约束

- **build once, deploy many** — Release 只构建一个 OCI 归档，Trivy 扫描该归档解包出的 OCI layout 后，由 Skopeo 以 `--preserve-digests` 推送同一产物；扫描与推送之间不重新构建，主机只按 digest 拉取
- **pull-only 部署** — 个人主机无公网 SSH 入口，GitHub Actions 不再 SSH 推部署；主机侧通过 `news/deploy/updater/host_updater.py`（`systemd timer` 每日定时 + 支持随时手动触发）统一拉取 `fin-trace` 与 `news`
- **tag 打在 main 提交上** — `deploy.yml` 与 `host_updater.py` 均校验 tag commit 是 main 祖先；部署前先执行 `git pull --ff-only origin main` 同步最新部署脚本；实际 Compose 配置从目标 tag 的提交快照生成
- **tag 必须与 `package.json` version 一致** — `deploy.yml` 校验 `vX.Y.Z == v<version>`；发布前在 PR 中 `npm version X.Y.Z --no-git-tag-version`，避免版本号漂移
- **主机 checkout 保持干净** — `scripts/deploy.sh` 预检拒绝脏工作区；仓库级配置修改提交进仓库，主机差异（`INGRESS_NETWORK`、`BASE_URL`、`FIN_TRACE_UID/GID`）放 `.env`，不在主机上手改追踪文件
- **GHCR package 为 public** — 主机匿名拉取；镜像不含密钥（config/data 均为 volume 挂载，`.dockerignore` 排除）
- **宿主机端口只绑 127.0.0.1** — 禁止直接暴露 3001；默认接入共享外部入口网络 `edge-net`（`edge-caddy` / `edge-cloudflared` 在 `~/edge/`；与 `knowledge-net` 的 Neo4j 隔离，同时可经 `edge-net` 直连 `http://knowledge-mcp:8000/mcp`；需要时可通过 `.env` 的 `INGRESS_NETWORK` 覆盖）
- **容器加固** — read-only rootfs + `/tmp` tmpfs、`cap_drop: ALL`、`no-new-privileges`、json-file 日志轮转（10m×5）、内存/CPU/PID 限制；运行时镜像移除 npm/corepack（Trivy 会扫描其捆绑依赖，曾因此阻断发布）
- **CI 质量门禁** — PR/push main 运行 typecheck + 单元测试 + 镜像构建 + Trivy 扫描（应用依赖 CRITICAL 且有修复即阻断，与发布同一规则）；tag 发布单次构建 OCI 归档 → Trivy（应用依赖阻断，OS 包 CRITICAL 报告）→ 通过后原样推送 GHCR（SBOM/provenance）；Dependabot 每周提依赖更新 PR（`.github/dependabot.yml`）
- **部署脚本统一入口** — `scripts/deploy.sh`：预检 → 目标 tag 配置快照 → digest pull → compose 校验/拉取 → `up -d --wait` → `/api/health` → 镜像 ID 校验；切换失败保留现场并阻断重试，按 docs/deploy.md 验证配套恢复
- **本地回滚 + 冻结保护** — 个人主机先冻结 FinTrace，按 docs/deploy.md 核验配套数据恢复后，以旧 tag、digest 和 `--rollback --paired-restore-verified` 回滚（`.deploy-hold` 防止次日定时任务自动升级回去，问题修复后删除）
- 完整部署文档：`docs/deploy.md`
- `config.json` — runtime configuration (gitignored; see `config.example.json`，首次启动会自动生成)
- `data/` — runtime data: sessions, `settings.json`（含 admin_token/invite_codes）, `users.json`, share tokens (gitignored)

### dsh 插件发布约束（plugin-release lane）

`packages/dsh-fin-trace/`（npm 包 `@lihangcz/dsh-fin-trace`）有独立的发布 lane，与服务器部署互不触发：

- **发布 = push tag `plugin-vX.Y.Z`**（触发 `plugin-release.yml`：版本一致性 + 路径相关性两道守卫 → `npm publish --provenance`）。**绝不本地 `npm publish`**——账号启用 2FA，本地 token 一律 403，CI 是唯一发布通道；本仓库已配 workspace hook（`.zcode/config.json`，PreToolUse）**硬拦截** Bash 里的 `npm publish`（`--dry-run` 放行）
- **tag 打在 main 提交上，且与 `packages/dsh-fin-trace/package.json` 的 version 严格一致**（守卫会拒绝不一致）
- **验证 lane**：插件相关路径的 PR/main push 触发 `plugin-verify.yml`（root typecheck + 插件 typecheck/build/dry-run）。路径集唯一权威源是 `.github/plugin-paths.txt`，与 `plugin-verify.yml` 内联的两份 paths 列表必须三处同步
- **link 验证通过 ≠ npm 安装可用**（0.1.2 前车之鉴）——发布前必须 `npm pack` 后在真实 profile 以 npm/tarball 安装真机验证（插件激活、工具+job 链路、web 下发 `/plugins/<pkg>/client.js` 200 且 boot 图含本包行）
- **宿主版本锚定 dsh `0.1.1-rc.2`**：`@deepseek-ai/*` devDeps 固定 exact 并全部打进 dist、不进 dependencies（防止 profile 内双实例分裂 symbol）；宿主升级需重新对齐并回归
- 完整发布文档：`docs/plugin-release.md`

### git 工作流拦截（对所有人生效）

- **push main 一律禁止（含仓库所有者）**：远程 main 是发布通道（deploy / plugin-release 的 tag 都要求打在 main 提交上），只经 PR 合并更新——**分支 + PR 是影响远程仓库的唯一途径**。三层实施：
  - ZCode 命令：`.zcode/config.json` PreToolUse hook（`.zcode/hooks/block-git-push-main.py`）**硬拦截**
  - 本机终端：`.githooks/pre-push`（`git config core.hooksPath .githooks` 启用；新 clone 后需设置一次）
  - 服务端：GitHub ruleset `main-branch-protection`（要求 PR 合并、禁删除/强推、无 bypass，管理员同受限）——**权威拦截**，`--no-verify` 绕过本地钩子也会被拒
- push 拦截范围（两层本地钩子一致）：目标为 main 的 refspec（`main` / `HEAD:main` / `+main` / `:main` 删除 / `--delete main` / `refs/heads/main`）、`--all` / `--mirror`、以及 main 分支上的裸 `git push` 与 `HEAD`/`@` refspec；`--dry-run` 放行（ZCode 层）
- **main 上提交被拦截**（ZCode 层）：开发必须在 feature 分支上进行（见上文「开发任务启动流程」），`.zcode/hooks/block-git-commit-main.py` **硬拦截** main 分支上的 `git commit` / `merge` / `cherry-pick` / `revert` / `rebase`；`--dry-run` 放行（`-n` 是 `--no-verify`，不放行），`git pull` 放行（fast-forward 同步属允许的准备工作）
- 发布 lane：分支（含 `package.json` version bump 到 X.Y.Z）→ PR 合并 → `git checkout main && git pull origin main` → `git tag vX.Y.Z main && git push origin vX.Y.Z`（`deploy.yml` 校验 tag 与 version 一致；tag 推送不拦，仍由人工执行；ruleset 只管分支）；子 shell/续行等混淆写法本地钩子不覆盖——服务端 ruleset 是兜底

## Design Document Index

Master index: `design-docs/README.md` — refer there for the full list, the v2→v3 terminology baseline, and the archive. The nine core specs were realigned to the v3 code (五意图架构) in 2026-08 and each carries a status header (`已对齐: <SHA>`).

## Project Configuration

`config.json` at project root (gitignored) stores runtime configuration, decoupled from agent logic. Full field set — see `config.example.json`:

```json
{
  "llm": {
    "provider": "openai",
    "base_url": "https://api.deepseek.com",
    "model": "deepseek-v4-pro",
    "max_tokens": 38400,
    "api_key": ""
  },
  "mcp": {
    "servers": {
      "knowledge-graph": {
        "url": "https://kg.yiyiyiwufeng.cn/mcp",
        "transport": "streamable-http",
        "api_key": ""
      }
    }
  },
  "a2a": { "inbound_token": "" }
}
```

- `llm.*` is required (unguarded reads at startup). `llm.max_tokens` doubles as the exploration token budget (fallback chain: input → `llm.max_tokens` → 128k).
- `a2a.inbound_token` is optional (A2A auth).

A second, UI-managed layer can override `config.json`: `data/settings.json` (edited via the admin console `/api/settings`) overrides LLM/MCP API keys and holds `web.admin_token` (auto-generated on first boot) and `web.invite_codes`.

## Key Architectural Decisions

- **Config-decoupled**: MCP endpoint and LLM settings live in `config.json`, not in agent code. The A2A Agent Card URL is derived from the server port.
- **Single-hop tool primitives**: Each tool fetches one *semantic* hop per call (the KG is an entity-event bipartite graph: one relationship = 2 edges, so the mapping layer sends `hops: 2` for trace — see `design-docs/tools.md`); multi-hop behavior emerges from the Agent Loop composing calls sequentially
- **Phase isolation**: EXPLORING works on compressed/summary views; FINALIZE gets the full raw event archive injected
- **Evidence traceability**: Every finding requires KU ID–backed evidence; threads validate ku_id existence against the event archive
- **Budget-aware at every level**: Token budget is config-driven (`llm.max_tokens`, 128k fallback) with multi-level compression escalation; step budget (20 EXPLORING + 2 FINALIZE) checked each iteration
- **Graceful degradation**: MCP error handling (retry → degrade → skip), LLM format auto-repair, diminishing-returns detection (consecutive identical decisions forces strategy switch)
- **Async external interfaces**: Long-running Agent Loop (3-20min) is exposed as A2A Tasks and as async MCP tools (`graph_explore_start/status/cancel`) — never a call that blocks for minutes. Internal KG communication uses MCP.

## Finding Categories

Four types: `pattern_violation`, `concentration`, `chain`, `absence`. Extraction is triggered by step thresholds, strategy switches, unexpected results, or sufficient signal. Dedup uses entity overlap + category match + keyword similarity. v3 routes findings into `entity_flags` / `cluster_flags` / `key_insights` (see `src/agent/state.ts`).

## Architecture Constraints（架构约束）

These constraints are binding — treat them as hard limits when editing code.

### Implementation Fidelity（实现保真）
- `design-docs/` is the documentation of record for the agent core (kept aligned to `src/`, each doc carries a 状态头 with an alignment SHA). Implement as written, don't improvise architecture.
- **PRs that change agent-core behavior must update the corresponding design doc in the same PR and refresh its alignment SHA (状态头"已对齐").**
- The 5 KG tools (lookup, trace, timeline, expand, scan) are fixed — do not add, remove, or rename tools.
- One semantic hop per tool call is enforced at the mapping layer; depth control is the Agent Loop's job, not a tool parameter to change.

### Config Decoupling（配置解耦）
- MCP endpoint must be read from `config.json` at startup. Never hardcode URLs into source code.
- When adding new external service dependencies, add their URLs to `config.json` as well.

### Framework Constraint（框架约束）
- Do not introduce agent frameworks (LangChain, AutoGen, CrewAI, etc.). The Agent Loop is custom code.
- Use lightweight libraries for MCP client, not orchestration layers.
- "Library over framework" — prefer composing small, focused modules over adopting a framework's abstractions.

### Evidence Traceability（证据可追溯）
- Every Finding must have `evidence: string[]` (KU IDs). No evidence = not a valid finding.
- Event Threads must validate `ku_id` against the event archive (`raw_event_archive`) before inclusion.
- `reliability_note` must be set when any degradation occurred during the session.

## Language & Style Conventions（语言与风格约定）

### Language（语言）
- Documents, design notes, and code comments: Chinese (with English technical terms where natural).
- Code identifiers (variables, functions, types, files): English.
- Git commit messages: English.

### Style（风格）
- Match the writing style of existing `design-docs/` — concise, structured with tables and code blocks, no filler prose.
- TypeScript interfaces follow the naming in `design-docs/state.md` / `src/agent/state.ts` exactly (ExplorationState, Finding, EventThread, etc.).

## Implementation Principles

- Agent core maps to `design-docs/` specs — check the spec before implementing; newer subsystems (web, accounts, share, eval, intelligence) are documented in `docs/` or only in code; the intelligence module has no per-account allowlist, its switches are global.
- `design-docs/` is the specification. Implement as written, don't improvise architecture.
