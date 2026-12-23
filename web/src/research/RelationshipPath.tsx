import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent } from "react";
import { CONFIDENCE_LABELS, RELATION_LABELS, formatEventDate } from "./model";
import type { ResearchPath, ResearchPathEdge, ResearchPathNode } from "./model";
import { edgePathD, layoutResearchPath } from "./pathGeometry";
import type { PathEdgeGeometry, PathNodeGeometry } from "./pathGeometry";
import "./RelationshipPath.css";

export interface RelationshipPathProps {
  path: ResearchPath;
  paths: ResearchPath[];
  activePathIndex: number;
  /** 对应 ResearchPathEdge.index */
  selectedEdgeIndex: number | null;
  /** 对应 ResearchPathNode.index */
  selectedNodeIndex: number | null;
  onPathChange: (index: number) => void;
  onEdgeSelect: (index: number) => void;
  onNodeSelect: (index: number) => void;
}

type RelationType = ResearchPathEdge["type"];

const RELATION_TYPES: readonly RelationType[] = ["causal", "temporal", "entity_shared", "contradiction"];

/** 颜色与线型由 CSS 变量提供，选中态加粗由 CSS 覆盖，因此不写内联 stroke-width。 */
const RELATION_STYLES: Record<RelationType, { color: string; dash: string }> = {
  causal: { color: "var(--rp-amber)", dash: "none" },
  temporal: { color: "var(--rp-cyan)", dash: "7 4" },
  entity_shared: { color: "var(--rp-slate)", dash: "2 4" },
  contradiction: { color: "var(--rp-brick)", dash: "8 3 2 3" },
};

/** 路径数不超过该值时用 chip，超过则用原生 select。 */
const CHIP_LIMIT = 6;

function formatTimeRange(span: ResearchPath["time_span"] | undefined): string {
  const earliest = span?.earliest?.trim() ?? "";
  const latest = span?.latest?.trim() ?? "";
  if (!earliest && !latest) return "未提供";
  if (earliest && latest) return `${formatEventDate(earliest)} 至 ${formatEventDate(latest)}`;
  return formatEventDate(earliest || latest);
}

function findNode(path: ResearchPath | undefined, index: number | null): ResearchPathNode | null {
  if (!path || index === null) return null;
  return path.nodes.find((node) => node.index === index) ?? null;
}

function findEdge(path: ResearchPath | undefined, index: number | null): ResearchPathEdge | null {
  if (!path || index === null) return null;
  return path.edges.find((edge) => edge.index === index) ?? null;
}

function entityOf(path: ResearchPath, index: number): string {
  return path.nodes.find((node) => node.index === index)?.event.entity ?? `事件 ${index + 1}`;
}

function edgeOptionLabel(path: ResearchPath, edge: ResearchPathEdge, ordinal: number): string {
  return `关系 ${ordinal}：${entityOf(path, edge.from_idx)} → ${entityOf(path, edge.to_idx)}（${RELATION_LABELS[edge.type] ?? edge.type}）`;
}

export function RelationshipPath({
  path,
  paths,
  activePathIndex,
  selectedEdgeIndex,
  selectedNodeIndex,
  onPathChange,
  onEdgeSelect,
  onNodeSelect,
}: RelationshipPathProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const groupId = `${uid}-paths`;
  const titleId = `${uid}-title`;

  const safePaths = Array.isArray(paths) ? paths : [];
  const activeIndex = Math.min(Math.max(activePathIndex || 0, 0), Math.max(safePaths.length - 1, 0));
  const geometry = useMemo(() => layoutResearchPath(path), [path]);
  const nodes = path?.nodes ?? [];
  const edges = path?.edges ?? [];
  const edgeOrdinal = useMemo(() => new Map(edges.map((edge, i) => [edge.index, i + 1])), [edges]);
  const presentTypes = useMemo(() => new Set(edges.map((edge) => edge.type)), [edges]);

  const selectedNode = findNode(path, selectedNodeIndex);
  const selectedEdge = findEdge(path, selectedEdgeIndex);
  const hasSelection = Boolean(selectedNode || selectedEdge);
  const { relatedNodes, relatedEdges } = useMemo(() => {
    const nodeSet = new Set<number>();
    const edgeSet = new Set<number>();
    if (selectedNode) {
      nodeSet.add(selectedNode.index);
      for (const edge of edges) {
        if (edge.from_idx === selectedNode.index || edge.to_idx === selectedNode.index) {
          edgeSet.add(edge.index);
          nodeSet.add(edge.from_idx);
          nodeSet.add(edge.to_idx);
        }
      }
    }
    if (selectedEdge) {
      edgeSet.add(selectedEdge.index);
      nodeSet.add(selectedEdge.from_idx);
      nodeSet.add(selectedEdge.to_idx);
    }
    return { relatedNodes: nodeSet, relatedEdges: edgeSet };
  }, [edges, selectedNode, selectedEdge]);

  const confidence = path?.confidence;
  const timeRange = formatTimeRange(path?.time_span);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const nodeRefs = useRef(new Map<number, HTMLButtonElement>());
  const [overflow, setOverflow] = useState(false);

  const measureOverflow = useCallback(() => {
    const element = scrollerRef.current;
    if (!element) return;
    const next = element.scrollWidth > element.clientWidth + 1;
    setOverflow((prev) => (prev === next ? prev : next));
  }, []);

  useLayoutEffect(() => {
    measureOverflow();
  }, [geometry, measureOverflow]);

  useEffect(() => {
    const element = scrollerRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measureOverflow);
    observer.observe(element);
    return () => observer.disconnect();
  }, [geometry, measureOverflow]);

  const focusNode = (index: number) => {
    nodeRefs.current.get(index)?.focus();
  };

  const handleNodeKeyDown = (event: KeyboardEvent<HTMLButtonElement>, node: ResearchPathNode) => {
    const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
    const vertical = event.key === "ArrowUp" || event.key === "ArrowDown";
    if (!horizontal && !vertical) return;
    event.preventDefault();
    const order = nodes.map((item) => item.index);
    const position = order.indexOf(node.index);
    const direction = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1;
    if (horizontal) {
      const next = order[position + direction];
      if (next !== undefined) focusNode(next);
      return;
    }
    const current = geometry.nodes.find((item) => item.index === node.index);
    const candidates = current
      ? geometry.nodes
          .filter((item) => item.column === current.column && (item.y - current.y) * direction > 0)
          .sort((a, b) => Math.abs(a.y - current.y) - Math.abs(b.y - current.y))
      : [];
    const target = candidates[0] ?? geometry.nodes.find((item) => item.index === order[position + direction]);
    if (target) focusNode(target.index);
  };

  const handleEdgeKeyDown = (event: KeyboardEvent<SVGGElement>, edge: ResearchPathEdge) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onEdgeSelect(edge.index);
  };

  const renderEdge = (item: PathEdgeGeometry) => {
    const edge = edges.find((candidate) => candidate.index === item.index);
    if (!edge) return null;
    const style = RELATION_STYLES[item.type] ?? RELATION_STYLES.entity_shared;
    const label = RELATION_LABELS[item.type] ?? item.type;
    const ordinal = edgeOrdinal.get(item.index) ?? item.index + 1;
    const selected = selectedEdge?.index === item.index;
    const dimmed = hasSelection && !relatedEdges.has(item.index);
    const ariaLabel = [
      `关系 ${ordinal}`,
      label,
      `从事件 ${item.fromIndex + 1} ${entityOf(path, item.fromIndex)}`,
      `到事件 ${item.toIndex + 1} ${entityOf(path, item.toIndex)}`,
    ].join("，");
    return (
      <g
        key={item.index}
        className={`research-path__edge research-path__edge--${item.type}${selected ? " is-selected" : ""}${dimmed ? " is-dimmed" : ""}`}
        style={{ "--rp-edge-color": style.color, "--rp-edge-dash": style.dash } as CSSProperties}
        role="button"
        tabIndex={0}
        aria-pressed={selected}
        aria-label={ariaLabel}
        onClick={() => onEdgeSelect(item.index)}
        onKeyDown={(event) => handleEdgeKeyDown(event, edge)}
      >
        <title>{`${label}：${edge.reasoning}`}</title>
        <path
          className="research-path__edge-line"
          d={edgePathD(item)}
          markerEnd={`url(#${uid}-arrow-${item.type})`}
        />
        <path className="research-path__edge-hit" d={edgePathD(item)} />
        <g
          className="research-path__edge-tag"
          style={{ "--rp-edge-color": style.color } as CSSProperties}
          transform={`translate(${Math.round(item.label.x * 10) / 10} ${Math.round(item.label.y * 10) / 10})`}
        >
          <rect
            x={-item.labelWidth / 2}
            y={-item.labelHeight / 2}
            width={item.labelWidth}
            height={item.labelHeight}
            rx={4}
          />
          <text className="research-path__edge-text" textAnchor="middle" dominantBaseline="central">
            {label}
          </text>
        </g>
      </g>
    );
  };

  const renderNode = (item: PathNodeGeometry) => {
    const node = nodes.find((candidate) => candidate.index === item.index);
    if (!node) return null;
    const selected = selectedNode?.index === item.index;
    const dimmed = hasSelection && !relatedNodes.has(item.index);
    const date = formatEventDate(node.event.timestamp);
    return (
      <button
        key={item.index}
        type="button"
        ref={(element) => {
          if (element) nodeRefs.current.set(item.index, element);
          else nodeRefs.current.delete(item.index);
        }}
        className={`research-path__node${selected ? " is-selected" : ""}${dimmed ? " is-dimmed" : ""}`}
        style={{ left: item.x, top: item.y, width: item.width, height: item.height }}
        aria-pressed={selected}
        aria-label={`事件 ${item.index + 1}：${node.event.entity || "未知实体"}，${node.event.event_type || "事件类型未提供"}，${date}`}
        title={node.event.description}
        onClick={() => onNodeSelect(item.index)}
        onKeyDown={(event) => handleNodeKeyDown(event, node)}
      >
        <span className="research-path__node-index" aria-hidden="true">{item.index + 1}</span>
        <span className="research-path__node-entity">{node.event.entity || "未知实体"}</span>
        <span className="research-path__node-meta">
          <span className="research-path__node-type">{node.event.event_type || "事件类型未提供"}</span>
          <span className="research-path__node-date">{date}</span>
        </span>
        <span className="research-path__node-desc">{node.event.description}</span>
        {item.isolated && <span className="research-path__node-tag">未连接</span>}
      </button>
    );
  };

  const pathSwitcher = safePaths.length > 1 && (
    safePaths.length <= CHIP_LIMIT ? (
      <fieldset className="research-path__switcher">
        <legend className="research-path__visually-hidden">切换事件关系路径</legend>
        {safePaths.map((item, index) => (
          <label
            key={`${item.id || "path"}-${index}`}
            className="research-path__chip"
            data-active={index === activeIndex || undefined}
          >
            <input
              type="radio"
              name={groupId}
              value={index}
              checked={index === activeIndex}
              onChange={() => onPathChange(index)}
            />
            <span className="research-path__chip-num" aria-hidden="true">{index + 1}</span>
            <span className="research-path__chip-title">{item.title || `路径 ${index + 1}`}</span>
          </label>
        ))}
      </fieldset>
    ) : (
      <label className="research-path__select research-path__select--path">
        <span className="research-path__select-label">路径</span>
        <select
          aria-label="切换事件关系路径"
          value={activeIndex}
          onChange={(event) => onPathChange(Number(event.target.value))}
        >
          {safePaths.map((item, index) => (
            <option key={`${item.id || "path"}-${index}`} value={index}>
              {index + 1}. {item.title || `路径 ${index + 1}`}
            </option>
          ))}
        </select>
      </label>
    )
  );

  const selectionPanel = selectedNode ? (
    <div className="research-path__selection" role="status" aria-live="polite">
      <div className="research-path__selection-head">
        <span className="research-path__selection-kind">事件 {selectedNode.index + 1}</span>
        <span className="research-path__selection-title">{selectedNode.event.entity || "未知实体"}</span>
      </div>
      <p className="research-path__selection-meta">
        {selectedNode.event.event_type || "事件类型未提供"} · {formatEventDate(selectedNode.event.timestamp)} · KU {selectedNode.event.ku_id}
      </p>
      <p className="research-path__selection-body">{selectedNode.event.description}</p>
    </div>
  ) : selectedEdge ? (
    <div className="research-path__selection" role="status" aria-live="polite">
      <div className="research-path__selection-head">
        <span className="research-path__selection-kind">关系 {edgeOrdinal.get(selectedEdge.index) ?? selectedEdge.index + 1}</span>
        <span className={`research-path__selection-relation research-path__selection-relation--${selectedEdge.type}`}>
          {RELATION_LABELS[selectedEdge.type] ?? selectedEdge.type}
        </span>
        <span className="research-path__selection-title">
          {entityOf(path, selectedEdge.from_idx)} → {entityOf(path, selectedEdge.to_idx)}
        </span>
      </div>
      <p className="research-path__selection-meta">
        事件 {selectedEdge.from_idx + 1} → 事件 {selectedEdge.to_idx + 1} · 模型标注的关系
      </p>
      <p className="research-path__selection-body">{selectedEdge.reasoning}</p>
    </div>
  ) : null;

  return (
    <section className="research-path" aria-labelledby={titleId}>
      <header className="research-path__header">
        <div className="research-path__eyebrow">
          <span className="research-path__badge">事件关系路径，非完整图谱</span>
          {safePaths.length > 0 && (
            <span className="research-path__counter">路径 {activeIndex + 1} / {safePaths.length}</span>
          )}
        </div>
        <h3 id={titleId} className="research-path__title">{path?.title || "事件关系路径"}</h3>
        {path?.summary && <p className="research-path__summary">{path.summary}</p>}
        <dl className="research-path__facts">
          <div className="research-path__fact">
            <dt>时间范围</dt>
            <dd>{timeRange}</dd>
          </div>
          <div className="research-path__fact">
            <dt>模型置信度</dt>
            <dd>
              <span
                className="research-path__confidence"
                data-confidence={confidence ?? "low"}
                title="模型置信度不是事实正确概率"
              >
                {confidence ? CONFIDENCE_LABELS[confidence] ?? "未提供" : "未提供"}
              </span>
              <span className="research-path__fact-note">不是事实正确概率</span>
            </dd>
          </div>
          <div className="research-path__fact">
            <dt>事件</dt>
            <dd>{nodes.length}</dd>
          </div>
          <div className="research-path__fact">
            <dt>关系</dt>
            <dd>{edges.length}</dd>
          </div>
        </dl>
      </header>

      {pathSwitcher}

      <div className="research-path__toolbar">
        <label className="research-path__select">
          <span className="research-path__select-label">事件</span>
          <select
            aria-label="选择事件节点"
            value={selectedNode ? String(selectedNode.index) : ""}
            onChange={(event) => {
              if (event.target.value !== "") onNodeSelect(Number(event.target.value));
            }}
          >
            <option value="" disabled hidden>选择事件</option>
            {nodes.map((node) => (
              <option key={node.id || node.index} value={node.index}>
                { `事件 ${node.index + 1} · ${node.event.entity || "未知实体"}` }
              </option>
            ))}
          </select>
        </label>
        <label className="research-path__select">
          <span className="research-path__select-label">关系</span>
          <select
            aria-label="选择关系"
            value={selectedEdge ? String(selectedEdge.index) : ""}
            disabled={edges.length === 0}
            onChange={(event) => {
              if (event.target.value !== "") onEdgeSelect(Number(event.target.value));
            }}
          >
            <option value="" disabled hidden>{edges.length > 0 ? "选择关系" : "暂无关系"}</option>
            {edges.map((edge, ordinal) => (
              <option key={edge.id || edge.index} value={edge.index}>
                {edgeOptionLabel(path, edge, ordinal + 1)}
              </option>
            ))}
          </select>
        </label>
        {overflow && (
          <span className="research-path__scroll-hint" role="status">↔ 画布可横向滚动</span>
        )}
      </div>

      <ul className="research-path__legend" aria-label="关系类型图例">
        {RELATION_TYPES.map((type) => (
          <li
            key={type}
            className="research-path__legend-item"
            data-present={presentTypes.has(type) || undefined}
          >
            <svg className="research-path__legend-line" width="26" height="8" viewBox="0 0 26 8" aria-hidden="true">
              <line
                x1="1"
                y1="4"
                x2="25"
                y2="4"
                style={{
                  stroke: RELATION_STYLES[type].color,
                  strokeWidth: 2,
                  strokeDasharray: RELATION_STYLES[type].dash,
                  strokeLinecap: "round",
                }}
              />
            </svg>
            <span>{RELATION_LABELS[type]}</span>
          </li>
        ))}
      </ul>

      {nodes.length === 0 ? (
        <p className="research-path__empty">这条路径没有可展示的事件。</p>
      ) : (
        <div
          className="research-path__scroller"
          ref={scrollerRef}
          role="region"
          aria-label={overflow ? "路径画布，可横向滚动" : "路径画布"}
          tabIndex={0}
        >
          <div className={`research-path__canvas${hasSelection ? " has-selection" : ""}`}>
            <div
              className="research-path__stage"
              style={{ width: geometry.width, height: geometry.height }}
            >
              <svg
                className="research-path__edges"
                width={geometry.width}
                height={geometry.height}
                viewBox={`0 0 ${geometry.width} ${geometry.height}`}
                role="group"
                aria-label="关系连线"
              >
                <defs>
                  {RELATION_TYPES.map((type) => (
                    <marker
                      key={type}
                      id={`${uid}-arrow-${type}`}
                      viewBox="0 0 10 10"
                      refX="10"
                      refY="5"
                      markerWidth="9"
                      markerHeight="9"
                      markerUnits="userSpaceOnUse"
                      orient="auto"
                    >
                      <path d="M0,0 L10,5 L0,10 Z" style={{ fill: RELATION_STYLES[type].color }} />
                    </marker>
                  ))}
                </defs>
                {geometry.edges.map(renderEdge)}
              </svg>
              {geometry.nodes.map(renderNode)}
            </div>
          </div>
        </div>
      )}

      <p className="research-path__note">
        节点为事件，箭头为模型标注的关系方向。因果与时序均为模型判断，需结合证据核验。
      </p>

      {selectionPanel}
    </section>
  );
}
