import { useMemo, useState, type Ref } from "react";
import type { EvidenceRecord, ExplorationSummary } from "../types";
import {
  buildEvidenceIndex,
  createFindingFollowUpPrompt,
  createRelationFollowUpPrompt,
  formatEventDate,
  suggestRelationQuestions,
  CONFIDENCE_LABELS,
  RELATION_LABELS,
  type ResearchPath,
} from "./model";

export type ResearchSelection =
  | { type: "finding"; findingId: string }
  | { type: "node"; pathIndex: number; nodeIndex: number }
  | { type: "edge"; pathIndex: number; edgeIndex: number };

interface Props {
  summary: ExplorationSummary;
  paths: ResearchPath[];
  evidenceIndex: ReturnType<typeof buildEvidenceIndex>;
  selection: ResearchSelection | null;
  onSelectionChange: (selection: ResearchSelection) => void;
  onFollowUp?: (prompt: string) => void;
  /** 移动端选中证据后把面板滚动到可视区 */
  scrollRef?: Ref<HTMLElement>;
}

const DATA_TYPE_LABELS: Record<string, string> = {
  structural_fact: "结构性事实",
  streaming_snapshot: "流式快照",
  aggregate_metric: "聚合指标",
  unknown: "未分类",
};

export function ResearchEvidencePanel({
  summary, paths, evidenceIndex, selection, onSelectionChange, onFollowUp, scrollRef,
}: Props) {
  const [tab, setTab] = useState<"evidence" | "assistant">("evidence");
  const [question, setQuestion] = useState("");
  const [copied, setCopied] = useState(false);

  const finding = selection && selection.type === "finding"
    ? (Array.isArray(summary?.findings) ? summary.findings : []).find((item) => item.id === selection.findingId)
    : undefined;
  const path = selection && selection.type !== "finding" ? paths[selection.pathIndex] : undefined;
  // 边的 index 是原始 relationship 下标，过滤无效边后不连续，必须按 index 查找而不是按数组位置
  const edge = path && selection && selection.type === "edge"
    ? path.edges.find((item) => item.index === selection.edgeIndex)
    : undefined;
  const node = path && selection && selection.type === "node"
    ? path.nodes.find((item) => item.index === selection.nodeIndex)
    : undefined;
  const relatedFindingIds = finding
    ? [finding.id]
    : Array.isArray(path?.source_finding_ids) ? path.source_finding_ids : [];
  const suggested = useMemo(() => {
    if (path && edge) return suggestRelationQuestions(path, edge);
    if (finding) {
      return [
        "这些证据中，哪些直接支持结论，哪些只是实体或时间上的关联？",
        "有哪些相反证据会削弱这条发现？",
        "结论中哪些是已发生事实，哪些是预测或推断？",
      ];
    }
    return [
      "本次调查最重要的证据缺口是什么？",
      "哪些结论只是时序相邻，不能视为因果？",
      "哪些实体或时间范围仍未覆盖？",
    ];
  }, [path, edge, finding]);
  const prompt = edge && path
    ? createRelationFollowUpPrompt(summary, path, edge)
    : finding
      ? createFindingFollowUpPrompt(summary, finding)
      : "";

  function applySuggested(value: string) {
    setQuestion(value);
    setTab("assistant");
  }

  async function copyQuestion() {
    if (!question.trim()) return;
    try {
      await navigator.clipboard.writeText(question);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }

  return (
    <aside className="research-inspector" aria-label="证据与研究助手" ref={scrollRef}>
      <div className="research-inspector-tabs" role="tablist" aria-label="右侧面板">
        <button role="tab" aria-selected={tab === "evidence"} onClick={() => setTab("evidence")}>证据详情</button>
        <button role="tab" aria-selected={tab === "assistant"} onClick={() => setTab("assistant")}>AI 研究助手</button>
      </div>

      {tab === "evidence" ? (
        <div className="research-inspector-content" role="tabpanel">
          {!selection ? (
            <div className="research-empty">
              <span className="research-empty-mark">i</span>
              <h3>从一条证据开始核验</h3>
              <p>在报告中点击“查看证据”，或在关系路径中选择一条边或一个事件。</p>
            </div>
          ) : (
            <>
              <div className="research-selection-kicker">
                {finding ? "发现证据" : node ? "事件证据" : "关系证据"}
                <span>{finding ? `${(finding.evidence ?? []).length} 个 KU` : node ? "1 个 KU" : "2 个事件"}</span>
              </div>

              {finding && (
                <>
                  <h3 className="research-selection-title">{finding.statement}</h3>
                  <div className="research-selection-meta">
                    <span>{CONFIDENCE_LABELS[finding.confidence]}置信度</span>
                    <span>发现 ID {String(finding.id).slice(-8)}</span>
                  </div>
                  <p className="research-selection-note">{finding.relation_to_goal}</p>
                </>
              )}

              {edge && path && (
                <>
                  <div className={`research-relation-badge relation-${edge.type}`}>
                    {RELATION_LABELS[edge.type]}
                  </div>
                  <h3 className="research-selection-title">
                    {path.nodes.find((item) => item.index === edge.from_idx)?.event.entity}
                    <span aria-hidden="true"> → </span>
                    {path.nodes.find((item) => item.index === edge.to_idx)?.event.entity}
                  </h3>
                  <div className="research-reasoning">
                    <span>模型关系理由</span>
                    <p>{edge.reasoning || "未提供关系理由"}</p>
                  </div>
                  <p className="research-selection-note">该关系由调查模型生成。时序相邻和实体共现本身不等于因果或已确认的业务关系。</p>
                </>
              )}

              {node && (
                <>
                  <h3 className="research-selection-title">{node.event.entity}</h3>
                  <p className="research-selection-note">已选中路径中的单个事件，可核对归档内容与模型摘要是否一致。</p>
                </>
              )}

              <div className="research-evidence-list">
                {(finding?.evidence ?? []).map((kuId) => {
                  const record = evidenceIndex.get(kuId);
                  return <EvidenceCard key={kuId} kuId={kuId} record={record} />;
                })}
                {edge && path && [edge.from_idx, edge.to_idx].map((eventIndex, position) => {
                  const event = path.nodes.find((item) => item.index === eventIndex)?.event;
                  if (!event) return null;
                  const record = evidenceIndex.get(event.ku_id);
                  return <EvidenceCard key={`${position}-${event.ku_id}`} kuId={event.ku_id} record={record} />;
                })}
                {node && (
                  <EvidenceCard kuId={node.event.ku_id} record={evidenceIndex.get(node.event.ku_id)} />
                )}
              </div>

              {relatedFindingIds.length > 0 && (
                <div className="research-linked-findings">
                  <span>关联发现</span>
                  {relatedFindingIds.map((id) => {
                    const linked = (Array.isArray(summary?.findings) ? summary.findings : []).find((item) => item.id === id);
                    return linked ? (
                      <button key={id} onClick={() => onSelectionChange({ type: "finding", findingId: id })}>
                        {linked.statement}
                      </button>
                    ) : <span key={id} className="research-muted">发现 {String(id).slice(-8)} 未包含在摘要中</span>;
                  })}
                </div>
              )}

              {(prompt && (finding || edge)) && (
                <button className="research-button research-button-secondary" onClick={() => applySuggested(prompt)}>
                  基于这条{finding ? "发现" : "关系"}继续追问
                </button>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="research-inspector-content research-assistant" role="tabpanel">
          <div className="research-assistant-intro">
            <span className="research-ai-mark" aria-hidden="true">AI</span>
            <div>
              <h3>带着证据追问</h3>
              <p>问题会附带当前选中的发现或关系，并回到原会话中发送。</p>
            </div>
          </div>
          {(finding || edge || node) && (
            <div className="research-context-card">
              <span>当前上下文</span>
              <p>{finding?.statement ?? (edge ? `${path?.title ?? ""} · ${RELATION_LABELS[edge.type]}` : node?.event.description)}</p>
            </div>
          )}
          <div className="research-question-list">
            {suggested.map((item) => (
              <button key={item} onClick={() => applySuggested(item)}>{item}<span aria-hidden="true">↗</span></button>
            ))}
          </div>
          <label className="research-question-label" htmlFor="research-followup">你的追问</label>
          <textarea
            id="research-followup"
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            placeholder="例如：这条关系有直接证据，还是只来自时间顺序？"
            rows={7}
          />
          <p className="research-assistant-note">
            追问会先回填到输入框，不会自动发送或消耗额度。发送前可继续修改。
          </p>
          <button
            className="research-button"
            disabled={!question.trim()}
            onClick={() => onFollowUp ? onFollowUp(question.trim()) : copyQuestion()}
          >
            {onFollowUp ? "回填到原会话" : "复制追问内容"}
          </button>
          {!onFollowUp && (
            <button className="research-button research-button-secondary" disabled={!question.trim()} onClick={copyQuestion}>
              {copied ? "已复制" : "复制问题"}
            </button>
          )}
        </div>
      )}
    </aside>
  );
}

function EvidenceCard({ kuId, record }: {
  kuId: string;
  record: EvidenceRecord | undefined;
}) {
  if (!record) {
    return (
      <article className="research-evidence-card research-evidence-missing">
        <div className="research-evidence-heading"><span>证据正文未保存</span></div>
        <code>{kuId}</code>
        <p>这条旧会话只保留了 KU ID，无法还原事件描述和数据类型。</p>
      </article>
    );
  }
  const fromArchive = record.source_step !== undefined || record.event_data_type !== undefined;
  return (
    <article className="research-evidence-card">
      <div className="research-evidence-heading">
        <span>{record.entity || "实体未提供"}</span>
        <span>{formatEventDate(record.timestamp)}</span>
      </div>
      <code>{kuId}</code>
      <p className="research-evidence-description">{record.description || "上游未提供事件描述"}</p>
      <dl className="research-evidence-facts">
        <div><dt>事件类型</dt><dd>{record.event_type || "未提供"}</dd></div>
        <div><dt>数据分类</dt><dd>{DATA_TYPE_LABELS[record.event_data_type ?? "unknown"]}</dd></div>
        {record.cluster_id && <div><dt>Cluster</dt><dd>{record.cluster_id}</dd></div>}
      </dl>
      <div className="research-verification">
        <span className={fromArchive ? "verified" : "summary-only"}>{fromArchive ? "已匹配本次调查归档" : "来自事件脉络摘要"}</span>
        <p>仅校验 KU 引用与归档匹配，不等同于外部事实核验。上游未提供来源名称与原文链接。</p>
      </div>
      {record.event_data_type === "streaming_snapshot" && (
        <p className="research-inline-warning">流式快照可能已经变化，不应单独承载因果关系。</p>
      )}
    </article>
  );
}
