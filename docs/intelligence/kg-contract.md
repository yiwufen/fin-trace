# News → FinTrace 契约漂移检查

News 的 [KG 契约](https://github.com/yiwufen/news/blob/master/contracts/v1/kg-contract.json) 与 [Sync OpenAPI](https://github.com/yiwufen/news/blob/master/contracts/v1/sync-openapi.json) 是真源。[来源锁](../../contracts/kg-contract.source.json) 固定两份文件的路径、版本、完整 Git SHA 和原始 SHA256。

| News 来源 | KG | Sync OpenAPI |
|---|---|---|
| [News #36 合并提交](https://github.com/yiwufen/news/commit/4bc6178a9a7bb346536e195d5cb72fc1b214de42) | 1.3.0，与 [FinTrace 消费镜像](../../contracts/kg-contract.json) 字节一致 | 1.3.0 |
| [News #38 合并提交](https://github.com/yiwufen/news/commit/3b28727be13d37376beb5de4a8395aa70ae0901f) | 1.4.0，[已审核的 marketdata 子树](../../tests/fixtures/kg-contract/marketdata-1.4.0.json) | 1.3.0，与 #36 字节一致 |

FinTrace 的行情消费边界是 A/H 股。#38 新增美股和 ETF 的市场、证券标识、资产类型、币种、单位及历史行情约定。批准范围仅覆盖 KG 1.3.0 → 1.4.0 与这份 `/marketdata` 的确切语义。根对象字段、子树内容或数组顺序出现额外变化时，检查会报告相应路径并要求处理。

## 运行检查

使用 Node 22。在 FinTrace 根目录运行 `npm run test:unit`，离线检查镜像摘要、审核样本及漂移分类。普通 PR CI 已执行该命令。

[News contract drift](../../.github/workflows/contract-drift.yml) 每天 UTC 04:23 运行，契约相关 PR 也会触发，可在 Actions 手动运行。本地使用同一检查入口：

```bash
npm run check:kg-contract
```

检查先解析 News `master` 的完整提交 SHA。读取候选与来源锁中的不可变提交，独立校验两个锁定快照的原始字节及版本，再比较两个契约。对照 OpenAPI 直接取自 News。CI 使用公开只读 HTTPS 请求，限制超时和响应体大小，瞬时请求错误最多重试一次。日志列出各文件版本、SHA256、提交及 JSON Pointer。对象键顺序和格式化不影响语义结果，数组顺序参与比较。

联合工作区可使用已取得的真实 Git 对象离线比对：

```bash
npm run check:kg-contract -- --news-checkout ../news 3b28727be13d37376beb5de4a8395aa70ae0901f
```

| 结果 | 退出码 | 处理 |
|---|---:|---|
| `EXACT` | 0 | KG 和 Sync OpenAPI 的语义与消费基线一致 |
| `COMPATIBLE_UNCONSUMED` | 0 | 仅出现 #38 已审核的增量 |
| `BREAKING` | 1 | 检查已消费字段、枚举、限值、端点、游标或错误载荷。由上下游协调修复或迁移 |
| `REVIEW_REQUIRED` | 2 | 核对未知新增、闭集扩展、版本、限值、审核子树变化或 Sync OpenAPI 漂移 |
| `INVALID` | 3 | 核对锁定摘要、版本、来源字段和 JSON 文档 |
| `UNAVAILABLE` | 4 | 排查缺文件、网络或缺失的 Git 对象，并重跑 |

News 涉及契约的 PR 合并后，由维护者或 Dot 事件监控通知 FinTrace 并触发只读核验，每日任务也会复查。评审时核对候选提交、两份 canonical JSON、差异路径和现有消费范围。若需更新消费镜像或审核范围，使用 FinTrace 专用 PR，并运行不可变来源校验和本地双仓验证。检查不会提升版本、创建工单或合并 PR。

## 本地双仓验证

在干净且 HEAD 与预期完整 SHA 相符的 News checkout 中准备锁定的 Python 开发环境。FinTrace 根目录运行：

```bash
npm run test:kg-provider -- ../news 3b28727be13d37376beb5de4a8395aa70ae0901f
```

默认使用 News checkout 的 `.venv/bin/python`。验证旧提交时，可以在独立的临时 checkout 上运行，并用 `NEWS_PYTHON` 指向一套已验证兼容的本地虚拟环境。

FinTrace 的 `IntelligenceSyncClient.getEntityEvents()` 通过标准输入输出把请求交给 News 现有的 `_build_mounted_app` 和 `httpx.ASGITransport`。夹具使用临时合成 SQLite 和假图连接。首请求用 `limit=2`，用返回的 `next_cursor` 读完第二页，再用终页 `sync_cursor` 请求增量，确认返回空页并保留游标。额外用非法游标验证 `400 INVALID_CURSOR`。响应先按原始载荷断言，避免客户端默认值掩盖字段缺失。附加 `--omit-sync-cursor`、`--bad-sync-cursor` 或 `--stale-sync-cursor` 可分别验证终页游标缺失、非法或指向旧记录时命令失败。该验证只运行本地 provider 和 consumer，生产服务的状态另行验证。
