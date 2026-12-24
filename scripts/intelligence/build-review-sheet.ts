// 人工核验样本生成 — 走用户真实路径（识别 → 关注 → 同步），在内存库上导出每条 KU 的系统处理结果
// 用法：npx tsx scripts/intelligence/build-review-sheet.ts [--url https://kg.example/mcp] [--out docs/intelligence/review/candidates.csv] [--only 宁德时代,比亚迪]
// 只读 KG，不写运行数据，产物不含密钥。标注方法见 docs/intelligence/review/README.md，评分用 score-review.ts

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { execSync } from "node:child_process";
import { openIntelligenceDatabase } from "../../src/intelligence/db/database.js";
import { getEntity, listEventsForEntity } from "../../src/intelligence/db/repositories.js";
import { addWatch } from "../../src/intelligence/services/watchlist.js";
import { syncDirectEntity } from "../../src/intelligence/services/event-sync.js";
import { participantMatchesEntity, searchEntities, type EntitySearchResult } from "../../src/intelligence/kg/entity-resolver.js";
import type { NormalizedParticipant } from "../../src/intelligence/kg/normalize.js";
import { IntelligenceKgGateway } from "../../src/intelligence/kg/gateway.js";
import { getIntelligenceConfig } from "../../src/intelligence/config.js";
import { readConfig } from "../../src/agent/config.js";
import type { EntityCandidate, EventParticipant } from "../../src/intelligence/types.js";

const args = process.argv.slice(2);
function flag(name: string, fallback: string): string {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}
const OUT = flag("--out", "docs/intelligence/review/candidates.csv");
const URL_OVERRIDE = flag("--url", "");
const ONLY = flag("--only", "").split(",").map((s) => s.trim()).filter(Boolean);
const REVIEW_USER = "review_user";

/** 与 Phase 0 同一批公司，覆盖热门与相对冷门、A 股与海外、制造与平台 */
const COMPANIES = [
  "宁德时代", "比亚迪", "特斯拉", "英伟达", "台积电", "华为", "中芯国际", "贵州茅台",
  "京东", "阿里巴巴", "腾讯", "美的集团", "立讯精密", "京东方", "隆基绿能", "阳光电源",
  "汇川技术", "三花智控", "工业富联", "海康威视",
];

const DECISION_IN_FEED = "进情报流";
const DECISION_BY_TYPE = "类型不进情报流";
const DECISION_BY_MATCH = "参与方未匹配到本公司";

const HEADERS = [
  "序号", "ku_id", "公司", "事件类型", "事件时间", "发布时间", "首次入库", "时间精度", "摘要",
  "本公司角色", "参与方数", "系统处理", "来源名", "有原文链接", "样本组", "人工标签", "标注理由", "标注人",
];

function csvCell(value: string | number | null | undefined): string {
  const text = value == null ? "" : String(value);
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

function iso(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16);
}

function normalizeName(s: string): string {
  return s.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

/**
 * 查询词同时是多家主体的别名时（线上实测"京东方"既是京东方A也是京东方能源科技的别名），
 * 样本取上市公司，与用户在候选列表里的选择一致；选择记录在元数据里，不代表产品会自动选中它。
 */
const PREFERRED_CANDIDATES: Record<string, string> = { 京东方: "京东方A" };

/** 优先选名称精确匹配且可订阅的候选；返回是否精确命中与是否人工指定，供元数据记录 */
function pickCandidate(
  result: EntitySearchResult, name: string,
): { candidate: EntityCandidate | null; exact: boolean; alias: boolean; preferred: boolean } {
  const subscribable = result.candidates.filter((c) => c.subscribable);
  const preferredName = PREFERRED_CANDIDATES[name];
  const preferred = preferredName ? subscribable.find((c) => c.name === preferredName) : undefined;
  if (preferred) return { candidate: preferred, exact: true, alias: false, preferred: true };
  // 与服务端 isExactName 口径一致：档案名或别名与查询词完全一致都算精确命中（线上"特斯拉"节点档案名是子公司名、别名为特斯拉）
  const exact = subscribable.find((c) => normalizeName(c.name) === normalizeName(name));
  const alias = exact ? undefined : subscribable.find((c) => c.aliases.some((a) => normalizeName(a) === normalizeName(name)));
  return { candidate: exact ?? alias ?? subscribable[0] ?? null, exact: !!exact, alias: !!alias, preferred: false };
}

function toNormalized(p: EventParticipant): NormalizedParticipant {
  return { mention: p.mention, entity_id: p.kg_entity_id ?? undefined, entity_type: p.entity_type ?? undefined, role: p.role };
}

function safeCommit(): string {
  try { return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim(); } catch { return "unknown"; }
}

async function main(): Promise<void> {
  const config = getIntelligenceConfig();
  const db = await openIntelligenceDatabase(":memory:");
  const base = readConfig().mcp.servers.knowledge_graph;
  const clientConfig = URL_OVERRIDE ? { ...base, url: URL_OVERRIDE } : base;
  // 一次性验证脚本：预算放大到足以跑完全部公司，仍沿用网关的重试与超时
  const gateway = new IntelligenceKgGateway(1000, undefined, clientConfig);
  const ctx = {
    db, gateway, kgTimeoutMs: config.search.kg_timeout_ms, maxCandidates: config.search.max_candidates,
    minQueryLength: config.search.min_query_length, cacheTtlMs: config.search.cache_ttl_ms,
  };
  const reviewConfig = { ...config, limits: { ...config.limits, watchlist_per_user: COMPANIES.length } };

  const rows: Array<Array<string | number>> = [];
  const meta: Record<string, unknown> = {
    generated_at: new Date().toISOString(),
    kg_url: clientConfig.url,
    script_commit: safeCommit(),
    feed_event_types: config.sync.feed_event_types,
    top_k: config.sync.top_k,
    initial_lookback_days: config.sync.initial_lookback_days,
    window_days: config.sync.window_days,
    max_calls_per_job: config.sync.max_calls_per_job,
    expected_calls_per_company: config.sync.initial_lookback_days + 1,
    companies: [] as unknown[],
    totals: { events: 0, in_feed: 0, excluded_by_type: 0, excluded_by_match: 0, unresolved_companies: 0 },
  };
  const totals = meta.totals as Record<string, number>;

  try {
    let seq = 0;
    for (const name of COMPANIES) {
      if (ONLY.length > 0 && !ONLY.includes(name)) continue;
      const entry: Record<string, unknown> = { name };
      // lookup 长尾明显（P90 14s），瞬时超时不该让一家公司从冻结样本里缺席：失败最多再试 2 次
      let search = await searchEntities(ctx, name);
      for (let attempt = 2; attempt <= 3 && search.candidates.length === 0; attempt += 1) {
        console.log(`[company] ${name} 第 ${attempt - 1} 次搜索失败（${search.message}），重试`);
        await new Promise((resolve) => setTimeout(resolve, 2000));
        search = await searchEntities(ctx, name);
      }
      const { candidate, exact, alias, preferred } = pickCandidate(search, name);
      Object.assign(entry, {
        search_source: search.source, ambiguous: search.ambiguous, exact_name_match: exact, alias_match: alias,
        candidate_override: preferred || undefined, candidate_names: search.candidates.map((c) => c.name),
      });
      if (!candidate) {
        Object.assign(entry, { status: "unresolved", message: search.message });
        totals.unresolved_companies += 1;
        (meta.companies as unknown[]).push(entry);
        console.log(`[company] ${name} 无法识别：${search.message}`);
        continue;
      }
      const entity = getEntity(db, candidate.id);
      const watch = entity ? addWatch(db, REVIEW_USER, entity.id, reviewConfig) : null;
      if (!entity || !watch?.ok) {
        Object.assign(entry, { status: "watch_failed", message: watch?.message ?? "公司不存在" });
        (meta.companies as unknown[]).push(entry);
        console.log(`[company] ${name} 关注失败：${watch?.message ?? "公司不存在"}`);
        continue;
      }
      entry.kg_entity_id = entity.kg_entity_id;
      entry.canonical_name = entity.canonical_name;

      let outcome = await syncDirectEntity({ db, gateway, config }, entity, { initial: true });
      let totalCalls = outcome.calls;
      let syncAttempts = 1;
      const firstAttemptLimitations = [...outcome.limitations];
      // 产品对查询失败的同步会退避后重跑（首次同步没有 last_success_at，重跑仍是完整回查）；脚本立即重跑，最多 3 次
      while (syncAttempts < 3 && (outcome.status === "partial" || outcome.status === "failed")
        && outcome.limitations.some((l) => l.includes("查询失败"))) {
        syncAttempts += 1;
        console.log(`[company] ${name} 第 ${syncAttempts - 1} 次同步有区间查询失败（${outcome.status}），按产品重试逻辑重跑`);
        await new Promise((resolve) => setTimeout(resolve, 2000));
        outcome = await syncDirectEntity({ db, gateway, config }, entity, { initial: true });
        totalCalls += outcome.calls;
      }
      const allowed = config.sync.feed_event_types ? new Set(config.sync.feed_event_types) : null;
      const events = listEventsForEntity(db, entity.id, 1000);
      const pushed = new Set(db.all<{ event_id: string }>(
        "SELECT event_id FROM intelligence_items WHERE target_entity_id = ?", entity.id,
      ).map((r) => r.event_id));

      let inFeed = 0; let byType = 0; let byMatch = 0;
      for (const event of events) {
        seq += 1;
        const matching = event.participants.find((p) => participantMatchesEntity(db, toNormalized(p), entity));
        let decision = DECISION_IN_FEED;
        if (!pushed.has(event.ku_id)) {
          if (allowed && !allowed.has(event.event_type)) { decision = DECISION_BY_TYPE; byType += 1; }
          else { decision = DECISION_BY_MATCH; byMatch += 1; }
        } else inFeed += 1;
        rows.push([
          seq, event.ku_id, name, event.event_type, event.event_time ?? "", event.published_at ?? "",
          iso(event.first_seen_at), event.time_resolution ?? "", (event.summary || event.description).replace(/\s+/g, " ").trim(),
          matching?.role ?? "（未匹配）", event.participants.length, decision, event.source_name ?? "",
          event.source_url ? "是" : "否", seq % 2 === 1 ? "调参" : "验收", "", "", "",
        ]);
      }
      Object.assign(entry, {
        status: "ok", sync_status: outcome.status, calls: totalCalls, sync_attempts: syncAttempts,
        first_attempt_limitations: syncAttempts > 1 ? firstAttemptLimitations : undefined, truncated: outcome.truncated,
        limitations: outcome.limitations, events: events.length, in_feed: inFeed, excluded_by_type: byType, excluded_by_match: byMatch,
      });
      totals.events += events.length; totals.in_feed += inFeed; totals.excluded_by_type += byType; totals.excluded_by_match += byMatch;
      (meta.companies as unknown[]).push(entry);
      console.log(`[company] ${name} events=${events.length} in_feed=${inFeed} by_type=${byType} by_match=${byMatch} calls=${totalCalls} ${outcome.status}${syncAttempts > 1 ? ` attempts=${syncAttempts}` : ""}`);
    }
  } finally {
    await gateway.close();
    db.close();
  }

  mkdirSync(dirname(OUT), { recursive: true });
  // UTF-8 BOM 让 Excel 直接识别中文
  writeFileSync(OUT, "\uFEFF" + [HEADERS, ...rows].map((r) => r.map(csvCell).join(",")).join("\n") + "\n");
  const metaPath = OUT.replace(/\.csv$/, "") + ".meta.json";
  writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  console.log(`\n已写入 ${OUT}（${rows.length} 条候选）与 ${metaPath}`);
  console.log(JSON.stringify(meta.totals));
}

main().catch((err) => {
  console.error("样本生成失败：", err);
  process.exit(1);
});
