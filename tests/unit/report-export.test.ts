// 研报 Markdown 导出回归（fin-trace #74 阶段 1）
// 运行: npx tsx tests/unit/report-export.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { ExplorationSummary } from "../../web/src/types";
import { codeSpan, copyToClipboard, escapeMarkdownHeading, escapeMarkdownText, reportToMarkdown } from "../../web/src/research/report-export";

const historical = JSON.parse(readFileSync(new URL("../e2e/output/scenario-3-multi-hop.json", import.meta.url), "utf8")) as {
  goal: string; seed_entities: string[]; result: { findings: never[]; event_threads: never[]; exploration_meta: { reliability_note: string; stats: Record<string, number>; completion_reason: string } };
};
const summary: ExplorationSummary = {
  goal: historical.goal,
  seed_entities: historical.seed_entities,
  findings: historical.result.findings,
  event_threads: historical.result.event_threads,
  reliability_note: historical.result.exploration_meta.reliability_note,
  stats: { ...historical.result.exploration_meta.stats, completion_reason: historical.result.exploration_meta.completion_reason },
} as ExplorationSummary;

test("转义：保留字符加反斜杠、换行合并、控制字符剔除、超长截断；标题额外处理行首块级标记", () => {
  // 方括号已转义，括号保持原样以便阅读（无法再组成链接语法）
  assert.equal(escapeMarkdownText("a *b* [c](d) <e> `f` |g|"), "a \\*b\\* \\[c\\](d) \\<e\\> \\`f\\` \\|g\\|");
  assert.equal(escapeMarkdownText("第一行\n第二行\r\n\r\n第三行\u0000"), "第一行  \n第二行  \n第三行");
  assert.equal(escapeMarkdownText(""), "");
  assert.equal(escapeMarkdownHeading("# 不是标题"), "\\# 不是标题");
  assert.equal(escapeMarkdownHeading("> 引用"), "\\> 引用");
  assert.equal(escapeMarkdownHeading("- 列表"), "\\- 列表");
  assert.equal(escapeMarkdownHeading("![](x)"), "\\!\\[\\](x)");
  assert.equal(escapeMarkdownHeading("2026 年"), "2026 年", "行首数字不转义");
  assert.equal(escapeMarkdownHeading("多行\n标题"), "多行 标题");
  const long = escapeMarkdownText("x".repeat(5000));
  assert.equal(long.length, 4001);
  assert.ok(long.endsWith("…"));
  // 用户可控文本不会成为裸 HTML 或链接
  assert.ok(!escapeMarkdownText('<script>alert(1)</script> https://evil.example').includes("<script>"));
});

test("代码片段：反引号按 Markdown 规则用更长的围栏包裹", () => {
  assert.equal(codeSpan("ku_1"), "`ku_1`");
  assert.equal(codeSpan("a`b"), "``a`b``");
  assert.equal(codeSpan("``"), "``` `` ```", "三反引号围栏包住两反引号，两侧补空格");
  assert.equal(codeSpan(""), "");
  assert.equal(codeSpan("ku\u0001_2"), "`ku_2`");
});

test("Markdown 结构：标题、状态、概览、发现（含置信度与证据）、脉络（事件顺序与关系）、引用证据、局限", () => {
  const md = reportToMarkdown(summary, { notes: ["分享时只保留前 12 条事件"], generatedAt: "2026-07-01T00:00:00Z", footer: "由 FinTrace 生成" });
  const lines = md.split("\n");
  const heading = (prefix: string) => lines.findIndex((line) => line.startsWith(prefix));
  assert.ok(md.startsWith(`# ${summary.goal}\n`), "首行是调查目标作为标题");
  const sections = ["## 调查概览", `## 关键发现（${summary.findings.length}）`, `## 事件脉络（${summary.event_threads.length}）`, "## 引用证据", "## 局限与说明"];
  let last = -1;
  for (const section of sections) {
    const at = heading(section);
    assert.ok(at > last, `章节顺序：${section}`);
    last = at;
  }
  assert.ok(md.includes("> 快照生成时间：2026-07-01T00:00:00Z"));
  assert.ok(md.includes("- 可用发现：") && md.includes(`- 可用发现：${summary.findings.length}`));
  assert.ok(md.includes(`- 事件脉络：${summary.event_threads.length}（`), "脉络数与事件总数");
  assert.ok(md.includes(`调查范围：${summary.seed_entities.join("、")}`));
  // 发现：编号、类别、置信度、证据 KU
  const first = summary.findings[0];
  assert.ok(lines.includes(`### 1. ${first.statement.replace(/\n/g, " ")}`), "发现标题为转义后的陈述");
  assert.ok(md.includes("- 类别："));
  assert.ok(md.includes("· 置信度："));
  assert.ok(md.includes(`- 证据 KU：${first.evidence.map(codeSpan).join("、")}`));
  // 脉络：时间跨度、事件顺序（日期 / 实体 / 类型 / KU）、关系行引用事件序号
  assert.ok(md.includes("- 时间跨度："));
  assert.ok(md.includes("事件顺序："));
  assert.ok(/^\d+\. \d{4}\/\d{2}\/\d{2} /m.test(md), "事件行以序号与日期开头");
  assert.ok(/^- 事件 \d+ → 事件 \d+ /m.test(md), "关系按事件序号表达");
  // 引用证据：只列实际引用的 KU，含来源链接时只保留安全 URL
  const kuInEvidence = heading("## 引用证据");
  const kuInLimit = heading("## 局限与说明");
  const evidenceSection = lines.slice(kuInEvidence, kuInLimit).join("\n");
  for (const finding of summary.findings) for (const ku of finding.evidence) assert.ok(evidenceSection.includes(codeSpan(ku)), `引用证据包含 ${ku}`);
  assert.ok(md.includes("模型置信度不是事实正确概率。"), "局限固定说明");
  assert.ok(md.includes("- 分享时只保留前 12 条事件"), "投影说明并入局限");
  assert.ok(md.trimEnd().endsWith("由 FinTrace 生成"), "页脚在最后");
  assert.ok(!md.includes("tool_use_id") && !md.includes("/api/") && !md.includes("Bearer"), "不携带运行信息或凭据");
  assert.ok(!/\n{3,}/.test(md), "没有连续空行");
});

test("回退：空摘要、缺字段、无证据记录也能生成完整骨架；可选段落缺省时不出现", () => {
  const bare = { goal: "只有目标", seed_entities: [], findings: [], event_threads: [], stats: undefined, reliability_note: undefined } as unknown as ExplorationSummary;
  const md = reportToMarkdown(bare);
  for (const text of ["# 只有目标", "## 调查概览", "- 调查步骤：0", "## 关键发现（0）", "本次摘要没有可用发现。", "## 事件脉络（0）", "没有可展示的事件脉络。", "## 引用证据（0）", "摘要未保存证据正文。", "## 局限与说明"]) {
    assert.ok(md.includes(text), text);
  }
  assert.ok(!md.includes("快照生成时间"), "未提供生成时间时不出现");
  assert.ok(!md.includes("调查范围："), "没有初始实体时不出现");
  const untrusted = { ...bare, goal: "<img src=x onerror=alert(1)> [点我](https://evil.example)" } as ExplorationSummary;
  const md2 = reportToMarkdown(untrusted);
  assert.ok(md2.startsWith("# \\<img src=x onerror=alert(1)\\> \\[点我\\](https://evil.example)"), "标题中的 HTML 与链接语法被转义为纯文本");
});

test("复制到剪贴板：非浏览器或非安全上下文返回 unavailable；成功 / 失败分别返回 copied / failed", async () => {
  // Node 24 自带只读 navigator（无 clipboard），等价于"非安全上下文 / 无剪贴板"
  assert.equal(await copyToClipboard("x"), "unavailable", "没有 navigator.clipboard 或非安全上下文");
  const navDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const winDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const set = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const restore = (name: string, descriptor: PropertyDescriptor | undefined) => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete (globalThis as Record<string, unknown>)[name];
  };
  try {
    set("window", { isSecureContext: true });
    set("navigator", { clipboard: { writeText: async (text: string) => { assert.equal(text, "hello"); } } });
    assert.equal(await copyToClipboard("hello"), "copied");
    set("navigator", { clipboard: { writeText: async () => { throw new Error("denied"); } } });
    assert.equal(await copyToClipboard("hello"), "failed");
    set("window", { isSecureContext: false });
    assert.equal(await copyToClipboard("hello"), "unavailable", "非安全上下文不尝试");
  } finally {
    restore("window", winDescriptor);
    restore("navigator", navDescriptor);
  }
});
