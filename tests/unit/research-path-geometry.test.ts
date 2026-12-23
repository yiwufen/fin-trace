// 事件关系路径几何布局单测（纯函数，无 DOM）
// 运行: npx tsx tests/unit/research-path-geometry.test.ts
// 覆盖: 4 节点链、分叉、多入边、无关系节点、循环 fallback、无效索引、跨列长边

import { strict as assert } from "node:assert";
import {
  PATH_LAYOUT,
  edgePathD,
  estimateLabelTextWidth,
  layoutResearchPath,
} from "../../web/src/research/pathGeometry.js";
import type { PathGeometry } from "../../web/src/research/pathGeometry.js";
import type { ResearchPath, ResearchPathEdge, ResearchPathNode } from "../../web/src/research/model.js";

type RelationType = ResearchPathEdge["type"];
type EdgeSpec = [from: number, to: number, type?: RelationType];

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

function makePath(nodeCount: number, edgeSpecs: EdgeSpec[], extraNodes = 0): ResearchPath {
  const nodes: ResearchPathNode[] = [];
  for (let i = 0; i < nodeCount + extraNodes; i++) {
    nodes.push({
      id: `thread:event:${i}:KU-${i}`,
      index: i,
      event: {
        ku_id: `KU-${i}`,
        entity: `实体${i + 1}`,
        event_type: `类型${i + 1}`,
        timestamp: `2024-01-0${(i % 9) + 1}`,
        description: `事件 ${i + 1} 的描述`,
      },
    });
  }
  return {
    id: "thread",
    title: "测试路径",
    summary: "",
    narrative: "",
    confidence: "medium",
    time_span: { earliest: "2024-01-01", latest: "2024-01-31" },
    source_finding_ids: [],
    nodes,
    edges: edgeSpecs.map(([from_idx, to_idx, type = "temporal"], index) => ({
      id: `thread:relation:${index}`,
      index,
      from_idx,
      to_idx,
      type,
      reasoning: "模型给出的关系理由",
    })),
  };
}

function nodeById(geometry: PathGeometry, index: number) {
  const node = geometry.nodes.find((item) => item.index === index);
  assert.ok(node, `缺少节点 ${index} 的布局`);
  return node!;
}

function assertNoOverlap(geometry: PathGeometry, label: string): void {
  for (let i = 0; i < geometry.nodes.length; i++) {
    for (let j = i + 1; j < geometry.nodes.length; j++) {
      const a = geometry.nodes[i];
      const b = geometry.nodes[j];
      const overlapX = a.x < b.x + b.width && b.x < a.x + a.width;
      const overlapY = a.y < b.y + b.height && b.y < a.y + a.height;
      assert.ok(!(overlapX && overlapY), `${label}: 节点 ${a.index} 与 ${b.index} 重叠`);
    }
  }
}

function assertLabelInsideCanvas(geometry: PathGeometry, label: string): void {
  for (const edge of geometry.edges) {
    const left = edge.label.x - edge.labelWidth / 2;
    const right = edge.label.x + edge.labelWidth / 2;
    const top = edge.label.y - edge.labelHeight / 2;
    const bottom = edge.label.y + edge.labelHeight / 2;
    assert.ok(left >= 0 && right <= geometry.width, `${label}: 关系 ${edge.index} 标签横向越出画布`);
    assert.ok(top >= 0 && bottom <= geometry.height, `${label}: 关系 ${edge.index} 标签纵向越出画布`);
  }
}

// ─── 4 节点链 ───

await test("4 节点链：x 严格递增、同一行、关系从左到右且落在节点边框", () => {
  const geometry = layoutResearchPath(makePath(4, [[0, 1], [1, 2], [2, 3]]));
  const xs = [0, 1, 2, 3].map((i) => nodeById(geometry, i).x);
  for (let i = 1; i < xs.length; i++) {
    assert.ok(xs[i] > xs[i - 1], `x[${i}] 应大于 x[${i - 1}]`);
  }
  assert.equal(new Set([0, 1, 2, 3].map((i) => nodeById(geometry, i).y)).size, 1, "链上节点应在同一行");
  assert.equal(geometry.columns, 4);
  assert.equal(geometry.edges.length, 3);
  geometry.edges.forEach((edge, i) => {
    assert.equal(edge.route, "forward");
    assert.equal(edge.fromIndex, i);
    assert.equal(edge.toIndex, i + 1);
    const from = nodeById(geometry, edge.fromIndex);
    const to = nodeById(geometry, edge.toIndex);
    assert.equal(edge.start.x, from.x + from.width, "起点应在来源节点右边框");
    assert.equal(edge.end.x, to.x, "终点应在目标节点左边框");
    assert.ok(edge.label.x > from.x + from.width && edge.label.x < to.x, "标签中心应在两列之间");
    assert.ok(edge.label.x - edge.labelWidth / 2 >= from.x + from.width - 1, "标签不压住来源节点");
    assert.ok(edge.label.x + edge.labelWidth / 2 <= to.x + 1, "标签不压住目标节点");
    assert.match(edgePathD(edge), /^M [\d.]+ [\d.]+ C /);
  });
  assert.ok(geometry.width <= 800, `4 节点链宽度 ${geometry.width} 应不超过 800`);
  assert.ok(geometry.height >= PATH_LAYOUT.nodeHeight + PATH_LAYOUT.padding * 2);
  assertLabelInsideCanvas(geometry, "4 节点链");
});

// ─── 分叉 ───

await test("分叉：子节点同列、纵向不重叠，父节点在左侧", () => {
  const geometry = layoutResearchPath(makePath(3, [[0, 1, "causal"], [0, 2, "contradiction"]]));
  const parent = nodeById(geometry, 0);
  const a = nodeById(geometry, 1);
  const b = nodeById(geometry, 2);
  assert.equal(a.x, b.x, "分叉子节点应同列");
  assert.ok(a.x > parent.x + parent.width, "子节点应在父节点右侧");
  assert.ok(Math.abs(a.y - b.y) >= a.height, "分叉节点纵向应有间隔");
  assert.equal(geometry.columns, 2);
  assert.ok(geometry.edges.every((edge) => edge.route === "forward"));
  assertNoOverlap(geometry, "分叉");
  assertLabelInsideCanvas(geometry, "分叉");

  const three = layoutResearchPath(makePath(4, [[0, 1], [0, 2], [0, 3]]));
  assert.equal(new Set([1, 2, 3].map((i) => nodeById(three, i).x)).size, 1, "三分叉应同列");
  assertNoOverlap(three, "三分叉");
  assert.equal(three.columns, 2);
  const startYs = new Set(three.edges.map((edge) => edge.start.y));
  assert.equal(startYs.size, 3, "三条出边端口应错开");
});

// ─── 多入边 / 菱形 ───

await test("多入边：汇聚节点位于全部来源之后，入边端口错开", () => {
  const geometry = layoutResearchPath(makePath(3, [[0, 2], [1, 2]]));
  const target = nodeById(geometry, 2);
  assert.equal(nodeById(geometry, 0).x, nodeById(geometry, 1).x, "来源节点应同列");
  assert.ok(target.x > nodeById(geometry, 0).x);
  assert.ok(target.x > nodeById(geometry, 1).x);
  const endYs = geometry.edges.map((edge) => edge.end.y);
  assert.notEqual(endYs[0], endYs[1], "两条入边在目标左侧的端口应错开");
  assertNoOverlap(geometry, "多入边");
});

await test("菱形（分叉后汇聚）：3 列内收敛且无重叠", () => {
  const geometry = layoutResearchPath(makePath(4, [[0, 1], [0, 2], [1, 3], [2, 3]]));
  assert.equal(geometry.columns, 3);
  assert.equal(nodeById(geometry, 1).x, nodeById(geometry, 2).x);
  const expected = PATH_LAYOUT.padding + 2 * (PATH_LAYOUT.nodeWidth + PATH_LAYOUT.columnGap);
  assert.equal(nodeById(geometry, 3).x, expected, "汇聚节点应在第 3 列");
  assertNoOverlap(geometry, "菱形");
  assertLabelInsideCanvas(geometry, "菱形");
});

// ─── 无关系节点 ───

await test("无关系节点：有坐标、标记 isolated、排在连通图之后", () => {
  const geometry = layoutResearchPath(makePath(2, [[0, 1]], 1));
  const iso = nodeById(geometry, 2);
  assert.equal(iso.isolated, true);
  assert.ok(Number.isFinite(iso.x) && Number.isFinite(iso.y));
  assert.ok(iso.x > nodeById(geometry, 1).x + PATH_LAYOUT.nodeWidth, "孤立节点应在连通图右侧");
  assert.ok(iso.x - (nodeById(geometry, 1).x + PATH_LAYOUT.nodeWidth) > PATH_LAYOUT.columnGap, "孤立节点应留出额外间距");
  assert.ok(geometry.nodes.filter((node) => node.index !== 2).every((node) => node.isolated === false));
  assertNoOverlap(geometry, "孤立节点");

  const allIsolated = layoutResearchPath(makePath(5, []));
  assert.equal(allIsolated.nodes.length, 5);
  assert.ok(allIsolated.nodes.every((node) => node.isolated));
  assert.equal(allIsolated.edges.length, 0);
  assertNoOverlap(allIsolated, "全部孤立");
  assert.ok(allIsolated.width > 0 && allIsolated.height > 0);
});

// ─── 循环 ───

await test("循环输入：回边以弧线 fallback，布局终止且结果确定", () => {
  const cycle = makePath(3, [[0, 1], [1, 2], [2, 0]]);
  const first = layoutResearchPath(cycle);
  const second = layoutResearchPath(cycle);
  assert.deepEqual(first, second, "同一输入两次布局应完全一致");
  assert.deepEqual(first.edges.map((edge) => edge.route).sort(), ["back", "forward", "forward"]);
  const back = first.edges.find((edge) => edge.route === "back")!;
  assert.equal(back.fromIndex, 2);
  assert.equal(back.toIndex, 0);
  assert.ok(back.label.y < Math.min(nodeById(first, 0).y, nodeById(first, 2).y), "回边标签应在节点上方");
  assertLabelInsideCanvas(first, "3 循环");
  assertNoOverlap(first, "3 循环");

  const pair = layoutResearchPath(makePath(2, [[0, 1], [1, 0]]));
  assert.deepEqual(pair.edges.map((edge) => edge.route).sort(), ["back", "forward"]);
  assertNoOverlap(pair, "2 循环");
  assertLabelInsideCanvas(pair, "2 循环");

  const selfLoop = layoutResearchPath(makePath(2, [[0, 0], [0, 1]]));
  assert.equal(selfLoop.edges[0].route, "self");
  assert.ok(selfLoop.edges[0].label.x > nodeById(selfLoop, 0).x + PATH_LAYOUT.nodeWidth, "自环标签应在节点右侧");
  assertLabelInsideCanvas(selfLoop, "自环");
});

await test("循环 + 分叉 + 跨列长边混合：全部节点有布局、不重叠、标签在画布内", () => {
  const geometry = layoutResearchPath(makePath(5, [[0, 1], [1, 2], [2, 0], [0, 3], [3, 4], [4, 1]]));
  assert.equal(geometry.nodes.length, 5);
  assert.equal(geometry.edges.length, 6);
  assert.ok(geometry.nodes.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y)));
  assert.ok(geometry.edges.some((edge) => edge.route === "back"));
  assert.ok(geometry.edges.some((edge) => edge.route === "forward" && Math.abs(nodeById(geometry, edge.toIndex).column - nodeById(geometry, edge.fromIndex).column) >= 2));
  assertNoOverlap(geometry, "混合循环");
  assertLabelInsideCanvas(geometry, "混合循环");
});

// ─── 无效索引 / 并行边 / 边界 ───

await test("无效索引的关系被忽略且不影响布局", () => {
  const path = makePath(3, [[0, 1]]);
  path.edges.push({ id: "bad:1", index: 7, from_idx: 99, to_idx: 0, type: "causal", reasoning: "越界" });
  path.edges.push({ id: "bad:2", index: 8, from_idx: 0, to_idx: -1, type: "causal", reasoning: "负索引" });
  const geometry = layoutResearchPath(path);
  assert.deepEqual(geometry.edges.map((edge) => edge.index), [0]);
  assert.equal(geometry.nodes.length, 3);
  assertNoOverlap(geometry, "无效索引");
});

await test("并行关系：同一对节点多条边时曲线与标签错开", () => {
  const geometry = layoutResearchPath(makePath(2, [[0, 1, "causal"], [0, 1, "contradiction"]]));
  assert.equal(geometry.edges.length, 2);
  assert.notEqual(geometry.edges[0].start.y, geometry.edges[1].start.y, "出边端口应错开");
  assert.notEqual(geometry.edges[0].label.y, geometry.edges[1].label.y, "标签应错开");
  assertLabelInsideCanvas(geometry, "并行关系");
});

await test("空路径与单节点返回有效画布", () => {
  const empty = layoutResearchPath(makePath(0, []));
  assert.equal(empty.nodes.length, 0);
  assert.equal(empty.edges.length, 0);
  assert.ok(empty.width > 0 && empty.height > 0);
  const single = layoutResearchPath(makePath(1, []));
  assert.equal(single.nodes.length, 1);
  assert.equal(single.nodes[0].isolated, true);
  assert.equal(single.columns, 1);
});

await test("标签宽度估算与路径字符串", () => {
  assert.ok(estimateLabelTextWidth("因果推断") >= 4 * PATH_LAYOUT.labelFontSize);
  assert.ok(estimateLabelTextWidth("AB") < estimateLabelTextWidth("因果"));
  const geometry = layoutResearchPath(makePath(2, [[0, 1]]));
  assert.match(edgePathD(geometry.edges[0]), /^M 158 [\d.]+ C /);
});

await test("跨列长边的标签不落在任何节点矩形内", () => {
  const geometry = layoutResearchPath(makePath(4, [[0, 1], [1, 2], [0, 2], [2, 3]]));
  const long = geometry.edges.find((edge) => edge.route === "forward" && nodeById(geometry, edge.toIndex).column - nodeById(geometry, edge.fromIndex).column >= 2);
  assert.ok(long, "应存在跨列长边");
  for (const node of geometry.nodes) {
    const inside = long.label.x > node.x && long.label.x < node.x + node.width && long.label.y > node.y && long.label.y < node.y + node.height;
    assert.ok(!inside, `长边标签 (${long.label.x}, ${long.label.y}) 落在节点 ${node.index} 内`);
  }
  assertNoOverlap(geometry, "跨列长边");
  assertLabelInsideCanvas(geometry, "跨列长边");
});

await test("跨列长边只在需要的一侧预留留白，画布高度不膨胀", () => {
  const geometry = layoutResearchPath(makePath(4, [[0, 1], [1, 2], [0, 2], [2, 3]]));
  const expected = PATH_LAYOUT.padding * 2 + PATH_LAYOUT.nodeHeight + PATH_LAYOUT.longEdgeMargin;
  assert.equal(geometry.height, expected, "单行长边只应在一侧预留 longEdgeMargin");
  const row = geometry.nodes[0].y;
  const long = geometry.edges.find((edge) => edge.fromIndex === 0 && edge.toIndex === 2)!;
  const above = long.label.y < row;
  const below = long.label.y > row + PATH_LAYOUT.nodeHeight;
  assert.ok(above !== below, "长边标签应位于行的上方或下方其一");
  assert.ok(geometry.nodes.every((node) => node.y === row), "单行布局节点 y 应一致");
});

console.log(`\nresearch-path-geometry: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
}
