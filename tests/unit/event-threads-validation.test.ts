// Event Thread 校验（validateThreads）单元测试 — 下标重排 + 归档回填
// 运行: npx tsx tests/unit/event-threads-validation.test.ts
// 退出码 0 = 全部通过；非 0 = 存在失败。
//
// 背景: FINALIZE LLM 输出的 thread_events / relationships 经 validateThreads 剔除
// 无效 KU 与流式快照后，关系下标必须随事件重排；事件字段以 raw_event_archive 为准，
// 保证工作台路径箭头与证据面板指向同一份原文。

import { strict as assert } from "node:assert";
import type { EventThread, RawEvent, ThreadEvent, ThreadRelation } from "../../src/agent/state.js";
import { appendReliabilityNote, mergeThreadWarnings, validateThreads } from "../../src/agent/threads.js";

const failures: string[] = [];
let passed = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ─── 测试数据 ───

function archiveEvent(ku_id: string, overrides: Partial<RawEvent> = {}): RawEvent {
  return {
    ku_id,
    entity: `${ku_id}-entity`,
    event_type: "sanction",
    timestamp: "2024-01-01",
    description: `${ku_id} 归档原文`,
    source_step: 1,
    event_data_type: "structural_fact",
    ...overrides,
  };
}

function threadEvent(ku_id: string, overrides: Partial<ThreadEvent> = {}): ThreadEvent {
  // 模拟 LLM 复述：字段与归档不同
  return {
    ku_id,
    entity: `${ku_id}-llm-entity`,
    event_type: "llm-type",
    timestamp: "2000-01-01",
    description: `${ku_id} LLM 复述`,
    ...overrides,
  };
}

function relation(
  from_idx: number,
  to_idx: number,
  type: ThreadRelation["type"] = "causal",
): ThreadRelation {
  return { from_idx, to_idx, type, reasoning: `${from_idx}→${to_idx}` };
}

function thread(overrides: Partial<EventThread> = {}): EventThread {
  return {
    id: "thread_1",
    title: "测试脉络",
    summary: "摘要",
    narrative: "叙事",
    thread_events: [],
    relationships: [],
    time_span: { earliest: "2024-01", latest: "2024-06" },
    confidence: "medium",
    source_finding_ids: [],
    ...overrides,
  };
}

// 归档: ku_1 ~ ku_5 为事实事件，ku_snap 为流式快照；ku_bad 不存在
const ARCHIVE: RawEvent[] = [
  archiveEvent("ku_1"),
  archiveEvent("ku_2"),
  archiveEvent("ku_3"),
  archiveEvent("ku_4"),
  archiveEvent("ku_5"),
  archiveEvent("ku_snap", { event_data_type: "streaming_snapshot" }),
];

const edges = (t: EventThread) => t.relationships.map((r) => [r.from_idx, r.to_idx]);
const kuIds = (t: EventThread) => t.thread_events.map((e) => e.ku_id);

// ─── 下标重排 ───

await test("中间事件被剔除后关系下标重排，引用它的边删除", () => {
  const input = thread({
    thread_events: [
      threadEvent("ku_1"),
      threadEvent("ku_bad"),
      threadEvent("ku_3"),
      threadEvent("ku_4"),
      threadEvent("ku_5"),
    ],
    relationships: [relation(0, 1), relation(0, 2), relation(2, 3), relation(3, 4), relation(4, 1)],
  });

  const { threads, warnings } = validateThreads([input], ARCHIVE);

  assert.equal(threads.length, 1);
  const result = threads[0];
  assert.deepEqual(kuIds(result), ["ku_1", "ku_3", "ku_4", "ku_5"]);
  // 旧下标 0→2、2→3、3→4 重排为 0→1、1→2、2→3；引用旧下标 1 的两条边删除
  assert.deepEqual(edges(result), [[0, 1], [1, 2], [2, 3]]);
  assert.deepEqual(result.relationships.map((r) => r.reasoning), ["0→2", "2→3", "3→4"]);
  assert.ok(warnings.some((w) => w.includes("ku_bad") && w.includes("hallucination")));
  assert.ok(warnings.some((w) => w.includes("2 条关系边")));
});

await test("引用被删除事件的边删除，不改指向其他事件", () => {
  const input = thread({
    thread_events: [threadEvent("ku_1"), threadEvent("ku_bad"), threadEvent("ku_3"), threadEvent("ku_4")],
    relationships: [
      relation(0, 1),
      relation(1, 2),
      relation(0, 2),
      relation(2, 3),
      relation(3, 0, "temporal"),
    ],
  });

  const { threads } = validateThreads([input], ARCHIVE);
  const result = threads[0];

  assert.deepEqual(
    result.relationships.map((r) => [r.from_idx, r.to_idx, r.type]),
    [[0, 1, "causal"], [1, 2, "causal"], [2, 0, "temporal"]],
  );
  // 每条边的两端都落在保留事件内
  for (const rel of result.relationships) {
    assert.ok(rel.from_idx >= 0 && rel.from_idx < result.thread_events.length);
    assert.ok(rel.to_idx >= 0 && rel.to_idx < result.thread_events.length);
  }
});

await test("所有关系边都引用被删除事件时 relationships 为空，Thread 仍保留", () => {
  const input = thread({
    thread_events: [threadEvent("ku_1"), threadEvent("ku_bad"), threadEvent("ku_3"), threadEvent("ku_4")],
    relationships: [relation(0, 1), relation(1, 2), relation(1, 3)],
  });

  const { threads, warnings } = validateThreads([input], ARCHIVE);

  assert.equal(threads.length, 1);
  assert.deepEqual(threads[0].relationships, []);
  assert.equal(threads[0].thread_events.length, 3);
  assert.ok(warnings.some((w) => w.includes("3 条关系边")));
});

// ─── 事件剔除 ───

await test("无效 KU 剔除：剩余 ≥3 保留 Thread，<3 丢弃整条", () => {
  const kept = thread({
    thread_events: [
      threadEvent("ku_bad"),
      threadEvent("ku_1"),
      threadEvent("ku_2"),
      threadEvent("ku_3"),
    ],
    relationships: [relation(0, 1)],
  });
  const dropped = thread({
    id: "thread_2",
    title: "不足三条",
    thread_events: [threadEvent("ku_1"), threadEvent("ku_bad"), threadEvent("ku_2")],
    relationships: [relation(0, 1), relation(1, 2)],
  });

  const { threads, warnings } = validateThreads([kept, dropped], ARCHIVE);

  assert.deepEqual(threads.map((t) => t.id), ["thread_1"]);
  assert.deepEqual(kuIds(threads[0]), ["ku_1", "ku_2", "ku_3"]);
  assert.deepEqual(threads[0].relationships, []);
  assert.ok(warnings.some((w) => w.includes("ku_bad") && w.includes("hallucination")));
  assert.ok(
    warnings.some((w) => w.includes("不足三条") && w.includes("只剩 2 个事件") && w.includes("丢弃")),
  );
});

await test("流式快照剔除且关系随之重排", () => {
  const input = thread({
    thread_events: [threadEvent("ku_1"), threadEvent("ku_snap"), threadEvent("ku_3"), threadEvent("ku_4")],
    relationships: [relation(0, 1), relation(1, 2), relation(2, 3)],
  });

  const { threads, warnings } = validateThreads([input], ARCHIVE);
  const result = threads[0];

  assert.deepEqual(kuIds(result), ["ku_1", "ku_3", "ku_4"]);
  assert.deepEqual(edges(result), [[1, 2]]);
  assert.ok(warnings.some((w) => w.includes("流式快照") && w.includes("ku_snap")));
});

// ─── 归档回填 ───

await test("事件字段以归档为准（仅五个字段），时间线校验与 time_span 使用归档时间", () => {
  const archive: RawEvent[] = [
    archiveEvent("ku_1", { timestamp: "2024-03", entity: "甲公司", event_type: "sanction", description: "甲公司被制裁" }),
    archiveEvent("ku_2", { timestamp: "2024-01", entity: "乙公司", event_type: "supply_cut", description: "乙公司断供" }),
    archiveEvent("ku_3", { timestamp: "2024-02", entity: "丙公司", event_type: "investment", description: "丙公司增资" }),
  ];
  const input = thread({
    summary: "摘要保持不变",
    narrative: "叙事保持不变",
    confidence: "low",
    thread_events: [
      // LLM 复述的时间与归档相反，并夹带多余字段
      threadEvent("ku_1", { timestamp: "2024-01" }),
      threadEvent("ku_2", { timestamp: "2024-03" }),
      { ...threadEvent("ku_3"), extra_field: "应被丢弃" } as ThreadEvent,
    ],
    relationships: [relation(0, 1), relation(1, 2)],
    time_span: undefined as unknown as EventThread["time_span"],
  });

  const { threads, warnings } = validateThreads([input], archive);
  const result = threads[0];

  assert.deepEqual(result.thread_events[0], {
    ku_id: "ku_1",
    entity: "甲公司",
    event_type: "sanction",
    timestamp: "2024-03",
    description: "甲公司被制裁",
  });
  assert.deepEqual(Object.keys(result.thread_events[2]).sort(), [
    "description",
    "entity",
    "event_type",
    "ku_id",
    "timestamp",
  ]);
  for (const event of result.thread_events) {
    const source = archive.find((e) => e.ku_id === event.ku_id);
    assert.ok(source);
    assert.equal(event.entity, source.entity);
    assert.equal(event.event_type, source.event_type);
    assert.equal(event.timestamp, source.timestamp);
    assert.equal(event.description, source.description);
  }

  // time_span 缺失 → 按归档时间计算
  assert.deepEqual(result.time_span, { earliest: "2024-01", latest: "2024-03" });
  // 归档时间显示 ku_1(2024-03) 晚于 ku_2(2024-01) → 标注问题但保留
  assert.ok(warnings.some((w) => w.includes("因果顺序错误")));
  // 不以改写摘要 / 叙事 / 信心掩盖问题
  assert.equal(result.summary, "摘要保持不变");
  assert.equal(result.narrative, "叙事保持不变");
  assert.equal(result.confidence, "low");
  assert.equal(edges(result).length, 2);
});

await test("time_span 缺失时按可解析时间排序（季度格式）", () => {
  const archive: RawEvent[] = [
    archiveEvent("ku_1", { timestamp: "2024-Q2" }),
    archiveEvent("ku_2", { timestamp: "2024-Q1" }),
    archiveEvent("ku_3", { timestamp: "2024-03" }),
  ];
  const input = thread({
    thread_events: [threadEvent("ku_1"), threadEvent("ku_2"), threadEvent("ku_3")],
    time_span: undefined as unknown as EventThread["time_span"],
  });

  const { threads } = validateThreads([input], archive);

  // 字符串排序会把 "2024-03" 排在 "2024-Q1" 之前；按解析后时间 Q1(1 月) < 3 月 < Q2(4 月)
  assert.deepEqual(threads[0].time_span, { earliest: "2024-Q1", latest: "2024-Q2" });
});

await test("已有的 time_span / source_finding_ids 保留", () => {
  const time_span = { earliest: "2023-12", latest: "2024-02" };
  const source_finding_ids = ["finding_1", "finding_2"];
  const input = thread({
    thread_events: [threadEvent("ku_1"), threadEvent("ku_2"), threadEvent("ku_3")],
    time_span,
    source_finding_ids,
  });

  const { threads } = validateThreads([input], ARCHIVE);

  assert.deepEqual(threads[0].time_span, time_span);
  assert.deepEqual(threads[0].source_finding_ids, source_finding_ids);
});

// ─── 越界与畸形输入 ───

await test("越界 / 非法下标的关系边丢弃，不崩溃", () => {
  const input = thread({
    thread_events: [threadEvent("ku_1"), threadEvent("ku_2"), threadEvent("ku_3")],
    relationships: [
      relation(-1, 0), // 负数下标：旧实现会读取 events[-1] 并抛错
      relation(0, 99),
      relation(0, 3),
      { ...relation(0, 1), from_idx: Number.NaN },
      relation(0, 1.5),
      { from_idx: "0", to_idx: "1", type: "causal", reasoning: "字符串下标" } as unknown as ThreadRelation,
      null as unknown as ThreadRelation,
      relation(0, 2, "temporal"),
    ],
  });

  const { threads, warnings } = validateThreads([input], ARCHIVE);

  assert.equal(threads.length, 1);
  assert.deepEqual(threads[0].relationships.map((r) => [r.from_idx, r.to_idx, r.type]), [[0, 2, "temporal"]]);
  assert.ok(warnings.some((w) => w.includes("7 条关系边")));
});

await test("旧输入缺字段兼容：relationships / time_span / source_finding_ids 缺失可补齐", () => {
  const legacy = {
    id: "thread_legacy",
    title: "旧格式",
    summary: "旧摘要",
    narrative: "旧叙事",
    confidence: "low",
    thread_events: [{ ku_id: "ku_1" }, { ku_id: "ku_2" }, { ku_id: "ku_3" }],
  } as unknown as EventThread;

  const { threads, warnings } = validateThreads([legacy, null as unknown as EventThread], ARCHIVE);
  const result = threads[0];

  assert.equal(threads.length, 1);
  assert.deepEqual(result.relationships, []);
  assert.deepEqual(result.time_span, { earliest: "2024-01-01", latest: "2024-01-01" });
  assert.deepEqual(result.source_finding_ids, []);
  assert.deepEqual(result.thread_events.map((e) => e.description), [
    "ku_1 归档原文",
    "ku_2 归档原文",
    "ku_3 归档原文",
  ]);
  assert.equal(result.summary, "旧摘要");
  assert.equal(result.narrative, "旧叙事");
  assert.equal(result.confidence, "low");
  assert.ok(warnings.some((w) => w.includes("忽略非对象")));
});

await test("非法关系类型仍钳制为 entity_shared", () => {
  const input = thread({
    thread_events: [threadEvent("ku_1"), threadEvent("ku_2"), threadEvent("ku_3")],
    relationships: [
      relation(0, 1, "causal"),
      { ...relation(1, 2), type: "made_up" } as unknown as ThreadRelation,
    ],
  });

  const { threads, warnings } = validateThreads([input], ARCHIVE);

  assert.deepEqual(threads[0].relationships.map((r) => r.type), ["causal", "entity_shared"]);
  assert.ok(warnings.some((w) => w.includes("非法关系类型")));
});

// ─── 补充：归档含 null 元素、混合可解析时间戳 ───

await test("归档数组含 null 元素时跳过且不崩溃", () => {
  const dirtyArchive = [null, ...ARCHIVE] as unknown as RawEvent[];
  const input = thread({
    thread_events: [threadEvent("ku_1"), threadEvent("ku_2"), threadEvent("ku_3")],
    relationships: [relation(0, 1, "causal"), relation(1, 2, "temporal")],
  });

  const { threads } = validateThreads([input], dirtyArchive);

  assert.deepEqual(kuIds(threads[0]), ["ku_1", "ku_2", "ku_3"]);
  assert.deepEqual(edges(threads[0]), [[0, 1], [1, 2]]);
});

await test("time_span 只在可解析时间集合内取首尾", () => {
  const archive: RawEvent[] = [
    archiveEvent("ku_1", { timestamp: "2024-Q1" }),
    archiveEvent("ku_2", { timestamp: "2024-03" }),
    archiveEvent("ku_3", { timestamp: "待定" }),
  ];
  const input = thread({
    thread_events: [threadEvent("ku_1"), threadEvent("ku_2"), threadEvent("ku_3")],
    relationships: [relation(0, 1, "temporal"), relation(1, 2, "temporal")],
    time_span: undefined as unknown as EventThread["time_span"],
  });

  const { threads } = validateThreads([input], archive);

  assert.equal(threads[0].time_span.earliest, "2024-Q1");
  assert.equal(threads[0].time_span.latest, "2024-03");
});

await test("事件全为不可解析时间时回退字符串排序且不崩溃", () => {
  const archive: RawEvent[] = [
    archiveEvent("ku_1", { timestamp: "待定" }),
    archiveEvent("ku_2", { timestamp: "2024年春" }),
  ];
  const input = thread({
    thread_events: [threadEvent("ku_1"), threadEvent("ku_2")],
    relationships: [],
    time_span: undefined as unknown as EventThread["time_span"],
  });

  const { threads } = validateThreads([input], archive);

  // 不足 3 个事件会被丢弃，此处只验证不抛错
  assert.ok(Array.isArray(threads));
});

// ─── 补充：验证告警并入 reliability_note ───
// 回归背景：warnings 曾被调用方丢弃，关系边被删后路径仍以“完整脉络”呈现。

await test("告警去重后并入备注，已有备注用“；”连接", () => {
  const merged = mergeThreadWarnings("已有备注", [
    "边 0→3 已删除",
    "事件 ku_x 不在归档中",
    "边 0→3 已删除",
  ]);
  assert.equal(merged, "已有备注；边 0→3 已删除；事件 ku_x 不在归档中");
});

await test("告警超过 4 条时只保留前 4 条并提示总数", () => {
  assert.equal(mergeThreadWarnings(undefined, ["a", "b", "c", "d", "e", "f"]), "a；b；c；d 等 6 条");
});

await test("恰好 4 条时不带溢出提示", () => {
  assert.equal(mergeThreadWarnings(null, ["a", "b", "c", "d"]), "a；b；c；d");
});

await test("无告警时保持原备注", () => {
  assert.equal(mergeThreadWarnings("原备注", []), "原备注");
  assert.equal(mergeThreadWarnings(undefined, []), "");
});

await test("追加备注：无已有备注时直接返回新说明", () => {
  assert.equal(appendReliabilityNote(undefined, "新说明"), "新说明");
  assert.equal(appendReliabilityNote(null, "新说明"), "新说明");
  assert.equal(appendReliabilityNote("旧", "新"), "旧；新");
});

await test("真实校验产生的告警经合并后全部进入备注（端到端）", () => {
  const input = thread({
    thread_events: [threadEvent("ku_1"), threadEvent("ku_2"), threadEvent("ku_3")],
    relationships: [relation(0, 99)],
  });
  const { warnings } = validateThreads([input], ARCHIVE);
  assert.ok(warnings.length > 0, "越界关系应产生告警");
  const note = mergeThreadWarnings("", warnings);
  for (const w of Array.from(new Set(warnings)).slice(0, 4)) {
    assert.ok(note.includes(w), `备注缺少告警: ${w}`);
  }
});

// ─── 汇总 ───

if (failures.length > 0) {
  console.error(`\n✗ ${failures.length} 个测试失败:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`✓ 全部 ${passed} 个测试通过`);