# 线上 KG 能力实测（Phase 0 结论）

> 实测日期 2026-12-24 · 端点 `https://kg.yiyiyiwufeng.cn/mcp`（streamable-http）· 窗口 2026-11-24 至 2026-12-24 · `top_k=100`  
> 复核命令 `npx tsx scripts/intelligence/validate-kg.ts --url https://kg.yiyiyiwufeng.cn/mcp --days 30`，原始脱敏数据见 [kg-validation-data.json](./kg-validation-data.json)。本文只记录这次样本的观察，不代表全市场覆盖。

本页回答 Phase 0 的放行问题：哪些公司能识别、时间线能否解析、KU 能否重复定位、关系方向能否自动判定、来源与授权到什么程度。结论直接决定 [Phase 2](./phase-2-event-sync.md) 的窗口与类型过滤，以及 [Phase 4](./phase-4-indirect.md) 是否开放自动关系。

## 1. 样本与总体结果

| 项目 | 实测 |
|---|---|
| 公司名称 | 20 家：宁德时代、比亚迪、特斯拉、英伟达、台积电、华为、中芯国际、贵州茅台、京东、阿里巴巴、腾讯、美的集团、立讯精密、京东方、隆基绿能、阳光电源、汇川技术、三花智控、工业富联、海康威视 |
| `lookup` | 20/20 成功。单次 1.7s～18.5s，中位 2.5s，P90 14.3s（含首次建连） |
| `timeline` | 20/20 成功，0 家为空。单次 0.7s～8.1s，中位 1.7s |
| 返回量 | 合计 425 条 KU，单家 2～61 条；无截断信号（`truncated=0`） |
| 实体对 `trace` | 6 对全部成功（宁德时代↔特斯拉、宁德时代↔台积电、比亚迪↔英伟达、立讯精密↔苹果、工业富联↔英伟达、三花智控↔特斯拉），每对 5～18 条 |

**判定**　身份稳定、时间线可解析、KU 可重复定位，满足 Phase 0 对"直接情报"的放行条件。关系方向与来源链接不满足自动化条件，见第 4、5 节。

## 2. 公司识别

- `lookup` 以名称返回 `entities[]`，每条含 `entity_id`、`canonical_name`、`entity_type`、`aliases[]`。20 家全部拿到带 ID 的档案。
- 同名关联实体很多：搜"宁德时代"返回 11 个档案（销售子公司、绿色能源、厦门瑞庭、香港中央结算、企查查、黄世霖、平陆运河等）；英伟达 10 个、特斯拉 9 个。**精确同名只有 1 个**，其余是子公司、股东、人物或概念板块。
- 少数公司档案少（台积电、腾讯、阳光电源、汇川技术、工业富联各 1～2 个），但 `timeline` 仍按名称返回事件，说明时间线接口按名称聚合、不依赖选定档案 ID。
- 别名可用于本地匹配：如"惠州润开新能源有限公司"带别名"惠州润开"，"厦门瑞庭投资有限公司"带"瑞庭投资""瑞庭"。

**采用的规则**　[entity-resolver.ts](../../src/intelligence/kg/entity-resolver.ts) 先查本地名称与别名，精确同名排首位；只有精确同名候选 ≥2 才标记歧义并要求用户选择；名称相似、子公司、股东一律不合并。线上实测"宁德时代"精确匹配唯一，无误报歧义。

## 3. 事件字段覆盖

| 字段 | 覆盖 | 说明 |
|---|---|---|
| `ku_id` | 425/425 | `ku_` + 16 位十六进制，可作为幂等键 |
| `time.event_time` | 425/425 | ISO 8601，均为 `T00:00:00Z`；`time_grain` 绝大多数为 `day`（样本 91%），少量 `month`/`year` |
| `time.event_time_resolution` | 425/425 | 样本中 `contextual` 43 / `explicit` 16：**约七成事件时间由上游按上下文推断** |
| `published_at` | 425/425 | 发布时刻精确到分钟，可用于排序与展示 |
| `source.source_name` | 425/425 | 全部为"东方财富快讯" |
| `source.doc_id` | 425/425 | `em_` 前缀的上游文档 ID，可写进证据页供人工核对 |
| `source.url` | **0/425** | 没有任何原文链接 |
| `evidence[].text` | 425/425 | 至少一句原文，可直接作为"原文依据"展示 |
| `entities[].entity_id` | 全部参与方有 ID | 参与方含公司、人物、概念板块、产业链板块 |
| `entities[].role` | 133/425 条 KU（31%）至少一个参与方带角色 | 角色为自由文本，见第 4 节 |
| `cluster_id`、`confidence` | 425/425 | 置信度样本均为 0.8 |

**判定**　KU、时间、来源名、文档 ID、原文句可支撑"证据可追溯"；原文链接缺失，证据页必须明确写"只能核对图谱记录"，不能写成"已核对原文"。时间精度为天且多为推断，界面只显示日期并标注"上游按上下文推断"。

## 4. 事件类型与关系角色

事件类型分布（425 条）：

| 类型 | 条数 | 类型 | 条数 | 类型 | 条数 |
|---|---|---|---|---|---|
| product_launch | 63 | shareholding_change | 25 | political_statement | 6 |
| sector_performance | 62 | stock_price_change | 14 | rating_change | 5 |
| business_strategy | 50 | industry_analysis | 14 | regulatory_action | 5 |
| strategic_cooperation | 36 | financial_performance | 14 | sanction | 5 |
| disclosure | 35 | meeting | 12 | market_analysis | 3 |
| investment | 27 | restructuring | 12 | legal_proceeding | 2 |
| non_financial | 10 | trade_data | 8 | 其余（price_change、company_establishment、dividend、diplomatic_event、executive_change、economic_data、ipo） | 各 1～2 |
| policy_announcement | 7 | | | | |

- 行情与板块类（sector_performance、stock_price_change、market_analysis、industry_analysis、price_change）合计约 95 条，会议会见 12 条，非金融 10 条。这类事件对公司治理与经营没有直接含义，**已通过 `sync.feed_event_types` 排除在情报流之外**（公司档案仍缓存全部事件）。
- 宁德时代 30 天 15 条事件过滤后剩 5 条进入情报流，其中含 ETF 持仓、董事长出席等弱信号。类型过滤是粗粒度的，后续应结合参与方角色再收紧。

参与方角色是自由文本，425 条 KU 中共 187 种写法。有业务含义的如"联合中标方""电芯供应商""标配供应商""上市主体""注资方""子公司"；大量是"概念板块""产业链板块""苏州市委书记""升至第 7"等不可用作关系的描述。6 对实体 `trace` 中 5 对带角色，但同一对里只有少数 KU 的角色能说明方向。

**判定**　方向可判定的关系类型有限：注资方→被注资方、母公司→子公司、收购方→被收购方、签约双方（对称）。[relation.ts](../../src/intelligence/services/relation.ts) 只对这些角色生成 `explicit` 关系，转让方/受让方、同场参会、共同出现不推方向。按本次样本推断，**自动生成的已核验关系会很少**，间接提醒默认开启但预期命中低；若要提升，需要上游把角色收敛为受控词表。

## 5. 来源、授权与数据边界

- 唯一来源为"东方财富快讯"，只有文档 ID 和原文句，没有 URL。展示层写"来源：东方财富快讯 · 无原文链接"，调查草稿附文档 ID。
- 本次未取得上游对缓存、跨用户复用与展示范围的书面许可。当前实现把事件与关系缓存于本地 `intelligence.db`，按关注关系向已登录用户投递，不做公开分发。开放给更大范围前需确认许可。
- 数据库中 `first_seen_at` 为本系统首次观测时间，与事件时间分开保存；补查发现的旧记录不写成"今天发生"。

## 6. 成本与时延

- `lookup` 长尾明显：P90 14.3s，最大 18.5s。搜索超时从 8s 调到 20s（`search.kg_timeout_ms`），结果缓存 5 分钟；超过 20s 仍可能超时并提示"稍后重试"。
- `timeline` 稳定在 10s 内；`request_timeout_ms=25000`、`max_calls_per_job=16`、`budget_per_hour=120` 是基于此的初值，未做压力测试。
- 单次 `timeline` 最多见到 61 条，远低于 `top_k=100`，本次没有触发拆窗。热门公司或更长窗口仍可能触顶，拆窗逻辑按 Phase 2 实现但未被线上数据触发过。

## 7. 环境说明

- 本机 `config.json` 指向内网临时域名（nip.io），TLS 握手失败；验证脚本用 `--url` 覆盖为 `https://kg.yiyiyiwufeng.cn/mcp`，密钥沿用运行配置。生产环境应使用哪个域名需运维确认。
- 实测脚本只读，不写回任何配置；输出报告不含密钥。

## 8. 交给下游的结论

| 下游 | 采用 |
|---|---|
| Phase 1 实体识别 | 精确同名优先、歧义仅看精确同名数、本地已有可订阅实体时不访问 KG |
| Phase 2 同步 | 首次回查 30 天、例行回看 3 天、每周补查 14 天、`top_k=100`、超时 25s；情报流默认只放行 21 个事件类型（见 `config.ts`） |
| Phase 3 展示 | 显示日期不显示时刻、标注推断时间、来源名 + 文档 ID + 原文句、明确"无原文链接" |
| Phase 4 关系 | 仅角色明确的关系类型生成 `explicit`；自动扩展保持开启但预期量少，需在试用中统计命中 |
| Phase 5 验收 | 把"关系命中率""间接提醒有用率"列为待测指标，不用本次样本外推 |

## 待验证

- 原文链接是否会由上游补充；补充后证据页与草稿需同步接入。
- 热门公司更长窗口的截断行为与拆窗成本。
- 多参与方 KU 中角色受控词表的覆盖率；若上游收敛，重新评估自动关系。
- 数据缓存与展示范围的授权。
