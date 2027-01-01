// 报告正文 — 工作台、公开页与打印树共用的同一份内容（标题、状态、统计、发现、事件顺序与关系、引用 KU、证据、局限）
//
// 工作台模式下额外提供选中/追问/打开路径的交互；公开与打印模式只有阅读内容。
// 实体在登录且有情报模块的工作区渲染为可点击，否则为文字。
import type { ExplorationSummary, Finding, EvidenceRecord } from "../types";
import {
  buildResearchPaths, CATEGORY_LABELS, CONFIDENCE_LABELS, RELATION_LABELS, formatEventDate, type ResearchPath,
} from "./model";
import { reportStatus } from "./report-model";
import type { ResearchSelection } from "./ResearchEvidencePanel";
import { EntityLink } from "./EntityLink";
import "./ReportContent.css";

export type ReportMode = "workbench" | "public" | "print";

interface Props {
  summary: ExplorationSummary;
  notes?: string[];
  mode: ReportMode;
  selection?: ResearchSelection | null;
  onSelectionChange?: (selection: ResearchSelection) => void;
  onFollowUp?: (prompt: string) => void;
  /** 工作台：切换到关系路径视图 */
  onOpenPath?: (index: number) => void;
  /** 公开快照生成时间 */
  generatedAt?: string;
  /** 打印时用于分页控制的标题层级（打印树标题用 h1） */
  headingLevel?: 1 | 2;
}

const STATUS_ICONS: Record<string, string> = { complete: "✓", limited: "!", unavailable: "×", cancelled: "−" };
const DATA_TYPE_LABELS: Record<string, string> = {
  structural_fact: "结构性事实",
  streaming_snapshot: "流式快照",
  aggregate_metric: "聚合指标",
  unknown: "未分类",
};

export function ReportContent({
  summary, notes = [], mode, selection, onSelectionChange, onFollowUp, onOpenPath, generatedAt, headingLevel = 1,
}: Props) {
  const findings = Array.isArray(summary?.findings) ? summary.findings : [];
  const seeds = Array.isArray(summary?.seed_entities) ? summary.seed_entities : [];
  const stats = summary?.stats;
  const status = reportStatus(summary, notes);
  const paths = buildResearchPaths(summary);
  const evidence = evidenceByKu(summary, paths);
  const interactive = mode === "workbench";
  const H = `h${headingLevel}` as "h1" | "h2";
  const H2 = `h${headingLevel + 1}` as "h2" | "h3";
  const H3 = `h${headingLevel + 2}` as "h3" | "h4";

  return (
    <article className={`rc report-content rc-mode-${mode} status-${status.tone}`}>
      <section className="rc-status" aria-label="调查可信度与局限">
        <span className="rc-status-icon" aria-hidden="true">{STATUS_ICONS[status.tone]}</span>
        <div>
          <div className="rc-status-title"><strong>{status.title}</strong><span>{status.description}</span></div>
          <p>模型置信度不是事实正确概率。未发现信号不等于关系在现实中不存在。</p>
          {status.limitations.length > 0 && <ul>{status.limitations.map((item) => <li key={item}>{item}</li>)}</ul>}
        </div>
      </section>

      <header className="rc-hero">
        <span className="rc-eyebrow">结构化调查报告</span>
        <H className="rc-title">{summary?.goal || "未命名调查"}</H>
        <p className="rc-intro">
          围绕该问题，本次形成 {findings.length} 条可用发现和 {paths.length} 组事件脉络。
          先读结论，再沿事件顺序与关系回到证据；不要将模型叙事直接视为事实。
        </p>
        {generatedAt && <p className="rc-meta">快照生成于 {formatEventDate(generatedAt)}。已分享的内容不随之后的对话变化。</p>}
        <dl className="rc-metrics">
          <div><dt>调查步骤</dt><dd>{stats?.steps ?? 0}</dd></div>
          <div><dt>访问实体</dt><dd>{stats?.entities_visited ?? 0}</dd></div>
          <div><dt>缓冲事件</dt><dd>{stats?.events_buffered ?? 0}</dd></div>
          <div><dt>初始实体</dt><dd>{seeds.length}</dd></div>
        </dl>
        {seeds.length > 0 && (
          <div className="rc-seeds"><span>调查范围</span>{seeds.map((entity) => <code key={entity}><EntityLink name={entity} /></code>)}</div>
        )}
      </header>

      <section className="rc-section" aria-labelledby="rc-findings-title">
        <div className="rc-section-heading"><div><span>CONCLUSIONS</span><H2 id="rc-findings-title">关键发现</H2></div><small>全部摘要发现 · {findings.length}</small></div>
        {findings.map((finding, index) => (
          <FindingArticle
            key={finding.id}
            finding={finding}
            index={index}
            evidence={evidence}
            selected={interactive && selection?.type === "finding" && selection.findingId === finding.id}
            interactive={interactive}
            onSelect={() => onSelectionChange?.({ type: "finding", findingId: finding.id })}
            onFollowUp={onFollowUp ? () => onFollowUp(findingPrompt(summary, finding)) : undefined}
            H3={H3}
          />
        ))}
        {findings.length === 0 && <div className="rc-empty"><H3>没有可用发现</H3><p>请查看调查局限，或回到对话调整问题与实体范围。</p></div>}
      </section>

      <section className="rc-section" aria-labelledby="rc-threads-title">
        <div className="rc-section-heading"><div><span>EVIDENCE PATHS</span><H2 id="rc-threads-title">从结论回到事件</H2></div><small>{paths.length} 组脉络 · {paths.reduce((total, path) => total + path.nodes.length, 0)} 个事件</small></div>
        {paths.map((path, index) => (
          <ThreadArticle key={path.id} path={path} evidence={evidence} interactive={interactive} onOpenPath={onOpenPath ? () => onOpenPath(index) : undefined} H3={H3} />
        ))}
        {paths.length === 0 && <div className="rc-empty"><H3>没有可绘制的事件脉络</H3><p>现有发现仍可逐条核验证据。</p></div>}
      </section>

      {mode !== "workbench" && (
        <section className="rc-section" aria-labelledby="rc-evidence-title">
          <div className="rc-section-heading"><div><span>EVIDENCE</span><H2 id="rc-evidence-title">引用证据</H2></div><small>{evidence.size} 个 KU</small></div>
          {evidence.size === 0 && <p className="rc-muted">摘要未保存证据正文。</p>}
          {[...evidence.values()].map((record) => <EvidenceCard key={record.ku_id} record={record} />)}
        </section>
      )}

      {mode !== "workbench" && (
        <section className="rc-section rc-limitations" aria-labelledby="rc-limits-title">
          <div className="rc-section-heading"><div><span>LIMITS</span><H2 id="rc-limits-title">局限与说明</H2></div></div>
          <ul>
            <li>模型置信度不是事实正确概率。未发现信号不等于关系在现实中不存在。</li>
            <li>事件关系由调查模型标记；时序相邻和实体共现本身不等于因果或已确认的业务关系。</li>
            {status.limitations.map((item) => <li key={item}>{item}</li>)}
          </ul>
        </section>
      )}
    </article>
  );
}

function findingPrompt(summary: ExplorationSummary, finding: Finding): string {
  return [
    `请基于以下发现继续调查「${summary.goal}」：「${finding.statement}」`,
    `相关实体：${(finding.entities_involved ?? []).join("、")}`,
    `证据 KU：${(finding.evidence ?? []).join("、")}`,
    "请核验证据与结论的语义支持关系，补充反例或相反证据，并区分事实、推断与预测。",
  ].join("\n");
}

function evidenceByKu(summary: ExplorationSummary, paths: ResearchPath[]): Map<string, EvidenceRecord> {
  const index = new Map<string, EvidenceRecord>();
  for (const path of paths) {
    for (const node of path.nodes) {
      if (node.event?.ku_id && !index.has(node.event.ku_id)) {
        index.set(node.event.ku_id, { ku_id: node.event.ku_id, entity: node.event.entity, event_type: node.event.event_type, timestamp: node.event.timestamp, description: node.event.description });
      }
    }
  }
  for (const record of Array.isArray(summary?.evidence_records) ? summary.evidence_records : []) if (record?.ku_id) index.set(record.ku_id, record);
  return index;
}

function FindingArticle({ finding, index, evidence, selected, interactive, onSelect, onFollowUp, H3 }: {
  finding: Finding;
  index: number;
  evidence: Map<string, EvidenceRecord>;
  selected: boolean;
  interactive: boolean;
  onSelect: () => void;
  onFollowUp?: () => void;
  H3: "h3" | "h4";
}) {
  return (
    <article className={`rc-finding${selected ? " selected" : ""}`} id={`finding-${finding.id}`}>
      <div className="rc-finding-meta">
        <span className={`rc-chip rc-category category-${finding.category}`}>{CATEGORY_LABELS[finding.category] ?? finding.category}</span>
        <span className={`rc-chip rc-confidence confidence-${finding.confidence}`}>置信度{CONFIDENCE_LABELS[finding.confidence] ?? finding.confidence}</span>
        <span className="rc-finding-number">发现 {String(index + 1).padStart(2, "0")}</span>
      </div>
      <H3>{finding.statement}</H3>
      {finding.relation_to_goal && <p className="rc-relevance">{finding.relation_to_goal}</p>}
      {finding.conflict_with && <p className="rc-conflict">与其他发现存在矛盾：{finding.conflict_with}</p>}
      {finding.entities_involved?.length > 0 && (
        <p className="rc-entities"><span>涉及实体</span>{finding.entities_involved.map((entity) => <EntityLink key={entity} name={entity} className="rc-entity" />)}</p>
      )}
      {(finding.evidence ?? []).length > 0 && (
        <ul className="rc-evidence-inline">
          {finding.evidence.map((kuId) => {
            const record = evidence.get(kuId);
            return (
              <li key={kuId}>
                <code>{kuId}</code>
                {record?.description && <span>{record.entity ? `${record.entity}：` : ""}{record.description}</span>}
                {!record?.description && <span className="rc-muted">证据正文未保存</span>}
              </li>
            );
          })}
        </ul>
      )}
      {interactive && (
        <div className="rc-actions">
          <button type="button" onClick={onSelect}>查看 {(finding.evidence ?? []).length} 条证据</button>
          {onFollowUp && <button type="button" className="secondary" onClick={onFollowUp}>带着发现追问</button>}
        </div>
      )}
    </article>
  );
}

function ThreadArticle({ path, evidence, interactive, onOpenPath, H3 }: {
  path: ResearchPath;
  evidence: Map<string, EvidenceRecord>;
  interactive: boolean;
  onOpenPath?: () => void;
  H3: "h3" | "h4";
}) {
  const span = path.time_span?.earliest ? `${formatEventDate(path.time_span.earliest)} — ${formatEventDate(path.time_span.latest)}` : "时间未提供";
  return (
    <article className={`rc-thread${interactive ? " interactive" : ""}`}>
      <div className="rc-thread-head">
        <div className="rc-thread-meta">
          <span>{path.nodes.length} 个事件 · {path.edges.length} 条关系</span>
          <span>{span}</span>
          <span>置信度{CONFIDENCE_LABELS[path.confidence] ?? path.confidence}</span>
        </div>
        <H3>{path.title}</H3>
        {path.summary && <p className="rc-thread-summary">{path.summary}</p>}
      </div>
      {path.nodes.length > 0 && (
        <ol className="rc-events" aria-label="事件顺序">
          {path.nodes.map((node) => {
            const record = evidence.get(node.event.ku_id);
            return (
              <li key={node.id}>
                <div className="rc-event-head">
                  <time>{node.event.timestamp ? formatEventDate(node.event.timestamp) : "日期未提供"}</time>
                  <EntityLink name={node.event.entity || "实体未提供"} className="rc-entity" />
                  {node.event.event_type && <span className="rc-event-type">{node.event.event_type}</span>}
                </div>
                <p>{node.event.description || record?.description || "上游未提供事件描述"}</p>
                <code>{node.event.ku_id}</code>
              </li>
            );
          })}
        </ol>
      )}
      {path.edges.length > 0 && (
        <ul className="rc-relations" aria-label="事件关系">
          {path.edges.map((edge) => (
            <li key={edge.id}>
              <span className={`rc-relation relation-${edge.type}`}>{RELATION_LABELS[edge.type]}</span>
              <span>事件 {edge.from_idx + 1} → 事件 {edge.to_idx + 1}</span>
              <span className="rc-reasoning">{edge.reasoning || "未提供关系理由"}</span>
            </li>
          ))}
        </ul>
      )}
      {path.narrative && (
        <div className="rc-narrative">
          <span className="rc-eyebrow">模型叙事 · 不作为独立证据</span>
          <p>{path.narrative}</p>
        </div>
      )}
      {onOpenPath && <button type="button" className="rc-open-path" onClick={onOpenPath}>打开可交互路径 →</button>}
    </article>
  );
}

export function EvidenceCard({ record }: { record: EvidenceRecord }) {
  const fromArchive = record.source_step !== undefined || record.event_data_type !== undefined;
  const hasBody = !!(record.entity || record.description || record.event_type);
  return (
    <article className={`rc-evidence-card${hasBody ? "" : " missing"}`}>
      <div className="rc-evidence-heading">
        <span>{hasBody ? (record.entity || "实体未提供") : "证据正文未保存"}</span>
        {record.timestamp && <span>{formatEventDate(record.timestamp)}</span>}
      </div>
      <code>{record.ku_id}</code>
      {hasBody ? (
        <>
          <p className="rc-evidence-description">{record.description || "上游未提供事件描述"}</p>
          <dl className="rc-evidence-facts">
            <div><dt>事件类型</dt><dd>{record.event_type || "未提供"}</dd></div>
            <div><dt>数据分类</dt><dd>{DATA_TYPE_LABELS[record.event_data_type ?? "unknown"]}</dd></div>
            {record.cluster_id && <div><dt>Cluster</dt><dd>{record.cluster_id}</dd></div>}
          </dl>
          <div className="rc-verification">
            <span className={fromArchive ? "verified" : "summary-only"}>{fromArchive ? "已匹配本次调查归档" : "来自事件脉络摘要"}</span>
            <p>仅校验 KU 引用与归档匹配，不等同于外部事实核验。</p>
          </div>
          {record.event_data_type === "streaming_snapshot" && <p className="rc-inline-warning">流式快照可能已经变化，不应单独承载因果关系。</p>}
        </>
      ) : (
        <p>这条旧会话只保留了 KU ID，无法还原事件描述和数据类型。</p>
      )}
    </article>
  );
}
