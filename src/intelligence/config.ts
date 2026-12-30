// 情报模块配置 — 全部字段可缺省，旧 config.json 不需要修改即可启动
// 注意：配置只描述运行参数，KG 地址与密钥仍由 agent/config.ts 统一读取

import { readConfig } from "../agent/config.js";

export interface IntelligenceConfig {
  enabled: boolean;
  indirect_enabled: boolean;
  database_path: string;
  scheduler: {
    concurrency: number;
    tick_interval_ms: number;
    lease_ms: number;
    max_attempts: number;
    budget_per_hour: number;
    backoff_base_ms: number;
  };
  sync: {
    direct_interval_hours: number;
    indirect_interval_hours: number;
    lookback_days: number;
    initial_lookback_days: number;
    weekly_lookback_days: number;
    /** 每个查询窗口覆盖的天数（按日历日对齐）。线上实测窗口越小召回越高，默认每天一窗 */
    window_days: number;
    top_k: number;
    request_timeout_ms: number;
    max_calls_per_job: number;
    /** 确定性 Sync API (/api/sync/v1/*) 配置 */
    sync_api_enabled: boolean;
    sync_api_base_url: string;
    sync_api_timeout_ms: number;
    sync_api_page_limit: number;
    sync_api_max_pages: number;
    sync_api_relations_limit: number;
    sync_api_min_relation_confidence: number;
    sync_api_fallback_cooldown_ms: number;
    /** 进入情报流的事件类型允许列表；null 表示不过滤。不影响公司档案的事件缓存 */
    feed_event_types: string[] | null;
  };
  limits: {
    watchlist_per_user: number;
    relations_per_entity: number;
  };
  search: {
    min_query_length: number;
    kg_timeout_ms: number;
    max_candidates: number;
    cache_ttl_ms: number;
  };
  notify: {
    enabled: boolean;
    base_url: string;
    tick_interval_ms: number;
    lease_ms: number;
    concurrency: number;
    max_attempts: number;
    backoff_base_ms: number;
    request_timeout_ms: number;
    digest_grace_minutes: number;
    realtime_max_age_hours: number;
    webhook_allowed_hosts: string[];
    smtp: {
      host: string;
      port: number;
      secure: boolean;
      user: string;
      pass: string;
      from: string;
      from_name: string;
      timeout_ms: number;
    };
  };
}

export const DEFAULT_INTELLIGENCE_CONFIG: IntelligenceConfig = {
  enabled: true,
  indirect_enabled: true,
  database_path: "data/intelligence.db",
  scheduler: {
    concurrency: 2,
    tick_interval_ms: 30_000,
    lease_ms: 5 * 60_000,
    max_attempts: 5,
    // 首次同步约 31 次调用（30 天按天查询），600/小时约可完成 19 家公司的首次同步，或维持数百家公司的例行同步
    budget_per_hour: 600,
    backoff_base_ms: 5 * 60_000,
  },
  sync: {
    direct_interval_hours: 6,
    indirect_interval_hours: 12,
    lookback_days: 3,
    initial_lookback_days: 30,
    weekly_lookback_days: 14,
    window_days: 1,
    top_k: 100,
    request_timeout_ms: 25_000,
    // 首次同步 31 次 + 触顶拆窗余量
    max_calls_per_job: 40,
    sync_api_enabled: true,
    sync_api_base_url: "",
    sync_api_timeout_ms: 15_000,
    sync_api_page_limit: 100,
    sync_api_max_pages: 10,
    sync_api_relations_limit: 100,
    sync_api_min_relation_confidence: 0.5,
    sync_api_fallback_cooldown_ms: 600_000,
    // 依据线上实测的事件类型分布：行情、板块、宏观、同场参会类不进入情报流
    feed_event_types: [
      "restructuring", "ipo", "shareholding_change", "equity_pledge", "dividend", "company_establishment",
      "investment", "financial_performance", "product_launch", "business_strategy", "executive_change",
      "debt_default", "legal_proceeding", "risk_warning", "rating_change", "regulatory_action", "sanction",
      "policy_announcement", "strategic_cooperation", "disclosure", "unknown",
    ],
  },
  limits: {
    watchlist_per_user: 50,
    relations_per_entity: 15,
  },
  search: {
    min_query_length: 2,
    // 线上 lookup 实测 2.1s–27.9s（含首次连接），8s 会误伤长尾
    kg_timeout_ms: 20_000,
    max_candidates: 8,
    cache_ttl_ms: 5 * 60_000,
  },
  notify: {
    enabled: true,
    base_url: "",
    tick_interval_ms: 30_000,
    lease_ms: 120_000,
    concurrency: 3,
    max_attempts: 4,
    backoff_base_ms: 60_000,
    request_timeout_ms: 10_000,
    digest_grace_minutes: 180,
    realtime_max_age_hours: 48,
    webhook_allowed_hosts: [
      "open.feishu.cn",
      "open.larksuite.com",
      "qyapi.weixin.qq.com",
    ],
    smtp: {
      host: "",
      port: 465,
      secure: true,
      user: "",
      pass: "",
      from: "",
      from_name: "fin-trace 金融情报",
      timeout_ms: 15_000,
    },
  },
};

type RawConfig = Record<string, unknown> | undefined;

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function unitIntervalOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback;
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/** 字符串数组：null 显式表示"不过滤"；非法或空数组回落默认值 */
function stringListOr(value: unknown, fallback: string[] | null): string[] | null {
  if (value === null) return null;
  if (!Array.isArray(value)) return fallback;
  const list = value
    .filter((v): v is string => typeof v === "string" && !!v.trim())
    .map((v) => v.trim());
  return list.length > 0 ? [...new Set(list)] : fallback;
}

function section(raw: RawConfig, key: string): Record<string, unknown> {
  const value = raw?.[key];
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function resolveBaseUrl(configured: unknown): string {
  const raw = stringOr(configured, "") || (process.env.BASE_URL ?? "").trim() || `http://localhost:${process.env.PORT ?? 3001}`;
  return raw.replace(/\/+$/, "");
}

function resolveWebhookHosts(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  const hosts = value
    .filter((v): v is string => typeof v === "string" && !!v.trim())
    .map((v) => v.trim().toLowerCase().replace(/\.$/, ""));
  return hosts.length > 0 ? [...new Set(hosts)] : [...fallback];
}

/** 合并 config.json 的 intelligence 节；未知字段忽略，非法数值回落默认值 */
export function resolveIntelligenceConfig(raw: RawConfig): IntelligenceConfig {
  const d = DEFAULT_INTELLIGENCE_CONFIG;
  const scheduler = section(raw, "scheduler");
  const sync = section(raw, "sync");
  const limits = section(raw, "limits");
  const search = section(raw, "search");
  const notify = section(raw, "notify");
  const smtp = section(notify, "smtp");
  const envSmtpPass = process.env.FIN_TRACE_SMTP_PASS;
  const smtpPass = typeof envSmtpPass === "string" && envSmtpPass.length > 0
    ? envSmtpPass
    : (typeof smtp.pass === "string" ? smtp.pass : d.notify.smtp.pass);

  return {
    enabled: boolOr(raw?.enabled, d.enabled),
    indirect_enabled: boolOr(raw?.indirect_enabled, d.indirect_enabled),
    database_path:
      typeof raw?.database_path === "string" && raw.database_path.trim()
        ? raw.database_path.trim()
        : d.database_path,
    scheduler: {
      concurrency: numberOr(scheduler.concurrency, d.scheduler.concurrency),
      tick_interval_ms: numberOr(scheduler.tick_interval_ms, d.scheduler.tick_interval_ms),
      lease_ms: numberOr(scheduler.lease_ms, d.scheduler.lease_ms),
      max_attempts: numberOr(scheduler.max_attempts, d.scheduler.max_attempts),
      budget_per_hour: numberOr(scheduler.budget_per_hour, d.scheduler.budget_per_hour),
      backoff_base_ms: numberOr(scheduler.backoff_base_ms, d.scheduler.backoff_base_ms),
    },
    sync: {
      direct_interval_hours: numberOr(sync.direct_interval_hours, d.sync.direct_interval_hours),
      indirect_interval_hours: numberOr(sync.indirect_interval_hours, d.sync.indirect_interval_hours),
      lookback_days: numberOr(sync.lookback_days, d.sync.lookback_days),
      initial_lookback_days: numberOr(sync.initial_lookback_days, d.sync.initial_lookback_days),
      weekly_lookback_days: numberOr(sync.weekly_lookback_days, d.sync.weekly_lookback_days),
      window_days: numberOr(sync.window_days, d.sync.window_days),
      top_k: numberOr(sync.top_k, d.sync.top_k),
      request_timeout_ms: numberOr(sync.request_timeout_ms, d.sync.request_timeout_ms),
      max_calls_per_job: numberOr(sync.max_calls_per_job, d.sync.max_calls_per_job),
      sync_api_enabled: boolOr(sync.sync_api_enabled, d.sync.sync_api_enabled),
      sync_api_base_url: stringOr(sync.sync_api_base_url, d.sync.sync_api_base_url).replace(/\/+$/, ""),
      sync_api_timeout_ms: numberOr(sync.sync_api_timeout_ms, d.sync.sync_api_timeout_ms),
      sync_api_page_limit: Math.min(200, Math.max(1, Math.floor(numberOr(sync.sync_api_page_limit, d.sync.sync_api_page_limit)))),
      sync_api_max_pages: Math.min(50, Math.max(1, Math.floor(numberOr(sync.sync_api_max_pages, d.sync.sync_api_max_pages)))),
      sync_api_relations_limit: Math.min(500, Math.max(1, Math.floor(numberOr(sync.sync_api_relations_limit, d.sync.sync_api_relations_limit)))),
      sync_api_min_relation_confidence: unitIntervalOr(sync.sync_api_min_relation_confidence, d.sync.sync_api_min_relation_confidence),
      sync_api_fallback_cooldown_ms: numberOr(sync.sync_api_fallback_cooldown_ms, d.sync.sync_api_fallback_cooldown_ms),
      feed_event_types: stringListOr(sync.feed_event_types, d.sync.feed_event_types),
    },
    limits: {
      watchlist_per_user: numberOr(limits.watchlist_per_user, d.limits.watchlist_per_user),
      relations_per_entity: numberOr(limits.relations_per_entity, d.limits.relations_per_entity),
    },
    search: {
      min_query_length: numberOr(search.min_query_length, d.search.min_query_length),
      kg_timeout_ms: numberOr(search.kg_timeout_ms, d.search.kg_timeout_ms),
      max_candidates: numberOr(search.max_candidates, d.search.max_candidates),
      cache_ttl_ms: numberOr(search.cache_ttl_ms, d.search.cache_ttl_ms),
    },
    notify: {
      enabled: boolOr(notify.enabled, d.notify.enabled),
      base_url: resolveBaseUrl(notify.base_url),
      tick_interval_ms: numberOr(notify.tick_interval_ms, d.notify.tick_interval_ms),
      lease_ms: numberOr(notify.lease_ms, d.notify.lease_ms),
      concurrency: numberOr(notify.concurrency, d.notify.concurrency),
      max_attempts: numberOr(notify.max_attempts, d.notify.max_attempts),
      backoff_base_ms: numberOr(notify.backoff_base_ms, d.notify.backoff_base_ms),
      request_timeout_ms: numberOr(notify.request_timeout_ms, d.notify.request_timeout_ms),
      digest_grace_minutes: numberOr(notify.digest_grace_minutes, d.notify.digest_grace_minutes),
      realtime_max_age_hours: numberOr(notify.realtime_max_age_hours, d.notify.realtime_max_age_hours),
      webhook_allowed_hosts: resolveWebhookHosts(notify.webhook_allowed_hosts, d.notify.webhook_allowed_hosts),
      smtp: {
        host: stringOr(smtp.host, d.notify.smtp.host),
        port: numberOr(smtp.port, d.notify.smtp.port),
        secure: boolOr(smtp.secure, d.notify.smtp.secure),
        user: stringOr(smtp.user, d.notify.smtp.user),
        pass: smtpPass,
        from: stringOr(smtp.from, d.notify.smtp.from),
        from_name: stringOr(smtp.from_name, d.notify.smtp.from_name) || d.notify.smtp.from_name,
        timeout_ms: numberOr(smtp.timeout_ms, d.notify.smtp.timeout_ms),
      },
    },
  };
}

/** 从运行配置读取 intelligence 节；配置读取失败时返回默认值，由调用方决定降级 */
export function getIntelligenceConfig(): IntelligenceConfig {
  try {
    const config = readConfig() as unknown as { intelligence?: RawConfig };
    return resolveIntelligenceConfig(config.intelligence);
  } catch {
    return resolveIntelligenceConfig(undefined);
  }
}

/**
 * 解析 Sync API Base URL：
 * 1. 环境变量 FIN_TRACE_SYNC_API_BASE_URL
 * 2. 配置项 intelligence.sync.sync_api_base_url
 * 3. 由 mcp.servers.knowledge_graph.url 自动推导：末尾 /mcp 或 /mcp/ 替换为 /api/sync/v1，否则在 origin 后拼接 /api/sync/v1
 */
export function deriveSyncApiBaseUrl(
  configuredBaseUrl: string | null | undefined,
  kgMcpUrl?: string | null,
  envBaseUrl = process.env.FIN_TRACE_SYNC_API_BASE_URL,
): string | null {
  const fromEnv = typeof envBaseUrl === "string" ? envBaseUrl.trim().replace(/\/+$/, "") : "";
  if (fromEnv) return fromEnv;

  const fromCfg = typeof configuredBaseUrl === "string" ? configuredBaseUrl.trim().replace(/\/+$/, "") : "";
  if (fromCfg) return fromCfg;

  const rawKgUrl = typeof kgMcpUrl === "string" ? kgMcpUrl.trim() : "";
  if (!rawKgUrl) return null;
  try {
    const parsed = new URL(rawKgUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const pathNoTrail = parsed.pathname.replace(/\/+$/, "");
    if (pathNoTrail.endsWith("/mcp")) {
      const prefix = pathNoTrail.slice(0, -"/mcp".length);
      return `${parsed.origin}${prefix}/api/sync/v1`;
    }
    return `${parsed.origin}/api/sync/v1`;
  } catch {
    return null;
  }
}

/** 读取 Sync API 连接信息（自动复用 knowledge_graph MCP 的 url 与 api_key） */
export function resolveSyncApiConnection(config: IntelligenceConfig): {
  enabled: boolean;
  baseUrl: string | null;
  apiKey?: string;
} {
  let kgUrl: string | null = null;
  let apiKey: string | undefined;
  try {
    const kg = readConfig().mcp.servers.knowledge_graph;
    kgUrl = kg?.url ?? null;
    apiKey = kg?.api_key || undefined;
  } catch {
    // 忽略配置读取错误
  }
  const baseUrl = deriveSyncApiBaseUrl(config.sync.sync_api_base_url, kgUrl);
  return {
    enabled: config.sync.sync_api_enabled,
    baseUrl,
    apiKey,
  };
}