// Phase 0 · 线上 KG 能力实测 — 对一组公司跑 lookup / timeline / trace，记录字段覆盖与截断信号
// 用法：npx tsx scripts/intelligence/validate-kg.ts [--days 30] [--url https://kg.example/mcp] [--out docs/intelligence/kg-validation-data.json]
// --url 仅覆盖地址，密钥仍从 config.json / data/settings.json 读取，不写回任何配置
// 产物只含计数、字段存在性与少量脱敏样例，不含密钥

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { KgMcpClient } from "../../src/agent/mcp-client.js";
import { readConfig } from "../../src/agent/config.js";
import { normalizeKgPayload, extractEntityProfiles, type NormalizedUnit } from "../../src/intelligence/kg/normalize.js";

const args = process.argv.slice(2);
function flag(name: string, fallback: string): string {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}
const DAYS = Number(flag("--days", "30"));
const OUT = flag("--out", "docs/intelligence/kg-validation-data.json");
const TOP_K = 100;
const URL_OVERRIDE = flag("--url", "");
const ONLY = flag("--only", "").split(",").map((s) => s.trim()).filter(Boolean);
const RAW_SAMPLE = Number(flag("--raw-sample", "0"));

const COMPANIES = [
  "宁德时代", "比亚迪", "特斯拉", "英伟达", "台积电", "华为", "中芯国际", "贵州茅台",
  "京东", "阿里巴巴", "腾讯", "美的集团", "立讯精密", "京东方", "隆基绿能", "阳光电源",
  "汇川技术", "三花智控", "工业富联", "海康威视",
];
const PAIRS: Array<[string, string]> = [
  ["宁德时代", "特斯拉"], ["宁德时代", "台积电"], ["比亚迪", "英伟达"], ["立讯精密", "苹果"],
  ["工业富联", "英伟达"], ["三花智控", "特斯拉"],
];

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}
const today = new Date();
const from = new Date(today.getTime() - DAYS * 86_400_000);
const TIME_RANGE = `${isoDate(from)}:${isoDate(today)}`;

interface UnitStats {
  units: number;
  invalid: number;
  withParticipants: number;
  withRoleId: number;
  withParticipantId: number;
  withEventTime: number;
  withPublishedAt: number;
  withSourceName: number;
  withSourceUrl: number;
  withSourceDocId: number;
  withEvidenceText: number;
  withTimeResolution: number;
  withConfidence: number;
  withCluster: number;
  eventTypes: Record<string, number>;
  roles: Record<string, number>;
  earliest: string | null;
  latest: string | null;
  sample: Array<Record<string, unknown>>;
}

function stats(units: NormalizedUnit[], invalid: number): UnitStats {
  const s: UnitStats = {
    units: units.length, invalid, withParticipants: 0, withRoleId: 0, withParticipantId: 0, withEventTime: 0,
    withPublishedAt: 0, withSourceName: 0, withSourceUrl: 0, withSourceDocId: 0, withEvidenceText: 0,
    withTimeResolution: 0, withConfidence: 0, withCluster: 0, eventTypes: {}, roles: {},
    earliest: null, latest: null, sample: [],
  };
  const times: string[] = [];
  for (const u of units) {
    if (u.participants.length > 0) s.withParticipants += 1;
    if (u.participants.some((p) => p.role)) s.withRoleId += 1;
    if (u.participants.some((p) => p.entity_id)) s.withParticipantId += 1;
    if (u.event_time) { s.withEventTime += 1; times.push(u.event_time); }
    if (u.published_at) s.withPublishedAt += 1;
    if (u.source_name) s.withSourceName += 1;
    if (u.source_url) s.withSourceUrl += 1;
    if (u.source_doc_id) s.withSourceDocId += 1;
    if (u.evidence_texts.length > 0) s.withEvidenceText += 1;
    if (u.time_resolution) s.withTimeResolution += 1;
    if (u.confidence != null) s.withConfidence += 1;
    if (u.cluster_id) s.withCluster += 1;
    s.eventTypes[u.event_type] = (s.eventTypes[u.event_type] ?? 0) + 1;
    for (const p of u.participants) {
      if (p.role) s.roles[p.role] = (s.roles[p.role] ?? 0) + 1;
    }
    if (s.sample.length < 3) {
      s.sample.push({
        ku_id: u.ku_id, event_type: u.event_type, summary: u.summary.slice(0, 80), event_time: u.event_time,
        source_name: u.source_name, source_doc_id: u.source_doc_id, has_source_url: !!u.source_url,
        evidence_texts: u.evidence_texts.slice(0, 2).map((t) => t.slice(0, 120)),
        time_resolution: u.time_resolution, time_grain: u.time_grain, confidence: u.confidence,
        participants: u.participants.slice(0, 6).map((p) => ({ mention: p.mention, role: p.role ?? null, has_id: !!p.entity_id, entity_type: p.entity_type ?? null })),
        raw_keys: Object.keys(u.raw),
      });
    }
  }
  times.sort();
  s.earliest = times[0] ?? null;
  s.latest = times[times.length - 1] ?? null;
  return s;
}

async function main(): Promise<void> {
  // 地址可用 --url 覆盖（本机 config 指向内网/临时域名时），密钥沿用运行配置
  const base = readConfig().mcp.servers.knowledge_graph;
  const client = new KgMcpClient(URL_OVERRIDE ? { ...base, url: URL_OVERRIDE } : undefined);
  console.log(`KG 端点：${URL_OVERRIDE || base.url}`);
  await client.connect();
  const report: Record<string, unknown> = {
    generated_at: new Date().toISOString(),
    time_range: TIME_RANGE,
    top_k: TOP_K,
    companies: [] as unknown[],
    pairs: [] as unknown[],
  };
  const summary = {
    lookup_ok: 0, profiles_with_id: 0, timeline_ok: 0, timeline_empty: 0, truncated: 0,
    units_total: 0, units_with_role: 0, units_with_url: 0, units_with_time: 0,
    units_with_source_name: 0, units_with_evidence_text: 0, units_with_doc_id: 0,
  };

  try {
    for (const name of COMPANIES) {
      if (ONLY.length > 0 && !ONLY.includes(name)) continue;
      const entry: Record<string, unknown> = { name };
      const started = Date.now();
      try {
        const lookup = await client.callTool("lookup", { entities: [name], intent: "ENTITY_OVERVIEW", top_k: 8 });
        entry.lookup_ms = Date.now() - started;
        entry.lookup_success = lookup.success;
        if (!lookup.success) entry.lookup_error = lookup.error;
        const profiles = extractEntityProfiles(lookup.data);
        entry.profiles = profiles.map((p) => ({ name: p.name, kg_entity_id: p.kg_entity_id, entity_type: p.entity_type, aliases: p.aliases }));
        entry.profiles_count = profiles.length;
        if (lookup.success) summary.lookup_ok += 1;
        if (profiles.some((p) => p.kg_entity_id)) summary.profiles_with_id += 1;
        entry.lookup_data_keys = lookup.data && typeof lookup.data === "object" ? Object.keys(lookup.data as object) : typeof lookup.data;
      } catch (err) {
        entry.lookup_error = err instanceof Error ? err.message : String(err);
      }

      const tStart = Date.now();
      try {
        const timeline = await client.callTool("timeline", { entity: name, time_range: TIME_RANGE, top_k: TOP_K });
        entry.timeline_ms = Date.now() - tStart;
        entry.timeline_success = timeline.success;
        if (!timeline.success) {
          entry.timeline_error = timeline.error;
        } else {
          const normalized = normalizeKgPayload(timeline);
          if (RAW_SAMPLE > 0) console.log("[raw unit]", JSON.stringify(normalized.units[0]?.raw ?? null, null, 2));
          entry.normalize_ok = normalized.ok;
          entry.normalize_error = normalized.error ?? null;
          const st = stats(normalized.units, normalized.invalid);
          entry.timeline = st;
          if (normalized.ok) {
            summary.timeline_ok += 1;
            if (normalized.empty) summary.timeline_empty += 1;
            if (normalized.units.length >= TOP_K) { summary.truncated += 1; entry.truncated = true; }
            summary.units_total += st.units;
            summary.units_with_role += st.withRoleId;
            summary.units_with_url += st.withSourceUrl;
            summary.units_with_time += st.withEventTime;
            summary.units_with_source_name += st.withSourceName;
            summary.units_with_evidence_text += st.withEvidenceText;
            summary.units_with_doc_id += st.withSourceDocId;
          }
        }
      } catch (err) {
        entry.timeline_error = err instanceof Error ? err.message : String(err);
      }
      (report.companies as unknown[]).push(entry);
      console.log(`[company] ${name} profiles=${entry.profiles_count} timeline=${entry.timeline_success} units=${(entry.timeline as UnitStats | undefined)?.units ?? "-"}`);
    }

    if (ONLY.length === 0) for (const [a, b] of PAIRS) {
      const entry: Record<string, unknown> = { a, b };
      try {
        const trace = await client.callTool("trace", { entity_a: a, entity_b: b, hops: 2, time_range: TIME_RANGE });
        entry.success = trace.success;
        if (!trace.success) entry.error = trace.error;
        else {
          const normalized = normalizeKgPayload(trace);
          entry.normalize_ok = normalized.ok;
          entry.stats = stats(normalized.units, normalized.invalid);
        }
      } catch (err) {
        entry.error = err instanceof Error ? err.message : String(err);
      }
      (report.pairs as unknown[]).push(entry);
      console.log(`[pair] ${a} ↔ ${b} success=${entry.success} units=${(entry.stats as UnitStats | undefined)?.units ?? "-"}`);
    }
  } finally {
    await client.close();
  }

  report.summary = summary;
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log(`\n报告已写入 ${OUT}`);
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error("KG 验证失败：", err);
  process.exit(1);
});
