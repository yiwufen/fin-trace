/**
 * 事件关系路径的纯几何布局（无 DOM 依赖）。
 *
 * 只使用 ResearchPath 中已校验的事件与关系，不推导新的业务边。
 * 流程：过滤无效索引 → DFS 标记回边（循环输入的确定 fallback：回边画成节点上方弧线）
 *      → 最长路径分层 → 重心法列内定序（固定轮次）→ 节点坐标、边端口与标签位置。
 * 所有循环都有固定上界，任意输入必然终止。
 */
import type { ResearchPath, ResearchPathEdge } from "./model";
import { RELATION_LABELS } from "./model";

export interface PathPoint {
  x: number;
  y: number;
}

export interface PathNodeGeometry {
  /** 对应 ResearchPathNode.index */
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  column: number;
  row: number;
  /** 没有任何有效关系连接的事件 */
  isolated: boolean;
}

/** forward：从左到右；back：回到更早的列（循环回边）；self：自环 */
export type PathEdgeRoute = "forward" | "back" | "self";

export interface PathEdgeGeometry {
  /** 对应 ResearchPathEdge.index */
  index: number;
  fromIndex: number;
  toIndex: number;
  type: ResearchPathEdge["type"];
  route: PathEdgeRoute;
  /** 箭头尾端，落在来源节点边框上 */
  start: PathPoint;
  /** 箭头尖端，落在目标节点边框上 */
  end: PathPoint;
  controlPoints: [PathPoint, PathPoint];
  /** 关系标签中心 */
  label: PathPoint;
  labelWidth: number;
  labelHeight: number;
}

export interface PathGeometry {
  width: number;
  height: number;
  columns: number;
  nodes: PathNodeGeometry[];
  edges: PathEdgeGeometry[];
}

/** 布局常量：4 节点链画布宽 768px，常见桌面中部列无需滚动。 */
export const PATH_LAYOUT = {
  nodeWidth: 148,
  nodeHeight: 96,
  columnGap: 52,
  rowGap: 28,
  padding: 10,
  /** 同一节点同侧多条边时的端口间距 */
  portGap: 12,
  /** 同一对节点多条关系时的曲线间距 */
  parallelGap: 14,
  /** 回边弧线高度，同一对节点多条回边时按 backArcStep 叠加 */
  backArcHeight: 48,
  backArcStep: 16,
  /** 存在跨列长边时上下预留的走廊空间 */
  longEdgeMargin: 30,
  selfLoopReach: 40,
  /** 孤立节点区与连通图之间的额外间距 */
  isolatedGap: 28,
  labelFontSize: 10.5,
  labelHeight: 18,
  labelPaddingX: 5,
} as const;

function isCjk(codePoint: number): boolean {
  return (
    (codePoint >= 0x2e80 && codePoint <= 0x9fff) ||
    (codePoint >= 0x3000 && codePoint <= 0x303f) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xff00 && codePoint <= 0xffef)
  );
}

/** 估算关系标签宽度：中日韩字符按 1em，其他按 0.56em，再加左右内边距。 */
export function estimateLabelTextWidth(text: string, fontSize: number = PATH_LAYOUT.labelFontSize): number {
  let width = 0;
  for (const char of text) {
    width += isCjk(char.codePointAt(0) ?? 0) ? fontSize : fontSize * 0.56;
  }
  return Math.ceil(width + PATH_LAYOUT.labelPaddingX * 2);
}

/** 三次贝塞尔曲线上的点，用于把标签放在曲线中点。 */
export function cubicPoint(p0: PathPoint, p1: PathPoint, p2: PathPoint, p3: PathPoint, t: number): PathPoint {
  const mt = 1 - t;
  const a = mt * mt * mt;
  const b = 3 * mt * mt * t;
  const c = 3 * mt * t * t;
  const d = t * t * t;
  return {
    x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
    y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
  };
}

/** 输出 SVG path 的 d 字符串（三次贝塞尔）。 */
export function edgePathD(edge: PathEdgeGeometry): string {
  const [c1, c2] = edge.controlPoints;
  const f = (value: number) => Math.round(value * 100) / 100;
  return [
    "M", f(edge.start.x), f(edge.start.y),
    "C", f(c1.x), f(c1.y) + ",", f(c2.x), f(c2.y) + ",", f(edge.end.x), f(edge.end.y),
  ].join(" ");
}

export function layoutResearchPath(path: ResearchPath): PathGeometry {
  const nodes: ResearchPath["nodes"] = path?.nodes ?? [];
  const edges: ResearchPath["edges"] = path?.edges ?? [];
  const L = PATH_LAYOUT;
  const { nodeWidth: W, nodeHeight: H, columnGap: GX, rowGap: GY, padding: P } = L;
  const n = nodes.length;
  if (n === 0) {
    return { width: P * 2, height: P * 2, columns: 0, nodes: [], edges: [] };
  }

  const posOf = new Map<number, number>();
  nodes.forEach((node, i) => {
    if (!posOf.has(node.index)) posOf.set(node.index, i);
  });

  // 1. 有效关系：无效索引直接丢弃（model 已过滤，这里再防一层）
  const valid: ResearchPathEdge[] = [];
  const fromPos: number[] = [];
  const toPos: number[] = [];
  for (const edge of edges) {
    const from = posOf.get(edge.from_idx);
    const to = posOf.get(edge.to_idx);
    if (from === undefined || to === undefined) continue;
    valid.push(edge);
    fromPos.push(from);
    toPos.push(to);
  }
  const m = valid.length;

  // 2. 迭代 DFS 标记回边（含自环）；剔除后得到 DAG。每个节点最多入栈一次，必然终止。
  const outList: number[][] = Array.from({ length: n }, () => []);
  for (let k = 0; k < m; k++) outList[fromPos[k]].push(k);
  for (const list of outList) list.sort((a, b) => toPos[a] - toPos[b] || a - b);
  const isBack = new Uint8Array(m);
  const color = new Uint8Array(n);
  for (let start = 0; start < n; start++) {
    if (color[start] !== 0) continue;
    color[start] = 1;
    const stack: Array<[number, number]> = [[start, 0]];
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const list = outList[top[0]];
      if (top[1] < list.length) {
        const k = list[top[1]++];
        const to = toPos[k];
        if (color[to] === 0) {
          color[to] = 1;
          stack.push([to, 0]);
        } else if (color[to] === 1) {
          isBack[k] = 1;
        }
      } else {
        color[top[0]] = 2;
        stack.pop();
      }
    }
  }

  // 3. 最长路径分层（Kahn 拓扑序，固定 n 轮）
  const dagOut: number[][] = Array.from({ length: n }, () => []);
  const inDeg = new Uint16Array(n);
  const touched = new Uint8Array(n);
  for (let k = 0; k < m; k++) {
    touched[fromPos[k]] = 1;
    touched[toPos[k]] = 1;
    if (isBack[k]) continue;
    dagOut[fromPos[k]].push(toPos[k]);
    inDeg[toPos[k]]++;
  }
  const layer = new Int32Array(n);
  const remaining = inDeg.slice();
  const queue: number[] = [];
  for (let v = 0; v < n; v++) {
    if (remaining[v] === 0) queue.push(v);
  }
  for (let head = 0; head < queue.length; head++) {
    const v = queue[head];
    for (const to of dagOut[v]) {
      if (layer[to] < layer[v] + 1) layer[to] = layer[v] + 1;
      if (--remaining[to] === 0) queue.push(to);
    }
  }

  // 4. 分列：连通事件按层，孤立事件放到末尾的独立列
  const columns: number[][] = [];
  for (let v = 0; v < n; v++) {
    if (!touched[v]) continue;
    while (columns.length <= layer[v]) columns.push([]);
    columns[layer[v]].push(v);
  }
  const isoBase = columns.length;
  const isolated: number[] = [];
  for (let v = 0; v < n; v++) {
    if (!touched[v]) isolated.push(v);
  }
  if (isolated.length > 0) {
    const perColumn = Math.min(3, Math.max(1, Math.ceil(Math.sqrt(isolated.length))));
    isolated.forEach((v, i) => {
      const c = isoBase + Math.floor(i / perColumn);
      while (columns.length <= c) columns.push([]);
      columns[c].push(v);
    });
  }
  const columnCount = columns.length;

  // 5. 列内定序：三轮重心法（左→右再右→左），平局按事件顺序，结果确定
  const order: number[][] = columns.map((col) => col.slice());
  const rowOf = new Int32Array(n);
  const colOf = new Int32Array(n);
  const syncPositions = () => {
    order.forEach((col, c) => col.forEach((v, r) => {
      colOf[v] = c;
      rowOf[v] = r;
    }));
  };
  syncPositions();
  const neighbors: number[][] = Array.from({ length: n }, () => []);
  for (let k = 0; k < m; k++) {
    neighbors[fromPos[k]].push(toPos[k]);
    neighbors[toPos[k]].push(fromPos[k]);
  }
  const barycenter = (v: number, direction: -1 | 1): number => {
    let sum = 0;
    let count = 0;
    for (const u of neighbors[v]) {
      if (direction === -1 ? colOf[u] < colOf[v] : colOf[u] > colOf[v]) {
        sum += rowOf[u];
        count++;
      }
    }
    return count > 0 ? sum / count : rowOf[v];
  };
  for (let round = 0; round < 3; round++) {
    for (let c = 1; c < columnCount; c++) {
      order[c].sort((a, b) => barycenter(a, -1) - barycenter(b, -1) || a - b);
    }
    syncPositions();
    for (let c = columnCount - 2; c >= 0; c--) {
      order[c].sort((a, b) => barycenter(a, 1) - barycenter(b, 1) || a - b);
    }
    syncPositions();
  }

  const isSelfLoop = (k: number) => fromPos[k] === toPos[k];
  /** DAG 边只会向右；回边与自环按弧线/自环处理 */
  const isForward = (k: number) => fromPos[k] !== toPos[k] && colOf[toPos[k]] > colOf[fromPos[k]];

  // 6. 边端口：同一节点同侧多条边时纵向错开（只依赖列内顺序，先于坐标计算）
  const portOffset = (rank: number, count: number): number => {
    if (count <= 1) return 0;
    const raw = (rank - (count - 1) / 2) * L.portGap;
    const limit = H / 2 - 14;
    return Math.max(-limit, Math.min(limit, raw));
  };
  const outRank = new Int32Array(m);
  const outCount = new Int32Array(n);
  const inRank = new Int32Array(m);
  const inCount = new Int32Array(n);
  for (let v = 0; v < n; v++) {
    const outs: number[] = [];
    const ins: number[] = [];
    for (let k = 0; k < m; k++) {
      if (!isForward(k)) continue;
      if (fromPos[k] === v) outs.push(k);
      if (toPos[k] === v) ins.push(k);
    }
    outs.sort((a, b) => rowOf[toPos[a]] - rowOf[toPos[b]] || a - b);
    ins.sort((a, b) => rowOf[fromPos[a]] - rowOf[fromPos[b]] || a - b);
    outCount[v] = outs.length;
    inCount[v] = ins.length;
    outs.forEach((k, i) => { outRank[k] = i; });
    ins.forEach((k, i) => { inRank[k] = i; });
  }
  const pairCount = new Map<string, number>();
  const pairRank = new Int32Array(m);
  for (let k = 0; k < m; k++) {
    if (!isForward(k)) continue;
    const key = `${fromPos[k]}>${toPos[k]}`;
    const rank = pairCount.get(key) ?? 0;
    pairRank[k] = rank;
    pairCount.set(key, rank + 1);
  }

  // 7. 画布尺寸：先决定跨列长边走哪条走廊（相对内容区顶部的偏移），再按需预留上下留白
  const maxRows = Math.max(...columns.map((col) => col.length));
  const contentHeight = maxRows * H + (maxRows - 1) * GY;
  const columnTopRelative = (c: number) => {
    const colHeight = order[c].length * H + (order[c].length - 1) * GY;
    return (contentHeight - colHeight) / 2;
  };
  const nodeCenterRelative = (v: number) => columnTopRelative(colOf[v]) + rowOf[v] * (H + GY) + H / 2;
  const xOfColumn = (c: number) => P + c * (W + GX) + (c >= isoBase && isoBase > 0 ? L.isolatedGap : 0);

  /** 跨列长边经过的中间列里，离直线最近的水平走廊（行间空隙或上下留白），返回相对内容区顶部的 y。 */
  const corridorOffset = (k: number): number | null => {
    const f = fromPos[k];
    const t = toPos[k];
    if (colOf[t] - colOf[f] < 2) return null;
    const midX = (xOfColumn(colOf[f]) + W + xOfColumn(colOf[t])) / 2;
    let c = 0;
    for (let i = 0; i < columnCount; i++) {
      if (xOfColumn(i) <= midX) c = i;
    }
    const top = columnTopRelative(c);
    const rows = order[c].length;
    const straightY = (
      nodeCenterRelative(f) + portOffset(outRank[k], outCount[f]) +
      nodeCenterRelative(t) + portOffset(inRank[k], inCount[t])
    ) / 2;
    // 候选顺序：下方留白 → 行间空隙 → 上方留白；距离相同时优先下方，把顶部留给回边弧线
    const candidates: number[] = [top + rows * H + (rows - 1) * GY + GY / 2];
    for (let r = rows - 1; r >= 0; r--) {
      candidates.push(top + r * (H + GY) + H + GY / 2);
    }
    candidates.push(top - GY / 2);
    let best = candidates[0];
    for (const y of candidates) {
      if (Math.abs(y - straightY) < Math.abs(best - straightY)) best = y;
    }
    return best;
  };
  const corridor = new Map<number, number>();
  let needsTopMargin = false;
  let needsBottomMargin = false;
  for (let k = 0; k < m; k++) {
    const offset = corridorOffset(k);
    if (offset === null) continue;
    corridor.set(k, offset);
    if (offset < 0) needsTopMargin = true;
    if (offset > contentHeight) needsBottomMargin = true;
  }

  const hasSelfLoop = valid.some((_, k) => isSelfLoop(k));
  const arcRank = new Map<string, number>();
  const backArc = new Map<number, number>();
  let topMargin = 0;
  for (let k = 0; k < m; k++) {
    if (isSelfLoop(k) || isForward(k)) continue;
    const key = `${fromPos[k]}>${toPos[k]}`;
    const rank = arcRank.get(key) ?? 0;
    arcRank.set(key, rank + 1);
    const arc = L.backArcHeight + rank * L.backArcStep;
    backArc.set(k, arc);
    topMargin = Math.max(topMargin, arc + 14);
  }
  if (hasSelfLoop) topMargin = Math.max(topMargin, 18);
  if (needsTopMargin) topMargin = Math.max(topMargin, L.longEdgeMargin);
  const bottomMargin = needsBottomMargin ? L.longEdgeMargin : 0;

  const isoGap = isoBase > 0 && columnCount > isoBase ? L.isolatedGap : 0;
  const selfLoopInLastColumn = valid.some((_, k) => isSelfLoop(k) && colOf[fromPos[k]] === columnCount - 1);
  const width = P + columnCount * W + (columnCount - 1) * GX + isoGap + (selfLoopInLastColumn ? 34 : 0) + P;
  const height = P + topMargin + contentHeight + bottomMargin + P;

  // 8. 节点坐标
  const nodeGeom: PathNodeGeometry[] = new Array(n);
  order.forEach((col, c) => col.forEach((v, r) => {
    nodeGeom[v] = {
      index: nodes[v].index,
      x: xOfColumn(c),
      y: P + topMargin + columnTopRelative(c) + r * (H + GY),
      width: W,
      height: H,
      column: c,
      row: r,
      isolated: !touched[v],
    };
  }));

  const edgeGeom: PathEdgeGeometry[] = [];
  for (let k = 0; k < m; k++) {
    const f = fromPos[k];
    const t = toPos[k];
    const fn = nodeGeom[f];
    const tn = nodeGeom[t];
    const type = valid[k].type;
    const labelWidth = estimateLabelTextWidth(RELATION_LABELS[type] ?? type);
    let route: PathEdgeRoute;
    let start: PathPoint;
    let end: PathPoint;
    let c1: PathPoint;
    let c2: PathPoint;
    let label: PathPoint;

    if (isSelfLoop(k)) {
      route = "self";
      const cx = fn.x + W;
      const cy = fn.y + H / 2;
      start = { x: cx, y: cy - 10 };
      end = { x: cx, y: cy + 10 };
      c1 = { x: cx + L.selfLoopReach, y: cy - 46 };
      c2 = { x: cx + L.selfLoopReach, y: cy + 46 };
      label = { x: cx + 26, y: cy - 54 };
    } else if (isForward(k)) {
      route = "forward";
      const pairKey = `${f}>${t}`;
      const parallel = (pairRank[k] - ((pairCount.get(pairKey) ?? 1) - 1) / 2) * L.parallelGap;
      start = { x: fn.x + W, y: fn.y + H / 2 + portOffset(outRank[k], outCount[f]) };
      end = { x: tn.x, y: tn.y + H / 2 + portOffset(inRank[k], inCount[t]) };
      const dx = end.x - start.x;
      const corridorOffsetY = corridor.get(k);
      if (corridorOffsetY !== undefined) {
        const corridorY = P + topMargin + corridorOffsetY;
        const controlY = (8 * corridorY - start.y - end.y) / 6;
        c1 = { x: start.x + dx / 2, y: controlY };
        c2 = { x: end.x - dx / 2, y: controlY };
        label = { x: start.x + dx / 2, y: corridorY + parallel };
      } else {
        c1 = { x: start.x + dx / 2, y: start.y + parallel * 2 };
        c2 = { x: end.x - dx / 2, y: end.y + parallel * 2 };
        label = cubicPoint(start, c1, c2, end, 0.5);
      }
    } else {
      route = "back";
      const arc = backArc.get(k) ?? L.backArcHeight;
      start = { x: fn.x + W / 2, y: fn.y };
      end = { x: tn.x + W / 2, y: tn.y };
      c1 = { x: start.x, y: start.y - arc };
      c2 = { x: end.x, y: end.y - arc };
      label = cubicPoint(start, c1, c2, end, 0.5);
    }

    edgeGeom.push({
      index: valid[k].index,
      fromIndex: valid[k].from_idx,
      toIndex: valid[k].to_idx,
      type,
      route,
      start,
      end,
      controlPoints: [c1, c2],
      label,
      labelWidth,
      labelHeight: L.labelHeight,
    });
  }

  return { width, height, columns: columnCount, nodes: nodeGeom, edges: edgeGeom };
}
