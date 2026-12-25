// 人工核验评分 — 读取标注后的 candidates.csv，计算相关率、召回率与分组明细
// 用法：npx tsx scripts/intelligence/score-review.ts [--in docs/intelligence/review/candidates.csv] [--out docs/intelligence/review/score.md]
// 只读本地文件。分母为零时输出"无法评价"，不计为通过

import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
function flag(name: string, fallback: string): string {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}
const IN = flag("--in", "docs/intelligence/review/candidates.csv");
const OUT = flag("--out", "");

const DECISION_IN_FEED = "进情报流";
const LABEL_RELEVANT = "应提醒";
const LABELS = ["应提醒", "无关", "方向反转", "历史过期", "证据不足"] as const;
type Label = (typeof LABELS)[number];

interface Row {
  seq: string; company: string; eventType: string; decision: string; group: string; label: string; reason: string;
}

/** RFC 4180 解析：支持引号内的逗号、双引号转义与换行 */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const input = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"' && input[i + 1] === '"') { cell += '"'; i++; continue; }
      if (ch === '"') { quoted = false; continue; }
      cell += ch;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === ",") { row.push(cell); cell = ""; continue; }
    if (ch === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; continue; }
    if (ch === "\r") continue;
    cell += ch;
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

function pct(numerator: number, denominator: number): string {
  if (denominator === 0) return "无法评价（分母为 0）";
  return `${numerator}/${denominator} = ${((numerator / denominator) * 100).toFixed(1)}%`;
}

interface Metrics { labeled: number; pushed: number; pushedLabeled: number; relevant: number; hit: number; byLabel: Record<string, number> }

function newMetrics(): Metrics {
  return { labeled: 0, pushed: 0, pushedLabeled: 0, relevant: 0, hit: 0, byLabel: {} };
}

function accumulate(m: Metrics, r: Row): void {
  if (r.decision === DECISION_IN_FEED) m.pushed += 1;
  if (!r.label) return;
  m.labeled += 1;
  m.byLabel[r.label] = (m.byLabel[r.label] ?? 0) + 1;
  const relevant = r.label === LABEL_RELEVANT;
  if (relevant) m.relevant += 1;
  if (r.decision === DECISION_IN_FEED) {
    m.pushedLabeled += 1;
    if (relevant) m.hit += 1;
  }
}

function lines(name: string, m: Metrics): string[] {
  const unknown = Object.keys(m.byLabel).filter((l) => !(LABELS as readonly string[]).includes(l));
  return [
    `### ${name}`,
    "",
    `- 已标注 ${m.labeled} 条，其中系统已推送 ${m.pushedLabeled} 条、应提醒 ${m.relevant} 条（该组全部候选 ${m.pushed} 条被推送）`,
    `- 相关率（推送中值得提醒）：${pct(m.hit, m.pushedLabeled)}`,
    `- 召回率（应提醒中被推送）：${pct(m.hit, m.relevant)}`,
    `- 标签分布：${LABELS.map((l) => `${l} ${m.byLabel[l] ?? 0}`).join("、")}${unknown.length ? `；未知标签 ${unknown.join("、")}` : ""}`,
    "",
  ];
}

function main(): void {
  const table = parseCsv(readFileSync(IN, "utf8"));
  const header = table.shift();
  if (!header) throw new Error("CSV 为空");
  const col = (name: string): number => {
    const index = header.indexOf(name);
    if (index < 0) throw new Error(`CSV 缺少列「${name}」`);
    return index;
  };
  const c = { seq: col("序号"), company: col("公司"), eventType: col("事件类型"), decision: col("系统处理"), group: col("样本组"), label: col("人工标签"), reason: col("标注理由") };
  const rows: Row[] = table.map((r) => ({
    seq: r[c.seq] ?? "", company: r[c.company] ?? "", eventType: r[c.eventType] ?? "", decision: r[c.decision] ?? "",
    group: r[c.group] ?? "", label: (r[c.label] ?? "").trim(), reason: r[c.reason] ?? "",
  }));

  const overall = newMetrics();
  const byGroup = new Map<string, Metrics>();
  const byCompany = new Map<string, Metrics>();
  const byType = new Map<string, Metrics>();
  const byLabelCompany = new Map<string, Metrics>();
  for (const r of rows) {
    accumulate(overall, r);
    const groupKey = r.group || "未分组";
    for (const [map, key] of [[byGroup, groupKey], [byCompany, r.company], [byType, r.eventType]] as const) {
      if (!map.has(key)) map.set(key, newMetrics());
      accumulate(map.get(key)!, r);
    }
    if (r.label && r.label !== LABEL_RELEVANT) {
      const key = `${r.company}｜${r.label}`;
      if (!byLabelCompany.has(key)) byLabelCompany.set(key, newMetrics());
      accumulate(byLabelCompany.get(key)!, r);
    }
  }

  const out: string[] = ["# 人工核验评分", "", `数据：${IN}，生成于 ${new Date().toISOString()}`, ""];
  out.push(...lines("总体", overall));
  out.push("## 按样本组", "");
  for (const [key, m] of [...byGroup].sort()) out.push(...lines(key, m));
  out.push("## 按公司", "");
  for (const [key, m] of [...byCompany].sort((a, b) => b[1].labeled - a[1].labeled)) out.push(...lines(key, m));
  out.push("## 按事件类型", "");
  for (const [key, m] of [...byType].sort((a, b) => b[1].labeled - a[1].labeled)) out.push(...lines(key, m));

  out.push("## 非应提醒标签的公司分布", "");
  out.push("| 公司｜标签 | 条数 |", "|---|---|");
  for (const [key, m] of [...byLabelCompany].sort((a, b) => b[1].labeled - a[1].labeled)) out.push(`| ${key} | ${m.labeled} |`);
  out.push("");
  out.push("标签含义与计算口径见 [README.md](./README.md)。");
  out.push("");

  const text = out.join("\n");
  process.stdout.write(text + "\n");
  if (OUT) { writeFileSync(OUT, text); console.error(`已写入 ${OUT}`); }
}

main();
