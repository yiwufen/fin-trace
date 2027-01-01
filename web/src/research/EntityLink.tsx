// 结构化实体下钻组件 — 点击实体名 → 4A 搜索 → 唯一核验直达档案，否则列出候选让用户选择
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { EntityCandidate, EntitySearchResponse } from "../intelligence/types";
import { intelligenceApi, errorMessage } from "../intelligence/api";
import {
  candidateCodeLabel, candidateFullName, candidateTitle, entityTypeLabel, resolutionPresentation,
} from "../intelligence/format";
import { navigate } from "../intelligence/hooks";
import { companyPath, withFrom } from "../workspace/back";
import { EntitySearchCache, resolveEntitySearch, type EntityResolution } from "./entity-resolver";
import { useEntityLinkContext } from "./EntityLinkContext";
import "./EntityLink.css";

// 当前工作区共享一份短期缓存：同一名称的并发点击只打一次上游
const cache = new EntitySearchCache();

type LinkState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "done"; resolution?: EntityResolution; error?: string };

interface Props {
  name: string;
  /** 触发按钮的额外类名 */
  className?: string;
  /** 无情报模块时的文字类名 */
  textClassName?: string;
}

export function EntityLink({ name, className = "", textClassName = "" }: Props) {
  const ctx = useEntityLinkContext();
  const [state, setState] = useState<LinkState>({ status: "idle" });
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  // 请求序号：关闭、换路由、卸载都会让它前进，迟到的响应一律丢弃，不能改写用户已经切到的下一页
  const requestSeq = useRef(0);

  // 上下文切换（离开工作区）时丢弃未完成的候选
  useEffect(() => {
    requestSeq.current += 1;
    setState({ status: "idle" });
    setAnchor(null);
  }, [ctx.from, ctx.enabled]);
  useEffect(() => () => { requestSeq.current += 1; }, []);

  if (!ctx.enabled || !name?.trim()) return <span className={textClassName}>{name}</span>;

  function close() {
    requestSeq.current += 1;
    setAnchor(null);
    setState({ status: "idle" });
  }

  async function activate() {
    if (state.status === "loading") return;
    if (anchor) { close(); return; }
    const seq = ++requestSeq.current;
    setState({ status: "loading" });
    setAnchor(triggerRef.current?.getBoundingClientRect() ?? null);
    try {
      const search = await cache.lookup(name, (): Promise<EntitySearchResponse> => intelligenceApi.searchEntities(name));
      if (seq !== requestSeq.current) return;
      const resolution = resolveEntitySearch(search, name);
      if (resolution.kind === "unique") {
        close();
        navigate(withFrom(companyPath(resolution.candidate.id), ctx.from));
        return;
      }
      setState({ status: "done", resolution });
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setState({ status: "done", error: errorMessage(err, "搜索公司失败，请稍后重试") });
    }
  }

  function open(candidate: EntityCandidate) {
    close();
    navigate(withFrom(companyPath(candidate.id), ctx.from));
  }

  const open_ = !!anchor;
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`entity-link ${className}`}
        onClick={(event) => { event.stopPropagation(); void activate(); }}
        aria-haspopup="dialog"
        aria-expanded={open_}
        aria-controls={open_ ? panelId : undefined}
        title={`查看「${name}」的公司档案`}
      >
        {name}
      </button>
      {open_ && (
        <EntityPopover id={panelId} anchor={anchor} onClose={close} onRetry={() => { close(); void activate(); }}>
          {state.status === "loading" && <p className="entity-popover-hint">正在核对「{name}」的公司档案…</p>}
          {state.status === "done" && state.error && (
            <div>
              <p className="entity-popover-hint entity-popover-error">{state.error}</p>
              <button type="button" className="entity-popover-retry" onClick={() => { close(); void activate(); }}>重试</button>
            </div>
          )}
          {state.status === "done" && state.resolution?.kind === "none" && (
            <p className="entity-popover-hint">{state.resolution.message}。可先在「关注」页添加后再建立档案。</p>
          )}
          {state.status === "done" && state.resolution?.kind === "unavailable" && (
            <p className="entity-popover-hint">{state.resolution.message}</p>
          )}
          {state.status === "done" && state.resolution?.kind === "candidates" && (
            <div className="entity-popover-list">
              <p className="entity-popover-hint">{state.resolution.message}</p>
              {state.resolution.candidates.map(({ candidate, listedHighlight }) => {
                const resolution = resolutionPresentation(candidate.resolution_status);
                return (
                  <button
                    key={candidate.id}
                    type="button"
                    className="entity-candidate"
                    disabled={!candidate.subscribable}
                    onClick={() => open(candidate)}
                    title={candidate.subscribable ? "打开公司档案" : candidate.blocked_reason ?? resolution.hint}
                  >
                    <span className="entity-candidate-head">
                      <span className="entity-candidate-title">{candidateTitle(candidate)}</span>
                      {listedHighlight && <span className="entity-badge entity-badge-listed">上市主体</span>}
                      <span className={`entity-badge entity-badge-${resolution.tone}`}>{resolution.label}</span>
                      <span className="entity-candidate-type">{entityTypeLabel(candidate.entity_type)}</span>
                    </span>
                    {candidateFullName(candidate) && <span className="entity-candidate-full">{candidateFullName(candidate)}</span>}
                    {candidateCodeLabel(candidate) && <span className="entity-candidate-code">{candidateCodeLabel(candidate)}</span>}
                    {!candidate.subscribable && <span className="entity-candidate-blocked">{candidate.blocked_reason ?? "暂不支持打开档案"}</span>}
                  </button>
                );
              })}
            </div>
          )}
        </EntityPopover>
      )}
    </>
  );
}

function EntityPopover({ id, anchor, onClose, onRetry, children }: {
  id: string;
  anchor: DOMRect | null;
  onClose: () => void;
  onRetry: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ width: 320, height: 160 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) setBox({ width: el.offsetWidth, height: el.offsetHeight });
  }, [children]);
  useEffect(() => {
    function onKey(event: KeyboardEvent) { if (event.key === "Escape") onClose(); }
    function onPointer(event: PointerEvent) {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose();
    }
    function onLayoutChange() { onClose(); }
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("scroll", onLayoutChange, true);
    window.addEventListener("resize", onLayoutChange);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("scroll", onLayoutChange, true);
      window.removeEventListener("resize", onLayoutChange);
    };
  }, [onClose]);
  const viewport = typeof window === "undefined" ? 1024 : window.innerWidth;
  const viewportHeight = typeof window === "undefined" ? 800 : window.innerHeight;
  const left = anchor ? Math.max(8, Math.min(anchor.left, viewport - box.width - 8)) : 8;
  // 下方放不下时翻到触发按钮上方；保持 8px 视口边距
  const below = (anchor?.bottom ?? 0) + 6;
  const above = (anchor?.top ?? 0) - box.height - 6;
  const top = below + box.height > viewportHeight - 8 && above >= 8 ? Math.max(8, above) : below;
  return createPortal(
    <div
      ref={ref}
      id={id}
      role="dialog"
      aria-label="选择公司"
      className="entity-popover"
      style={{ left, top, maxWidth: Math.min(360, viewport - 16) }}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="entity-popover-actions">
        {onRetry && <button type="button" className="entity-popover-retry" onClick={onRetry}>重新搜索</button>}
        <button type="button" className="entity-popover-close" onClick={onClose} aria-label="关闭">关闭</button>
      </div>
      {children}
    </div>,
    document.body,
  );
}
