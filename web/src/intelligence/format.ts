// 展示用格式化与标签 — 不生成任何后端未提供的事实
import type {
  DismissReason, EntityCandidate, EvidenceResponse, EventRecord, FeedCoverage, FeedItem, FeedTopic,
  FeedbackLabel, FeedbackPublicState, ImpactStatus, IntelligenceKind, RelationCategory, RelationRecord, RelationVerification, SignalLevel, SyncStatus, SyncStatusKind,
} from "./types";

export type Tone = "green" | "blue" | "gray" | "amber" | "red" | "violet";

const TONE_CLASSES: Record<Tone, string> = {
  green: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  blue: "bg-blue-50 text-blue-700 ring-blue-200",
  gray: "bg-gray-100 text-gray-600 ring-gray-200",
  amber: "bg-amber-50 text-amber-700 ring-amber-200",
  red: "bg-red-50 text-red-700 ring-red-200",
  violet: "bg-violet-50 text-violet-700 ring-violet-200",
};

export function badgeClass(tone: Tone): string {
  return `inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium ring-1 ring-inset whitespace-nowrap ${TONE_CLASSES[tone]}`;
}

// ─── 时间 ───

export function formatRelative(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === "") return "时间未知";
  const time = typeof value === "number" ? value : new Date(value).getTime();
  if (!Number.isFinite(time)) return "时间未知";
  const diff = Date.now() - time;
  if (diff < 0) return formatDateTime(time);
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return formatDateTime(time);
}

export function formatDateTime(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === "") return "—";
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatDate(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === "") return "—";
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// ─── 同步状态 ───

export interface StatusPresentation {
  label: string;
  tone: Tone;
  hint: string;
}

export function syncStatusPresentation(status: SyncStatusKind | null | undefined): StatusPresentation {
  switch (status) {
    case "initializing":
      return { label: "建立档案中", tone: "blue", hint: "首次同步会回查近 30 天事件，通常几秒内完成" };
    case "ready":
      return { label: "已更新", tone: "green", hint: "" };
    case "empty":
      return { label: "暂无新记录", tone: "gray", hint: "当前查询范围内没有匹配事件，不代表没有风险" };
    case "partial":
      return { label: "部分覆盖", tone: "amber", hint: "部分记录可能未覆盖" };
    case "stale":
      return { label: "可能过期", tone: "amber", hint: "数据可能已过期" };
    case "failed":
      return { label: "更新失败", tone: "red", hint: "更新失败，展示的是上次成功的数据" };
    case "unsupported":
      return { label: "数据不足", tone: "gray", hint: "当前来源缺少可用于该公司的数据" };
    default:
      return { label: "尚未同步", tone: "gray", hint: "" };
  }
}

/** 徽标用：同步进行中时优先显示「同步中」（带预期时长），否则按 status */
export function syncBadgePresentation(status: SyncStatus | null | undefined): StatusPresentation {
  if (status?.syncing) {
    return { label: "同步中", tone: "blue", hint: "正在拉取最新事件，通常十几秒；首次建档需要几分钟" };
  }
  return syncStatusPresentation(status?.status);
}

/** 状态徽标之外的补充说明（上次成功时间、覆盖范围、错误信息）；标签由 Badge 呈现，这里不再重复。lastSuccess=false 用于页面已单独展示"最近成功"的场景 */
export function syncStatusLine(status: SyncStatus | null, options: { lastSuccess?: boolean } = {}): string {
  if (!status) return "";
  const parts: string[] = [];
  if (status.last_success_at && options.lastSuccess !== false) parts.push(`上次成功 ${formatRelative(status.last_success_at)}`);
  if (status.status === "partial" || status.status === "stale") {
    const range = coverageRange(status);
    if (range) parts.push(`范围 ${range}`);
  }
  if (status.message && (status.status === "failed" || status.status === "partial" || status.status === "stale")) {
    parts.push(status.message);
  }
  return parts.join(" · ");
}

/** 状态句里已经写明的限制不再作为徽标重复显示（如预算用完时 message 与 limits 是同一句） */
export function limitsWithoutStatusLine(status: SyncStatus | null, options: { lastSuccess?: boolean } = {}): string[] {
  const line = syncStatusLine(status, options);
  return (status?.limits ?? []).filter((limit) => !line.includes(limit));
}

export function coverageRange(status: SyncStatus | null): string {
  if (!status?.coverage_from || !status.coverage_to) return "";
  const from = status.coverage_from.slice(0, 10);
  const to = status.coverage_to.slice(0, 10);
  if (from === to) return from;
  return `${from} 至 ${to}`;
}

// ─── 情报标签 ───

export function kindPresentation(kind: IntelligenceKind): StatusPresentation {
  return kind === "direct"
    ? { label: "直接相关", tone: "blue", hint: "事件参与方包含你关注的公司" }
    : { label: "间接线索", tone: "violet", hint: "事件未提及你关注的公司，但沿已核验关系可能相关" };
}

export function signalLevelPresentation(level: SignalLevel | null | undefined): StatusPresentation {
  switch (level) {
    case "high":
      return { label: "重点异动", tone: "red", hint: "重大风险、资本或业绩变动" };
    case "low":
      return { label: "弱相关提及", tone: "gray", hint: "泛泛提及或低噪音动态，已自动降权" };
    default:
      return { label: "常规动态", tone: "blue", hint: "一般经营与合作动态" };
  }
}

export const FEED_TOPICS: readonly { value: FeedTopic; label: string }[] = [
  { value: "risk", label: "风险监管" },
  { value: "capital", label: "资本运作" },
  { value: "earnings", label: "业绩披露" },
  { value: "business", label: "商业合作" },
  { value: "personnel", label: "人事变动" },
];

export const DISMISS_REASONS: readonly { value: DismissReason; label: string }[] = [
  { value: "pan_mention", label: "泛泛提及" },
  { value: "not_interested", label: "不关注方向" },
  { value: "wrong_entity", label: "归属有误" },
];

export interface FeedFilterState {
  entityId: string | null;
  topic: FeedTopic | null;
  kind: "all" | IntelligenceKind;
  highOnly: boolean;
  hideLow: boolean;
  unreadOnly: boolean;
  q: string;
}

export const DEFAULT_FEED_FILTERS: FeedFilterState = {
  entityId: null,
  topic: null,
  kind: "all",
  highOnly: false,
  hideLow: true,
  unreadOnly: false,
  q: "",
};

const VALID_TOPICS = new Set<string>(FEED_TOPICS.map((t) => t.value));

export function parseFeedFilterParams(search: string | URLSearchParams): FeedFilterState {
  const params = typeof search === "string" ? new URLSearchParams(search) : search;
  const rawEntity = params.get("entity")?.trim() || null;
  const rawTopic = params.get("topic")?.trim() || "";
  const topic = VALID_TOPICS.has(rawTopic) ? (rawTopic as FeedTopic) : null;
  const rawKind = params.get("kind");
  const kind: "all" | IntelligenceKind = rawKind === "direct" || rawKind === "indirect" ? rawKind : "all";
  const highOnly = params.get("level") === "high";
  const hideLow = highOnly ? true : params.get("hide_low") !== "0";
  const unreadOnly = params.get("unread") === "1" || params.get("unread") === "true";
  const q = params.get("q") ?? "";
  return {
    entityId: rawEntity,
    topic,
    kind,
    highOnly,
    hideLow,
    unreadOnly,
    q,
  };
}

export function serializeFeedFilterParams(filters: FeedFilterState): string {
  const params = new URLSearchParams();
  if (filters.entityId) params.set("entity", filters.entityId);
  if (filters.topic) params.set("topic", filters.topic);
  if (filters.kind !== "all") params.set("kind", filters.kind);
  if (filters.highOnly) {
    params.set("level", "high");
  } else if (!filters.hideLow) {
    params.set("hide_low", "0");
  }
  if (filters.unreadOnly) params.set("unread", "1");
  const trimmedQ = filters.q.trim();
  if (trimmedQ) params.set("q", trimmedQ);
  return params.toString();
}

export function hasActiveFeedFilters(filters: FeedFilterState): boolean {
  return filters.entityId !== null
    || filters.topic !== null
    || filters.kind !== "all"
    || filters.highOnly
    || !filters.hideLow
    || filters.unreadOnly
    || filters.q.trim().length > 0;
}

export function impactPresentation(status: ImpactStatus): StatusPresentation {
  switch (status) {
    case "confirmed":
      return { label: "已确认影响", tone: "red", hint: "" };
    case "potential":
      return { label: "潜在影响", tone: "amber", hint: "尚未证实实际影响" };
    default:
      return { label: "影响待判断", tone: "gray", hint: "" };
  }
}

export function verificationPresentation(status: RelationVerification | string): StatusPresentation {
  switch (status) {
    case "explicit":
      return { label: "已核验", tone: "green", hint: "" };
    case "inferred":
      return { label: "推断", tone: "amber", hint: "" };
    case "expired":
      return { label: "已过期", tone: "gray", hint: "" };
    default:
      return { label: "未核验", tone: "gray", hint: "" };
  }
}

export function resolutionPresentation(status: string | null): StatusPresentation {
  switch (status) {
    case "verified":
      return { label: "身份已核验", tone: "green", hint: "" };
    case "ambiguous":
      return { label: "存在同名候选", tone: "amber", hint: "请确认具体主体后再关注" };
    default:
      return { label: "身份未确认", tone: "gray", hint: "暂不可关注" };
  }
}

export function entityTypeLabel(type: string | null): string {
  if (!type) return "公司";
  const known: Record<string, string> = {
    company: "公司", enterprise: "企业", organization: "机构", institution: "机构",
    person: "人物", fund: "基金", government: "政府机构", product: "产品", industry: "行业",
  };
  return known[type.toLowerCase()] ?? type;
}

// ─── 搜索候选排序：同名候选优先突出上市主体（仅用现有候选字段做启发式判断，不改后端契约）───

function normalizeEntityName(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

/** 候选与搜索词是否精确一致（档案名或任一别名，忽略大小写、全半角与空白） */
export function isExactEntityMatch(candidate: Pick<EntityCandidate, "name" | "aliases">, query: string): boolean {
  const key = normalizeEntityName(query);
  if (!key) return false;
  return normalizeEntityName(candidate.name) === key || candidate.aliases.some((alias) => normalizeEntityName(alias) === key);
}

/**
 * 从现有候选字段推断「上市主体」可能性：
 * 强信号 — 证券代码（如 601012.SH / 000725 / 00700.HK）、A/B 股简称（如 京东方A）、上游标注的上市公司类型；
 * 形态信号 — 短品牌名、股份有限公司更可能是发行主体；有限公司、分支机构、销售服务类子公司降权。
 */
export function listedEntityScore(candidate: Pick<EntityCandidate, "name" | "aliases" | "entity_type" | "kg_entity_id" | "resolution_status">): number {
  const type = (candidate.entity_type ?? "").trim().toLowerCase();
  // 人物、产品、行业、地点等非公司主体不参与上市主体优先
  if (type && /person|people|individual|product|industry|sector|concept|theme|event|location|place|policy|regulation/.test(type)) return 0;
  const name = candidate.name.trim();
  if (!name) return 0;
  const names = [name, ...candidate.aliases.map((alias) => alias.trim())].filter(Boolean);
  let score = 0;
  // 证券代码：带交易所后缀，或作为独立名称 / 别名出现的 6 位代码
  if (names.some((n) => /\b\d{6}\.(?:SH|SZ|BJ)\b/i.test(n) || /\b\d{5}\.HK\b/i.test(n) || /^\d{6}$/.test(n))) score += 6;
  // A/B 股简称（如 京东方A、万科A）或风险警示股（ST / *ST）
  if (/^\*?ST/i.test(name) || /[\u4e00-\u9fff][AB]$/.test(name)) score += 5;
  // 上游若直接在 entity_type 标注上市 / 公众公司，视为强信号
  if (/listed|public|上市公司/i.test(type)) score += 5;
  // 名称形态
  if (/股份有限公司/.test(name)) score += 2;
  else if (/有限责任公司|有限公司/.test(name)) score -= 2;
  if (/[（(][^）)]{1,12}[）)]/.test(name)) score -= 1;
  if (/分公司|子公司|销售|服务|贸易|供应链|实业|投资|管理|咨询|研究院|事务所/.test(name)) score -= 2;
  const hasCorporateSuffix = /公司|集团|银行|大学|学院|医院|协会|学会|基金会|中心|研究院|研究所|事务所|合作社|工作室|委员会|交易所|厂/.test(name);
  if (!hasCorporateSuffix) score += 3;
  // 身份已核验且带图谱 ID 的候选优先于未核验的
  if (candidate.resolution_status === "verified" && candidate.kg_entity_id) score += 1;
  return score;
}

export interface RankedCandidate {
  candidate: EntityCandidate;
  exactMatch: boolean;
  listedScore: number;
  /** 同名候选中得分最高且明显领先的可关注主体，界面展示「上市主体」标识 */
  listedHighlight: boolean;
}

const LISTED_HIGHLIGHT_MIN_SCORE = 4;

/**
 * 候选排序：可关注 → 精确匹配 → 上市主体可能性高 → 原顺序（稳定）；
 * 同名候选（精确命中同一搜索词，或档案名相同）≥2 时，仅给得分最高且严格领先的可关注候选打「上市主体」标。
 */
export function rankEntityCandidates(candidates: readonly EntityCandidate[], query: string): RankedCandidate[] {
  const rows = candidates.map((candidate, index) => ({
    candidate,
    index,
    exactMatch: isExactEntityMatch(candidate, query),
    listedScore: listedEntityScore(candidate),
  }));
  const ranked = [...rows].sort((a, b) =>
    Number(b.candidate.subscribable) - Number(a.candidate.subscribable)
    || Number(b.exactMatch) - Number(a.exactMatch)
    || b.listedScore - a.listedScore
    || a.index - b.index,
  );
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const keys = new Set<string>([`name:${normalizeEntityName(row.candidate.name)}`]);
    if (row.exactMatch) keys.add("exact-query");
    for (const key of keys) {
      const group = groups.get(key) ?? [];
      group.push(row);
      groups.set(key, group);
    }
  }
  const highlights = new Set<number>();
  for (const group of groups.values()) {
    if (new Set(group.map((row) => row.candidate.id)).size < 2) continue;
    const members = group.filter((row) => row.candidate.subscribable);
    if (members.length === 0) continue;
    const sorted = [...members].sort((a, b) => b.listedScore - a.listedScore || a.index - b.index);
    const best = sorted[0];
    const second = sorted[1];
    if (best.listedScore < LISTED_HIGHLIGHT_MIN_SCORE) continue;
    if (second && second.listedScore >= best.listedScore) continue;
    highlights.add(best.index);
  }
  return ranked.map((row) => ({
    candidate: row.candidate,
    exactMatch: row.exactMatch,
    listedScore: row.listedScore,
    listedHighlight: highlights.has(row.index),
  }));
}

// ─── Sync 主数据候选（#72）：保持上游顺序与已校验字段，不再做名称启发式排序 ───

/** 上游 match_reason 前六种为精确语义 */
const SYNC_EXACT_REASONS: ReadonlySet<string> = new Set([
  "secid_exact", "identifier_exact", "short_name_exact", "canonical_exact", "cross_lingual_exact", "alias_exact",
]);
/** 与服务端 validSecid 同一规则：沪深六位、港股五位 */
const VALID_SECID = /^(?:[01]\.\d{6}|116\.\d{5})$/;

/** 候选携带的 A/H 证券三元组是否自洽且通过校验（is_listed=true、secid = market.symbol） */
export function isListedSyncCandidate(
  candidate: Pick<EntityCandidate, "is_listed" | "secid" | "symbol" | "market">,
): boolean {
  if (candidate.is_listed !== true) return false;
  const { secid, symbol, market } = candidate;
  return typeof secid === "string" && VALID_SECID.test(secid)
    && typeof symbol === "string" && symbol.length > 0
    && typeof market === "number" && Number.isInteger(market)
    && secid === `${market}.${symbol}`;
}

/** 候选标题：Sync 候选优先上游短名（如"京东方A"），其次 display_name；旧 local / kg 候选沿用档案名 */
export function candidateTitle(candidate: Pick<EntityCandidate, "name" | "short_name" | "display_name">): string {
  const shortName = candidate.short_name?.trim();
  if (shortName) return shortName;
  const display = candidate.display_name?.trim();
  if (display) return display;
  return candidate.name;
}

/** 标题与档案名不同时的全称，供用户核对身份；相同时返回 null */
export function candidateFullName(candidate: Pick<EntityCandidate, "name" | "short_name" | "display_name">): string | null {
  return candidateTitle(candidate) === candidate.name ? null : candidate.name;
}

/** 已校验证券代码与上游 ticker（只作身份辨识），如"0.000725 · 000725"；三元组无效时返回 null */
export function candidateCodeLabel(
  candidate: Pick<EntityCandidate, "is_listed" | "secid" | "symbol" | "market">,
): string | null {
  if (!isListedSyncCandidate(candidate)) return null;
  return `${candidate.secid} · ${candidate.symbol}`;
}

/**
 * Sync 候选排序：保持上游相对顺序，可关注项优先于不可关注项；不再按名称启发式重排。
 * listedHighlight 仅依据 is_listed=true + 有效 A/H 三元组；is_listed=false 不显示"未上市"
 */
export function rankSyncCandidates(candidates: readonly EntityCandidate[]): RankedCandidate[] {
  const rows = candidates.map((candidate, index) => ({
    candidate,
    index,
    exactMatch: !!candidate.match_reason && SYNC_EXACT_REASONS.has(candidate.match_reason),
    listedScore: isListedSyncCandidate(candidate) ? LISTED_HIGHLIGHT_MIN_SCORE : 0,
  }));
  const ranked = [...rows].sort((a, b) =>
    Number(b.candidate.subscribable) - Number(a.candidate.subscribable) || a.index - b.index,
  );
  return ranked.map((row) => ({
    candidate: row.candidate,
    exactMatch: row.exactMatch,
    listedScore: row.listedScore,
    listedHighlight: isListedSyncCandidate(row.candidate) && row.candidate.subscribable,
  }));
}

const RELATION_LABELS: Record<string, string> = {
  supplier: "供应商", customer: "客户", supply: "供应", supplies: "供应",
  investment: "投资", invests_in: "投资", investor: "投资方", investee: "被投资方",
  competition: "竞争", competitor: "竞争", competes_with: "竞争",
  cooperation: "合作", partner: "合作", partnership: "合作", strategic_cooperation: "战略合作",
  parent: "控股", subsidiary: "隶属", subsidiary_of: "隶属", parent_of: "控股",
  holds_equity: "持股", shareholder: "股东", ownership: "持股",
  distributor: "分销", distribution: "分销", licensing: "授权", license: "授权",
  acquisition: "收购", acquires: "收购", acquired_by: "被收购",
};

const RELATION_CATEGORY_LABELS: Record<RelationCategory, string> = {
  OWNERSHIP: "股权",
  GOVERNANCE: "治理",
  COMMERCIAL: "商业",
  RISK: "风险",
};

const RELATION_CATEGORY_TONES: Record<RelationCategory, Tone> = {
  OWNERSHIP: "violet",
  GOVERNANCE: "amber",
  COMMERCIAL: "blue",
  RISK: "red",
};

export function relationCategoryLabel(category: RelationCategory | "LEGACY" | null | undefined): string {
  if (!category || category === "LEGACY") return "关联";
  return RELATION_CATEGORY_LABELS[category] ?? category;
}

export function relationCategoryTone(category: RelationCategory | "LEGACY" | null | undefined): Tone {
  if (!category || category === "LEGACY") return "blue";
  return RELATION_CATEGORY_TONES[category] ?? "blue";
}

export function relationTypeLabel(type: string): string {
  const trimmed = type.trim();
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const cat = trimmed.slice(0, colonIdx).toUpperCase() as RelationCategory;
    const sub = trimmed.slice(colonIdx + 1).trim();
    const catLabel = RELATION_CATEGORY_LABELS[cat];
    if (catLabel) {
      if (!sub || sub === "general") return catLabel;
      return `${catLabel}·${sub}`;
    }
  }
  const key = trimmed.toLowerCase().replace(/[\s-]+/g, "_");
  return RELATION_LABELS[key] ?? RELATION_LABELS[trimmed.toLowerCase()] ?? type;
}

export function relationDirectionLabel(relation: RelationRecord, entityId: string): string {
  if (relation.from_id === entityId) return `它是 ${relationTypeLabel(relation.type)}方`;
  return `对方是 ${relationTypeLabel(relation.type)}方`;
}

/** 事件时间：天级及更粗精度只显示日期，避免把 00:00Z 换算出的 08:00 当成精确时刻 */
export function eventTimeLabel(event: { event_time: string | null; time_grain?: string | null }): string {
  if (!event.event_time) return "缺失";
  if (event.event_time.length <= 10) return event.event_time;
  if (["day", "month", "year"].includes(event.time_grain ?? "")) return event.event_time.slice(0, 10);
  return formatDateTime(event.event_time);
}

/** 情报卡片时间：一周内显示相对时间；天级精度的事件超出一周只显示日期，不显示换算出的时刻 */
export function formatEventRelative(event: { event_time: string | null; time_grain?: string | null }, fallback: number): string {
  if (!event.event_time) return formatRelative(fallback);
  const time = new Date(event.event_time).getTime();
  const coarse = event.event_time.length <= 10 || ["day", "month", "year"].includes(event.time_grain ?? "");
  const diff = Date.now() - time;
  if (coarse && (!Number.isFinite(time) || diff < 0 || diff >= 7 * 86_400_000)) return eventTimeLabel(event);
  return formatRelative(event.event_time);
}

// ─── 事件类型（KG 32 类闭集的中文标签；未知值原样显示）───

const EVENT_TYPE_LABELS: Record<string, string> = {
  restructuring: "重组并购", ipo: "上市增发", shareholding_change: "股权变动", equity_pledge: "股权质押",
  dividend: "分红派息", company_establishment: "企业设立", investment: "投资融资",
  financial_performance: "经营业绩", product_launch: "产品发布", business_strategy: "经营战略", executive_change: "高管变动",
  debt_default: "债务违约", legal_proceeding: "法律诉讼", risk_warning: "风险警示",
  stock_price_change: "股价变动", price_change: "商品价格", sector_performance: "板块表现", market_analysis: "市场分析",
  industry_analysis: "行业分析", rating_change: "评级调整",
  regulatory_action: "监管措施", sanction: "制裁处罚", policy_announcement: "政策发布",
  economic_data: "经济数据", trade_data: "贸易数据",
  diplomatic_event: "外交事件", military_action: "军事行动", political_statement: "政治声明",
  strategic_cooperation: "战略合作", disclosure: "信息披露", meeting: "会议会见", non_financial: "非金融",
  unknown: "未分类",
};

export function eventTypeLabel(type: string | null | undefined): string {
  if (!type) return "未分类";
  return EVENT_TYPE_LABELS[type.trim().toLowerCase()] ?? type;
}

// ─── 调查草稿（T14：只预填，不自动发送）───

/** 去掉空白与句末标点后的比较用文本 */
function normText(s: string | null | undefined): string {
  return (s ?? "").replace(/\s+/g, "").replace(/[。．.!！?？;；,，、]+$/g, "");
}

/** 比较两段文本是否为同一内容（忽略空白与句末标点）；上游常把标题原样放进摘要字段 */
export function sameText(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normText(a);
  return na.length > 0 && na === normText(b);
}

/** 同步时没有独立标题，取摘要前 90 个字作标题；摘要更长时标题只是摘要的开头 */
export function titleIsSummaryPrefix(title: string | null | undefined, summary: string | null | undefined): boolean {
  const t = normText(title);
  const s = normText(summary);
  return t.length > 0 && s.length > t.length && s.startsWith(t);
}

/** 卡片、详情页与草稿里代表这条情报的文字：标题是被截断的摘要时用完整摘要，避免半句话与重复 */
export function feedHeadline(item: { title: string; summary: string }): string {
  return titleIsSummaryPrefix(item.title, item.summary) ? item.summary : item.title;
}

/** 关注列表、设置页与档案页的公司名：用户关注时搜索命中的名称优先，没有时用档案名 */
export function watchLabel(entry: { display_name?: string | null; canonical_name: string }): string {
  return entry.display_name?.trim() || entry.canonical_name;
}

/** 卡片与详情页"关注公司"一行：同一事件涉及多家关注公司时全部列出 */
export function feedCompaniesLabel(item: Pick<FeedItem, "target_entity_name" | "target_entity_names">): string {
  return (item.target_entity_names ?? [item.target_entity_name]).join("、");
}

/** 同一事件其余记录的折叠按钮文字；没有其余记录时返回空串 */
export function relatedSummary(item: Pick<FeedItem, "related">): string {
  const count = item.related?.length ?? 0;
  return count === 0 ? "" : `同一事件另有 ${count} 条记录`;
}

/** 情报首页顶部的覆盖说明：关注数、已更新数、建立档案中数量、最近更新时间 */
export function coverageLine(coverage: FeedCoverage): string {
  const parts = [`关注 ${coverage.watchlist_count} 家`, `已更新 ${coverage.ready_count} 家`];
  if (coverage.initializing_count > 0) parts.push(`${coverage.initializing_count} 家建立档案中`);
  parts.push(coverage.last_success_at ? `最近更新 ${formatRelative(coverage.last_success_at)}` : "尚未完成首次同步");
  return parts.join(" · ");
}

/** 参与方角色：上游七值闭集按中文标签显示；旧 unknown 哨兵（unknown/none/null/n/a/未标注/未知/空值）不向用户展示，其他实质角色原样显示 */
const ROLE_LABELS: Record<string, string> = {
  actor: "主体",
  target: "标的方",
  counterparty: "交易对手",
  regulator: "监管方",
  insider: "内部相关方",
  mentioned_only: "仅提及",
};

export function participantRoleLabel(role: string | null | undefined): string {
  const raw = (role ?? "").trim();
  if (!raw) return "";
  const key = raw.toLowerCase().replace(/[\s-]+/g, "_");
  if (ROLE_LABELS[key]) return ROLE_LABELS[key];
  if (/^(unknown|none|null|n\/a|未标注|未知)$/.test(key)) return "";
  return raw;
}

export function participantLabel(p: { mention: string; role?: string | null }): string {
  const role = participantRoleLabel(p.role);
  return role ? `${p.mention}（${role}）` : p.mention;
}

// ─── 原文链接：渲染端协议白名单（只放行 http / https 绝对地址） ───

/**
 * 只接受 http: / https: 绝对 URL（协议头忽略大小写）；拒绝 javascript: / data: / 协议相对 // / 相对路径 /
 * 反斜杠 / 控制字符 / 带 userinfo 凭据 / 无主机 / 无法解析的畸形地址。通过后返回原字符串，供 <a href> 新标签页打开
 */
export function safeSourceUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || /[\s\\\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  // authority 中出现 @（含空 userinfo）一律拒绝，避免 user@host 混淆
  if (/^https?:\/\/[^/?#]*@/i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    if (parsed.username || parsed.password) return null;
    return trimmed;
  } catch {
    return null;
  }
}

/** 没有可用原文链接时的统一提示 */
export const NO_SOURCE_URL_TEXT = "无可用原文链接";

// ─── #72 反馈文案 ───

export const FEEDBACK_OPTIONS: readonly { label: FeedbackLabel; text: string }[] = [
  { label: "useful", text: "有用" },
  { label: "noise", text: "噪音" },
  { label: "wrong_attribution", text: "归因错误" },
];

export const FEEDBACK_LABEL_TEXT: Record<FeedbackLabel, string> = {
  useful: "有用",
  noise: "噪音",
  wrong_attribution: "归因错误",
};

/** 反馈状态的稳定文案（不含时间）；retryable 时由界面按 retry_at 决定是否启用重试 */
export function feedbackStateText(state: FeedbackPublicState): string {
  switch (state.status) {
    case "sent":
      return "已反馈";
    case "sending":
      return "发送中";
    case "rejected":
      return state.code === "feedback_ku_not_found" || state.code === "feedback_entity_not_found"
        ? "记录已不在知识库中，无法反馈"
        : "上游未接受该反馈";
    default:
      return "暂未送达，可重试";
  }
}

function participantLine(item: FeedItem): string {
  const participants = item.event.participants ?? [];
  if (participants.length === 0) return "参与方：上游未提供";
  return `参与方：${participants
    .slice(0, 12)
    .map(participantLabel)
    .join("、")}${participants.length > 12 ? " 等" : ""}`;
}

function relationLine(item: FeedItem): string {
  const path = item.paths?.[0];
  if (!path) return "";
  const verification = verificationPresentation(path.verification_status).label;
  const ku = path.evidence_ku_ids?.length ? `依据 KU：${path.evidence_ku_ids.join("、")}` : "依据 KU：缺失";
  return `关联路径：${path.from_entity_name} —[${relationTypeLabel(path.relation_type)}]→ ${path.to_entity_name}（${verification}；${ku}）`;
}

export function buildResearchDraft(item: FeedItem): string {
  const lines: string[] = [];
  lines.push(`请基于以下线索，调查「${item.target_entity_name}」受到的实际影响，并给出反向证据与信息缺口。`);
  lines.push("");
  lines.push(`【关注公司】${item.target_entity_name}`);
  lines.push(`【线索类型】${kindPresentation(item.kind).label}（${kindPresentation(item.kind).hint}）`);
  const headline = feedHeadline(item);
  lines.push(`【新事件】${headline}`);
  // 上游没有独立标题：标题可能就是摘要或摘要的开头。与事件行不同的内容才另起一行，避免重复
  const eventSummary = item.event.summary || item.summary || "";
  const detail = eventSummary && !sameText(eventSummary, headline) ? eventSummary : item.event.description;
  if (detail && !sameText(detail, headline)) lines.push(detail);
  else if (!headline.trim()) lines.push("（事件缺少描述）");
  const meta: string[] = [];
  meta.push(`事件时间：${eventTimeLabel(item.event)}${item.event.time_resolution === "contextual" ? "（上游按上下文推断）" : ""}`);
  meta.push(`KU：${item.event.ku_id}`);
  meta.push(`来源：${item.event.source_name ?? "上游未提供"}`);
  if (item.event.source_url) meta.push(`原文：${item.event.source_url}`);
  lines.push(meta.join("；"));
  lines.push(participantLine(item));
  const relation = relationLine(item);
  if (relation) lines.push(relation);
  lines.push(`【关联原因】${item.relevance_reason}`);
  lines.push(`【影响状态】${impactPresentation(item.impact_status).label}`);
  lines.push("");
  lines.push("【请重点核验】");
  lines.push("1. 该事件对关注公司的实际影响是什么？目前只是线索，尚未证实影响。");
  lines.push("2. 有哪些反向证据或相反信号？");
  lines.push("3. 还有哪些信息缺口需要补充？");
  lines.push("");
  lines.push("注：以上 KU 仅为调查线索，请以新的图谱探索和归档验证为准。");
  return lines.join("\n");
}

export function buildCompanyDraft(entityName: string, extra?: string): string {
  const lines: string[] = [];
  lines.push(`请调查「${entityName}」的上下游关系与近期风险，并给出证据与信息缺口。`);
  if (extra) lines.push(extra);
  lines.push("");
  lines.push("【请重点核验】");
  lines.push("1. 主要供应商、客户与竞争者分别是谁？哪些关系有明确依据？");
  lines.push("2. 近期有哪些可能影响该公司的事件？");
  lines.push("3. 有哪些反向证据或信息缺口？");
  return lines.join("\n");
}

export function limitationsOf(evidence: EvidenceResponse): string[] {
  return evidence.limitations ?? [];
}

export function marketTime(value: string | null) {
  if (!value) return "时间未知";
  const date = new Date(/(Z|[+-]\d\d:?\d\d)$/i.test(value) ? value : value + "+08:00");
  return Number.isFinite(+date)
    ? new Date(+date + 28800000).toISOString().slice(0, 16).replace("T", " ")
    : "时间未知";
}

/** 锚点按交易所日期展示，卡片和草稿共用同一时间口径。 */
export function companyEventTime(event: EventRecord, tradingDay?: string): string {
  if (!event.event_time || event.event_time.length <= 10 || ["day", "month", "year"].includes(event.time_grain ?? "")) {
    return tradingDay ?? eventTimeLabel(event);
  }
  return marketTime(event.event_time) + " 北京时间";
}

/** 公司档案页：针对单条事件生成调查草稿（线索，不是结论） */
export function buildEventDraft(entityName: string, event: EventRecord, tradingDay?: string): string {
  const lines: string[] = [];
  lines.push(`请基于以下线索，调查该事件对「${entityName}」的实际影响，并给出反向证据与信息缺口。`);
  lines.push("");
  lines.push(`【事件】${event.summary || "（缺少摘要）"}`);
  if (event.description && !sameText(event.description, event.summary)) lines.push(event.description);
  const meta: string[] = [`事件类型：${eventTypeLabel(event.event_type)}`];
  if (tradingDay) meta.push("交易日：" + tradingDay);
  meta.push(`事件时间：${companyEventTime(event, tradingDay)}${event.time_resolution === "contextual" ? "（上游按上下文推断）" : ""}`);
  meta.push(`KU：${event.ku_id}`);
  meta.push(`来源：${event.source_name ?? "上游未提供"}`);
  if (event.source_url) meta.push(`原文：${event.source_url}`);
  lines.push(meta.join("；"));
  if (event.participants.length > 0) {
    lines.push(`参与方：${event.participants.slice(0, 12).map(participantLabel).join("、")}`);
  }
  lines.push("");
  lines.push("【请重点核验】");
  lines.push("1. 该事件对公司的实际影响是什么？目前只是线索，尚未证实影响。");
  lines.push("2. 有哪些反向证据或相反信号？");
  lines.push("3. 还有哪些信息缺口需要补充？");
  lines.push("");
  lines.push("注：以上 KU 仅为调查线索，请以新的图谱探索和归档验证为准。");
  return lines.join("\n");
}
