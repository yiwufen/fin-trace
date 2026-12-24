# Phase 1 · 实体、存储与关注

[总览](./README.md) · 上一阶段 [图谱验证](./phase-0-kg-validation.md) · 下一阶段 [事件同步](./phase-2-event-sync.md)

**目标**　用户能识别并关注正确的公司，重启后仍能看到自己的关注列表。多人关注同一家公司时，公共实体只建一份，个人设置彼此独立。

**输入**　Phase 0 的实体匹配规则、脱敏候选载荷及可用目录。未确认线上识别能力时使用核验过的本地目录或测试数据。

## 实施顺序

- [ ] 在 `src/intelligence/db/` 验证 SQLite 驱动，覆盖 [package.json](../../package.json) 声明的 Node 20.19+、CI 的 Node 22 和 [生产镜像](../../Dockerfile) 的 Node 22 slim。验证生产依赖安装、非 root 用户、只读根文件系统、data 卷写入、重启读回和迁移失败恢复。
- [ ] 实现 `database.ts`、`migrations.ts`、`repositories.ts`。数据库位于 `data/intelligence.db`，启用外键，迁移按版本执行，写入使用短事务。测试使用独立临时库。新模块启动失败时保留原聊天服务并显示模块不可用。
- [ ] 在 `kg/gateway.ts` 封装图谱调用，在 `kg/entity-resolver.ts` 实现实体识别。先查本地名称和别名，未命中时按配置发起受限 lookup。输入防抖，避免每个按键都调用 KG。
- [ ] 在 `services/watchlist.ts` 实现增删查改、额度检查与初始化任务登记。写关注和登记任务同一事务完成，Phase 2 接管任务执行。缓存档案可直接使用。
- [ ] 在 [账号处理器](../../src/account-handler.ts) 的 `requireUser` 之后接入 `intelligence/handler.ts`。前端扩展 [账号请求封装](../../web/src/api.ts)，提供基础搜索和关注管理界面。

## 数据契约

以下为逻辑字段，会话和用户继续使用原存储。迁移按阶段增加表，避免提前锁定尚未实测的图谱字段。

| 表 | 字段和约束 |
|---|---|
| `entities` | 本地稳定 `id` 为主键。保存可选 `kg_entity_id`、`canonical_name`、`entity_type`、`resolution_status`、创建及更新时间。经核验的 KG ID 非空时唯一 |
| `entity_aliases` | `entity_id, alias, normalized_alias`。同一实体的标准化别名去重，允许不同实体共用简称 |
| `watchlists` | `user_id, entity_id, created_at, baseline_at, settings`。唯一键为用户和实体。基线由 Phase 2 确认。用户 ID 引用现有账号，服务层核对账号有效性 |
| `sync_jobs` | `id, entity_id, type, status, attempts, run_after, lease_until, last_error`。同一实体、任务类型只允许一个待执行或运行中的任务 |

实体识别状态为 `verified`、`ambiguous`、`unresolved`。用户从有明确身份的候选中选择，核验后才允许订阅。KG 以名称查询时再次核对返回参与方。名称相似、同名、相同别名都不足以合并两个实体。

## API 与交互

下表路径均相对 `/api/account`。只接收实体 ID 和允许修改的偏好，服务端决定账号及权益。建议试用初值为每人 10 家，配置可调。

| 方法与路径 | 行为 |
|---|---|
| `GET /entities/search?q=...` | 返回候选 ID、名称、类型、别名、可关注状态。无结果、暂不可用和同名候选分别处理 |
| `GET /entities/:id` | 返回有权查看的公司基础档案。事件、关系由后续阶段补齐 |
| `GET /entities/:id/status` | 返回初始化状态、最近成功时间和覆盖限制，未完成时不伪造更新时间 |
| `GET /watchlist` | 返回当前用户关注的公司、个人设置和剩余名额 |
| `POST /watchlist` | 请求体 `{ "entity_id": "..." }`。首次创建返回 201，重复返回已有结果且不占新名额。并发时在事务内复核上限 |
| `PATCH /watchlist/:entityId` | 更新允许的提醒偏好，校验字段和权益 |
| `DELETE /watchlist/:entityId` | 幂等取消。保留其他用户的关注和共享档案。无人需要时停止后续调度 |

## 验收与交接

- [ ] T01、T02、T15。并发重复关注只产生一行和一个初始化任务。两个用户共享实体，无法读取或修改对方偏好。
- [ ] 验证同名候选、缺少 KG ID、已达上限、重复取消、禁用账号、空库初始化、已有库升级、重启恢复和开关关闭。
- [ ] 老账号、原有会话、分享入口和管理后台保持可用。提交驱动兼容性记录和迁移回退方式。

**交接记录（待填）**　驱动与实测环境 / 迁移版本 / 关注接口和样例 / 待执行任务示例 / 尚不支持的公司。
