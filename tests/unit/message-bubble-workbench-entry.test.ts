// MessageBubble 工作台入口回归（服务端渲染，无 DOM）
// 运行: npx tsx tests/unit/message-bubble-workbench-entry.test.ts
// 背景: v2.0.0 的 MessageBubble 在「助手消息混合内容块」分支漏传 onOpenResearch，
//       历史会话（含首页 Demo）的结果卡片没有「打开调查工作台」入口，线上看起来和旧版一样。

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatMessage, ExplorationSummary } from "../../web/src/types.ts";

const ENTRY_TEXT = "打开调查工作台";

// 复用真实历史结果作为 tool_result 内容（含 findings 与 event_threads）
const historical = JSON.parse(readFileSync(new URL("../e2e/output/scenario-3-multi-hop.json", import.meta.url), "utf8"));
function summaryJson(findings: unknown, eventThreads: unknown): string {
  return JSON.stringify({
    goal: historical.goal,
    seed_entities: historical.seed_entities,
    findings,
    event_threads: eventThreads,
    reliability_note: historical.result.exploration_meta.reliability_note,
    stats: {
      ...historical.result.exploration_meta.stats,
      completion_reason: historical.result.exploration_meta.completion_reason,
    },
  });
}
const resultWithContent = summaryJson(historical.result.findings, historical.result.event_threads);
const resultWithoutContent = summaryJson([], []);

// 根目录测试没有 web 的 jsx 配置：用 esbuild 按 react-jsx 把组件打成 ESM 临时文件。
// bare import 全部 external，复用根 node_modules 里的同一个 React 实例，hooks 才能跨 react-dom 工作。
type MessageBubbleModule = {
  MessageBubble: (props: { message: ChatMessage; onOpenResearch?: (summary: ExplorationSummary) => void }) => unknown;
};
let loader: Promise<MessageBubbleModule> | null = null;

test("行情消息回放保留快照、涨跌与歧义候选，不显示图谱工作台", async () => {
  const html = await renderHtml(userToolResultMessage(JSON.stringify({
    kind: "market", degraded: true,
    quotes: [{ name: "腾讯控股", secid: "116.00700", price: 310, change: -2, change_pct: -0.64,
      market_time: "15:55", source: "mock", stale: true, as_of: "15:56" }],
    unresolved: [{ symbol: "000001", reason: "ambiguous", candidates: [
      { name: "平安银行", secid: "0.000001" }, { name: "上证指数", secid: "1.000001" },
    ] }],
  })), true);
  for (const value of ["行情已降级", "旧快照", "15:55", "15:56", "mock", "310.00", "-0.64%", "text-green-700",
    "平安银行", "上证指数", "1.000001", "0.000001", "请确认"]) assert.ok(html.includes(value), value);
  assert.doesNotMatch(html, /调查工作台|未发现相关线索/);
});

test("行情日线卡片展示上游 warning 提示条并按纯文本转义", async () => {
  const html = await renderHtml(userToolResultMessage(JSON.stringify({
    kind: "market",
    tool: "get_stock_history",
    name: "比亚迪",
    secid: "0.002594",
    source: "mock",
    warning: "区间内存在除权除息 <script>alert(1)</script> 请留意复权口径",
    range: { start: "2025-01-02", end: "2025-01-20", first: 200, last: 220, change: 20, change_pct: 10 },
  })), false);
  assert.match(html, /role="alert"/);
  assert.ok(html.includes("区间内存在除权除息"));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(!html.includes("<script>alert(1)</script>"));
});
function loadMessageBubble(): Promise<MessageBubbleModule> {
  loader ??= (async () => {
    const outDir = resolve("node_modules/.cache/fin-trace-tests");
    mkdirSync(outDir, { recursive: true });
    const result = await build({
      entryPoints: ["web/src/components/MessageBubble.tsx"],
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      jsx: "automatic",
      logLevel: "silent",
      // #74 起结果卡的实体链接等子组件带样式文件；服务端渲染只断言标记，样式导入置空
      loader: { ".css": "empty" },
      plugins: [{
        name: "externalize-bare-imports",
        setup(builder) {
          builder.onResolve({ filter: /^[^./]/ }, (args) => ({ path: args.path, external: true }));
        },
      }],
    });
    const outFile = resolve(outDir, "message-bubble.mjs");
    writeFileSync(outFile, result.outputFiles[0].text, "utf8");
    return (await import(pathToFileURL(outFile).href)) as MessageBubbleModule;
  })();
  return loader;
}

function assistantMixedMessage(toolResult: string): ChatMessage {
  // 线上历史会话与首页 Demo 的实际结构：一条助手消息里混合 text + tool_use + tool_result
  return {
    role: "assistant",
    created_at: "2026-06-24T00:00:00Z",
    content: [
      { type: "text", text: "先探索核心事件脉络。" },
      { type: "tool_use", id: "toolu_1", name: "graph_explore", input: { goal: historical.goal } },
      { type: "tool_result", tool_use_id: "toolu_1", content: toolResult },
    ],
  };
}

function userToolResultMessage(toolResult: string): ChatMessage {
  return {
    role: "user",
    created_at: "2026-06-24T00:00:00Z",
    content: [{ type: "tool_result", tool_use_id: "toolu_1", content: toolResult }],
  };
}

async function renderHtml(message: ChatMessage, withEntry: boolean): Promise<string> {
  const { MessageBubble } = await loadMessageBubble();
  return renderToStaticMarkup(createElement(MessageBubble, {
    message,
    ...(withEntry ? { onOpenResearch: () => {} } : {}),
  }));
}

test("助手消息混合 text + tool_use + tool_result 时，结果卡片带工作台入口", async () => {
  const html = await renderHtml(assistantMixedMessage(resultWithContent), true);
  assert.match(html, /rounded-bl-md p-4 space-y-3/); // 结果卡片本身已渲染（标题文案随可靠性备注变化，不绑定）
  assert.match(html, new RegExp(ENTRY_TEXT));
});

test("混合内容块不传 onOpenResearch 时不显示入口（条件渲染未被破坏）", async () => {
  const html = await renderHtml(assistantMixedMessage(resultWithContent), false);
  assert.doesNotMatch(html, new RegExp(ENTRY_TEXT));
});

test("混合内容块里没有 findings 与 event_threads 时不显示入口（hasContent 门槛保留）", async () => {
  const html = await renderHtml(assistantMixedMessage(resultWithoutContent), true);
  assert.doesNotMatch(html, new RegExp(ENTRY_TEXT));
});

test("user 消息只含 tool_result 的旧路径仍带入口（不回归）", async () => {
  const html = await renderHtml(userToolResultMessage(resultWithContent), true);
  assert.match(html, new RegExp(ENTRY_TEXT));
});
