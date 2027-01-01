# FinTrace V3.0 个性化情报与持续追踪

> 实施计划 · 基线 `cffb607`（v2.0.2）· 2026-12-24 · 已在分支 `feature/intelligence-v3` 实现，各阶段完成情况见文末交接记录  
> V3.0 指 Web 产品版本。现有 Agent 的 v3 五意图架构保持不变。

用户关注 A 公司后，系统定期收集新事件。用户能看懂发生了什么、为什么与 A 有关、依据在哪里，并能把问题带入现有深度研究。先验证直接事件，再验证关联公司发生变化时，用户能否获得有用的间接线索。

## 开发顺序与交付

从 [Phase 0](./phase-0-kg-validation.md) 开始。每份文件可以单独交给实施者，按勾选项记录进度，在末尾填写交接结果。表内工期为单人开发估算，不含上游改造、等待数据或招募试用用户的时间。

| 顺序 | 阶段文件 | 用户可见结果或决策 | 估算 |
|---|---|---|---|
| 0 | [图谱能力验证](./phase-0-kg-validation.md) | 确定支持哪些公司、可核验哪些关系、同步会漏掉什么 | 1～2 日 |
| 1 | [实体、存储与关注](./phase-1-watchlist.md) | 两个用户可独立搜索、关注、取消关注同一家公司 | 3～5 日 |
| 2 | [事件同步与直接情报](./phase-2-event-sync.md) | 同步可恢复，重复抓取不重复提醒，能查到事件依据 | 3～5 日 |
| 3 | [情报首页、公司档案与调查](./phase-3-workspace.md) | 用户从首次关注走到查看证据、主动发起调查 | 4～6 日 |
| 4 | [间接关联监控](./phase-4-indirect.md) | B 的事件未提及 A 时，仍能向 A 的关注者解释关联 | 5～8 日 |
| 5 | [质量、成本与试用验收](./phase-5-validation.md) | 按实测记录决定开放直接情报、间接情报或继续试运行 | 3～5 日 |

合计约 19～31 个开发日。Phase 3 完成后可先内测直接情报。Phase 4 依赖 Phase 0 的关系证据结论，证据不足时可使用已核验关系做小范围验证，保持自动扩展关闭。Phase 5 分别评价两条路径。

## 版本范围

- **P0** 公司识别、关注、基础档案、定期同步、直接情报、一层关联公司的间接线索、证据详情和调查草稿。
- **P1** 已读、收藏、每日站内摘要、按关系跟踪。已读与收藏随 Phase 3 规划，摘要和关系订阅在直接情报稳定后按需启用。
- **后续** 投资假设跟踪、跨公司对比、站外推送、支付和自动续费。本阶段的订阅指用户订阅信息。暂不承诺全市场实时覆盖或价格预测。

## 共享技术约定

News 的 KG 与 Sync API 契约来源、漂移门禁及双仓验证见 [契约检查](./kg-contract.md)。

| 范围 | 约定 |
|---|---|
| 服务端 | 新建 `src/intelligence/`，分为 `kg/`、`db/`、`services/`、`jobs/` 和 `handler.ts`。在 [账号路由](../../src/account-handler.ts) 已登录分支接入，用户 ID 只取自服务端认证结果 |
| 图谱 | 复用 [KgMcpClient](../../src/agent/mcp-client.ts) 和 [五工具契约](../../design-docs/tools.md)。保持单次单语义跳，不改 Agent Loop，不将定时任务伪装成聊天 |
| 持久化 | `data/intelligence.db` 保存新模块数据，沿用现有 data 卷。现有用户、会话、设置继续使用原存储。驱动为 Node 内置 `node:sqlite`，需 Node ≥ 22.13（生产镜像 `node:22-slim` 满足）；Node 22 会输出一条 ExperimentalWarning，Node 20 下模块自动降级为不可用、聊天不受影响 |
| 前端 | 在 `web/src/workspace/` 组织导航，`web/src/intelligence/` 放页面、组件及数据模型。复用 [V2 工作台](../research-workbench-v2.md) 和账号请求封装 |
| 配置 | `config.json` 增加可选 `intelligence` 节并同步示例（示例与代码默认值由 core 用例锁定逐键一致）。总开关 `enabled`、间接提醒 `indirect_enabled` 缺省均为 true；启动失败只降级本模块，原聊天入口始终保留。KG 地址与密钥沿用现有配置读取逻辑 |
| 权益 | 服务端统一读取关注数量、关联数、同步频率、间接提醒与摘要权限。共享抓取按所需最快频率合并，按用户权限和可见时间投递。深度调查沿用原额度，浏览、收藏、生成草稿不扣次 |
| 可信度 | 事实、关系、可能影响分别呈现。KU ID 可定位记录，来源缺失时明确显示。未检索到记录不能推断无风险，部分覆盖不能显示为完整同步 |
| 数据边界 | 先确认缓存、跨用户复用和展示范围。只在同一授权范围共享事件与关系，个人关注、已读、收藏和研究内容按账号隔离。未确认可共享的数据留在隔离测试环境 |

## 实现现状（2026-12-25）

Phase 0～4 已实现并通过确定性测试与浏览器目检，Phase 5 完成回归清单、单机验收、线上复核修复与验证报告，负载、试用与开放决策保持待测。逐项结论见 [validation-report.md](./validation-report.md)；线上 KG 的实测结论、限制与交给下游的参数见 [kg-capability.md](./kg-capability.md)。各阶段的完成项、未完成项与交接记录写在对应阶段文件末尾。

| 层 | 位置 | 说明 |
|---|---|---|
| 服务端 | `src/intelligence/`（`kg/`、`db/`、`services/`、`jobs/`、`handler.ts`、`index.ts`、`config.ts`） | 账号路由 `requireUser` 之后接入，路径相对 `/api/account`：`intelligence/status`、`entities/search`、`entities/:id[/status\|events\|relations\|sync]`、`watchlist[/:id]`、`feed[/unread-count\|/read-all\|/:id\|/:id/evidence\|/:id/read\|/:id/save]`、`saved`；会话改名 `PATCH sessions/:id` |
| 存储 | `src/intelligence/db/` | SQLite，迁移版本 6（v4 为 `events` 增加来源文档、原文句、时间精度与置信度列；v5 为 `events` 增加 `sort_at`、为 `watchlists` 增加 `baseline_ms` 并回填，情报流与公司档案按事件时间倒序，未读基线按毫秒比较；v6 为 `watchlists` 增加 `display_name`，保存关注时搜索命中的名称） |
| 前端 | `web/src/workspace/`、`web/src/intelligence/` | 路由 `/app`（情报）、`/app/watchlist`、`/app/saved`、`/app/settings`、`/app/company/:id`、`/app/intelligence/:id`、`/app/research[/:id]`（调查，UserApp 常驻隐藏，切页不打断运行中的探索）；根路由按入口 `lazy()`，情报六页在外壳内按路由 `lazy()`，聊天区首次进入调查才挂载（v3.0.1） |
| 引导 | `web/src/components/OnboardingPage.tsx`、`UserGate.tsx` | 模块可用时引导首步为"关注第一家公司" |
| 脚本 | `scripts/intelligence/validate-kg.ts`、`build-review-sheet.ts`、`score-review.ts` | 线上 KG 只读验证（报告写入 `docs/intelligence/kg-validation-data.json`）、人工核验样本生成与评分（样本在 `review/`） |
| 测试 | `tests/unit/intelligence-core.test.ts`、`intelligence-sync.test.ts`、`intelligence-indirect.test.ts`、`intelligence-web.test.ts` | 已接入根 `test:unit`，不联网 |
| 文档 | 本目录 | 各阶段文件末尾的交接记录写明完成项、未完成项与已知限制；[validation-report.md](./validation-report.md) 汇总逐项结论 |

关键行为：

- 深入调查只预填草稿，不自动发送、不扣次数；当前会话为空时复用该会话（改标题、换草稿），避免连续点击堆出空会话。
- 情报流按 `sync.feed_event_types` 过滤，行情、板块、宏观、会议类不进入情报流，公司档案仍显示全部缓存事件。
- 情报流按事件合并：同一事件（上游 `cluster_id` 相同，没有聚类时 KU 相同）在当前用户关注范围内的记录合成一张卡片，关注公司并列显示，其余记录折叠为"同一事件另有 N 条记录"可展开；读过一张即整组已读，收藏不联动。「全部已读」一次处理关注范围内的全部未读，含尚未加载的分页。
- 来源缺链接时，证据页与草稿明确写"无原文链接"，并给出来源名、上游文档 ID 与原文句；天级精度的事件只显示日期并标注是否为推断。
- 调度对账每 10 分钟一次，只为至少有一个未禁用关注者的公司排队任务；只剩禁用账号关注的公司取消待执行任务。进程被强杀后，遗留任务在租约到期的下一个 tick 被新进程接手，重跑不重复入库。
- 「立即同步」把排在以后的例行任务提前到现在并立即领取，对账与失败退避不会被提前。直接任务执行中或已到期待领取时 `sync_status.syncing=true`，关注页与档案页显示"同步中"、禁用按钮并以 5 秒轮询跟进到完成，进行中的提示随之清除。
- 关注公司显示用户搜索命中的名称：搜索词与档案名或某个别名完全一致（忽略大小写与空白）时记为显示名，档案名不足 10 字且已包含它时保留档案名，超过 40 字的别名不采用，其余一律沿用档案名。关注列表、档案页、情报卡片、关联依据、证据页、设置页与调查草稿统一使用显示名，档案页在名称下方标注档案名；迁移前已关注的条目与从档案页直接关注的条目显示档案名。
- 档案页的关联分两组：已核验的关系用箭头表示方向；未核验的关系只说明与本公司出现在同一事件，不给方向（方向本就由实体 ID 顺序决定），并注明不用于间接提醒。"数据范围"里的限制徽标不再与状态句重复。

## 验证记录（2026-12-25，本机 Node 24.15.0）

| 项目 | 结果 |
|---|---|
| `npm run typecheck` | 通过 |
| `npm test` | 全部通过（沙箱外执行）。情报四套件 25 + 27 + 14 + 16 项（core / sync / indirect / web），web-route-split 6 项，deploy-script 13 项；`deploy-script` 在沙箱内因 Git bash 的 msys 崩溃无法运行 |
| `npm run build` | 通过。v3.0.0 主包 573.80 kB、gzip 165.77 kB（Vite 提示超过 500 kB）；v3.0.1 按路由拆分后主包 205.96 kB、gzip 64.62 kB，最大分块 MessageBubble 163.33 kB，其余 2～47 kB |
| 按路由拆分（v3.0.1） | 落地页首屏约 215 kB（index + Landing），案例区再加载约 172 kB，调查工作台只在打开时加载；`/app` 首屏约 254 kB，空闲后预取其余情报页与聊天区；`/app/research` 直开与分享页约 420 kB；`/admin` 只带后台与聊天区。浏览器复检（1280px 与 390px）：落地页、登录、情报六页、公司档案草稿、证据、收藏、设置、回放会话、工作台、后台、分享页均正常，控制台无报错；服务端 `/assets/*` 缺失 404、真实分块 200、`/app` 与 `/s/abc` 回退 200。未测：离线实机、Safari 的 `requestIdleCallback` 回退、CDN 边缘缓存 |
| 进程强杀恢复 | 独立实例同步中途强杀，重启后租约到期的下一个 tick 重新领取并完成，15 条事件与 5 条情报与另一实例一致 |
| 关闭模块 | 健康检查、注册、会话、A2A 均 200；`/me` 返回 `intelligence_enabled=false`；情报接口 503；`/app` 回退为原聊天界面（账号、剩余次数、会话列表、输入框，无情报导航），`/onboarding` 首步为原"装到桌面"引导，1280px 目检布局正常 |
| 禁用账号 | 接口 401；对账后该公司待执行任务被清掉 |
| 浏览器 | 桌面与 390px 走通关注、情报流、公司档案、证据、收藏、设置、调查草稿。本轮复检（1280px 与 390px）：v5 迁移后的真实冒烟库、事件时间倒序、合并卡片展开与证据、详情页关联记录、全部已读与只看未读空态、关注页候选排序与拦截提示、"同步中"徽标到完成自动切回、关注公司显示名（真实 KG 搜"特斯拉"后关注：档案页头部、关注列表、情报卡片与关联依据均显示"特斯拉"，档案页标注档案名；从档案页直接关注宁德时代仍显示档案名）、档案页"数据范围"不再重复同一句限制、未核验关系单独分组且不显示方向；移动端详情页滚到底不再被操作栏遮挡 |
| 线上复核修复 | KG 多日区间召回下降、参与方 ID 错挂、单日瞬时失败三项问题已修；冻结样本 358 → 596 条、进情报流 245 → 374，20/20 家公司有事件。见 [validation-report.md](./validation-report.md) 第 2 节 |
| 迁移与真实同步 | v4 库（31 条事件）用新构建启动后 `user_version=5`，`sort_at` 全部回填、0 条解析失败；「立即同步」修复后真实 KG 12 秒完成 `partial → ready`，`limits=[]`，新事件进入情报流且此前已读保持；v5 库（6 关注 / 12 情报 / 35 事件）用新构建启动后 `user_version=6`、`display_name` 列已加、数据保留，重开幂等。真实 KG 上特斯拉首次同步按天窗口用完 40 次预算后为 `partial`（50 条事件，覆盖到 12-09），退避 5 分钟后由调度器自动补查到 `ready`（74 条事件，覆盖到 12-24），期间档案页显示"部分覆盖"与补查说明 |
| 接口冒烟 | 注册 → 关注 → 同步 → 情报流 → 证据 → 已读 → 收藏 → 公司档案 → 第二账号隔离 → 取消再关注，在新构建上全部符合预期：未登录 401、跨账号证据 404、注册 201、其余 200，无服务端错误日志 |
| 容器演练 | 官方 `node:22-slim`（22.24.0）加当前构建产物与冒烟库副本，按生产 compose 同样的只读 rootfs、uid 1000、`--cap-drop ALL`、`--security-opt no-new-privileges:true`、内存 / CPU / PID 限制启动：情报模块启动、健康检查 200、未登录 401、登录后关注列表 / 情报流 / 未读数正常，「立即同步」在容器内对真实 KG 完成并写入卷内数据库，重启后 20 秒恢复健康且数据保留。不是 CI 产出的镜像层，未经过 Caddy 与 `edge-net`，详见 [validation-report.md](./validation-report.md) 第 7 节 |
| 管理后台与分享页回归 | 模块关闭的独立实例（冒烟库副本，1280px）：`/admin` 令牌门禁放行后加载会话列表；用户管理（注册设置、邀请码、用户列表）、设置（LLM 与 KG 配置读取正常，密钥字段掩码）、分享面板（为已有会话创建分享链接）均正常；访客页 `/s/<token>` 正常渲染（空会话显示空态与输入框），不存在的令牌显示"链接已失效 / 链接无效或已禁用"。未覆盖重置密码、禁用账号、归档、删除链接等写操作 |
| 前端 lint | `npm run lint`（`web/`）56 项存量：17 `set-state-in-effect`、24 `no-unused-vars`、12 `exhaustive-deps`、2 `react-refresh`、1 `no-useless-assignment`；无 `rules-of-hooks` 违规，本轮未处理 |
| CI（PR #44，Node 22） | `35ca1cc`：CI（typecheck、单元测试、OCI 镜像构建、Trivy 扫描）与 plugin-verify 均通过。`57b463b` 与 `be8b6fe`：CI 通过；两次提交不涉及插件路径，plugin-verify 未触发。`55bf14d`、`780acfe`（纯文档）与 `ce650dd`（含 `d2b2f09` 的示例配置修复与版本号 3.0.0）：CI 与 plugin-verify 均通过 |

未验证：Node 20 降级、CI 镜像整体启动（发版后在服务器确认日志出现"情报模块已启动"）、容器负载与 P95、预算模拟、人工标注、试用指标、断线状态。逐项见 [validation-report.md](./validation-report.md)。

## 发版

版本号已在 PR #44 改为 3.0.0（`ce650dd`），合并后在 main 上打 `v3.0.0`，流程与以往一致，见[部署指南](../deploy.md)。现有 `config.json` 没有 `intelligence` 节时使用代码默认值，模块默认开启；开关是全局的，没有账号白名单，发版后对所有账号生效。需要先控制范围时，发版前在 `config.json` 设 `intelligence.enabled=false`，试用范围确定后再打开并重启容器（打开后所有账号可见）。

v3.0.1 是路由拆分补丁：PR 合并后在 main 打 `v3.0.1`，流程相同。拆分范围、体积与复检记录见 [validation-report.md](./validation-report.md) 第 2、7 节。

## 每阶段如何交接

1. 开发前确认工作区归属，从同步后的 main 建专用分支。按仓库规则通过 PR 集成，不在 main 开发。
2. 实施者先读本页、对应阶段和上阶段交接。每阶段都记录验证基线、完成项、失败样例、降级范围及后续依赖。
3. 新确定性测试接入 [根测试脚本](../../package.json) 的 `test:unit`，运行 `npm run typecheck`、`npm test`。涉及 Web 或打包时运行 `npm run build`，实际查看桌面和 390px 移动端。线上 KG 实测与默认测试分开。
4. 未验证的指标保留为待测。若后续确需修改 Agent 核心行为，在同一 PR 更新对应设计文档及对齐 SHA。各阶段的 T01～T18 用例汇总在 [验收清单](./phase-5-validation.md)。

## 阅读示例

假设用户只关注 A，KU-1 明确记录 B 向 A 供货，KU-2 记录 B 受到监管处罚。先展示 KU-2 的事件，再解释 KU-1 支持的关系，注明尚无证据表明 A 已受影响。如果 KU-1 仅记录双方同场参会，不生成供应链提醒。
