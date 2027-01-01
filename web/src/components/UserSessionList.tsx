// 用户会话列表 — 搜索、重命名、归档 / 恢复（#74）
// 桌面端常驻侧栏，移动端抽屉。活动与归档分开展示，空态区分「没有会话」与「搜索无结果」。
import { forwardRef, useEffect, useRef, useState, type ReactNode } from "react";
import type { UserSessionSummary } from "../api";
import { filterSessions, sessionEmptyMessage } from "./session-search";

export interface SessionListActions {
  onSelect: (id: string) => void;
  onCreate: () => void;
  onRename: (id: string, title: string) => Promise<boolean>;
  onArchive: (id: string) => Promise<void>;
  onRestore: (id: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}

interface Props {
  sessions: UserSessionSummary[];
  activeId: string | null;
  /** 正在调查的会话：不能归档 */
  runningIds: ReadonlySet<string>;
  creating: boolean;
  /** 归档列表：null 表示尚未加载 */
  archived: UserSessionSummary[] | null;
  archivedLoading: boolean;
  onLoadArchived: () => void;
  actions: SessionListActions;
  open: boolean;
  onClose: () => void;
  /** 顶部附加内容（返回情报入口） */
  headerExtra?: ReactNode;
}

export function UserSessionList({ sessions, activeId, runningIds, creating, archived, archivedLoading, onLoadArchived, actions, open, onClose, headerExtra }: Props) {
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<"active" | "archived">("active");
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const visible = filterSessions(sessions, query);
  const visibleArchived = archived ? filterSessions(archived, query) : [];

  // 切到归档页时按需加载
  useEffect(() => {
    if (tab === "archived" && archived === null) onLoadArchived();
  }, [tab, archived, onLoadArchived]);

  // 抽屉打开后把焦点放到搜索框，键盘用户可直接输入
  useEffect(() => {
    if (open) window.setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 50);
  }, [open]);

  function flash(tone: "ok" | "error", text: string) {
    setNotice({ tone, text });
    window.setTimeout(() => setNotice((current) => (current?.text === text ? null : current)), 3200);
  }

  async function rename(id: string, title: string): Promise<boolean> {
    const ok = await actions.onRename(id, title);
    flash(ok ? "ok" : "error", ok ? "已重命名" : "重命名失败：标题需为 1–80 字符");
    return ok;
  }

  async function archive(id: string) {
    try {
      await actions.onArchive(id);
      flash("ok", "已归档，可在「归档」中恢复");
    } catch (err) {
      flash("error", err instanceof Error ? err.message : "归档失败");
    }
  }

  async function restore(id: string) {
    try {
      await actions.onRestore(id);
      flash("ok", "已恢复到会话列表");
    } catch (err) {
      flash("error", err instanceof Error ? err.message : "恢复失败");
    }
  }

  async function remove(id: string) {
    try {
      await actions.onDelete(id);
    } catch (err) {
      flash("error", err instanceof Error ? err.message : "删除失败");
    }
  }

  // 空态按过滤后的数量判断：有会话但搜索无结果 → 提示搜索；确实没有会话 → 引导新建；有结果 → 不提示
  const emptyMessage = tab === "active"
    ? (visible.length === 0 ? sessionEmptyMessage(sessions.length, query) : "")
    : (archived?.length === 0 ? "没有已归档的会话" : "");

  return (
    <aside
      className={`fixed md:relative z-40 inset-y-0 left-0 w-72 max-w-[85vw] border-r border-gray-200 bg-white flex flex-col shrink-0 transition-transform duration-300 ease-in-out ${
        open ? "translate-x-0" : "-translate-x-full md:translate-x-0"
      }`}
      style={{ paddingTop: "env(safe-area-inset-top, 0px)" }}
      aria-label="会话列表"
      data-testid="session-list"
    >
      <div className="p-3 border-b border-gray-200 space-y-2">
        {headerExtra}
        <div className="flex items-center gap-2">
          <label className="relative flex-1 min-w-0">
            <span className="sr-only">搜索会话标题</span>
            <svg className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-4.35-4.35M17 11a6 6 0 11-12 0 6 6 0 0112 0z" /></svg>
            <input
              ref={inputRef}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索会话标题"
              className="w-full min-h-10 pl-8 pr-3 py-1.5 text-sm border border-gray-200 rounded-lg bg-gray-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
              autoComplete="off"
            />
          </label>
          <button
            type="button"
            onClick={actions.onCreate}
            disabled={creating}
            className="min-h-10 shrink-0 px-3 py-1.5 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 disabled:opacity-50 transition-colors"
          >
            {creating ? "…" : "新会话"}
          </button>
        </div>
        <div className="flex items-center gap-1" role="tablist" aria-label="会话分组">
          <TabButton active={tab === "active"} onClick={() => setTab("active")}>会话 <span className="text-gray-400">{sessions.length}</span></TabButton>
          <TabButton active={tab === "archived"} onClick={() => setTab("archived")}>归档 {archived ? <span className="text-gray-400">{archived.length}</span> : null}</TabButton>
          <button type="button" onClick={onClose} className="md:hidden ml-auto min-h-9 px-2 rounded text-sm text-gray-500 hover:bg-gray-100" aria-label="关闭会话列表">关闭</button>
        </div>
      </div>

      {notice && (
        <p className={`mx-3 mt-2 px-3 py-1.5 rounded-lg text-xs ${notice.tone === "ok" ? "bg-emerald-50 text-emerald-700" : "bg-red-50 text-red-700"}`} role="status">{notice.text}</p>
      )}

      <div className="flex-1 overflow-y-auto scrollbar-none" role={tab === "active" ? "list" : "list"} aria-busy={tab === "archived" && archivedLoading}>
        {tab === "active" && visible.map((session, index) => (
          <SessionRow
            key={session.id}
            session={session}
            active={session.id === activeId}
            running={runningIds.has(session.id)}
            deletable={sessions.length > 1 && index !== 0}
            onSelect={() => actions.onSelect(session.id)}
            onRename={rename}
            onArchive={archive}
            onDelete={remove}
          />
        ))}
        {tab === "archived" && ((archived === null || archivedLoading) ? (
          <p className="p-4 text-sm text-gray-400 text-center">正在读取归档…</p>
        ) : visibleArchived.map((session) => (
          <SessionRow
            key={session.id}
            session={session}
            active={session.id === activeId}
            running={false}
            archived
            deletable={false}
            onSelect={() => actions.onSelect(session.id)}
            onRename={rename}
            onArchive={archive}
            onRestore={restore}
          />
        )))}
        {emptyMessage && <p className="p-4 text-sm text-gray-400 text-center" data-testid="session-empty">{emptyMessage}</p>}
      </div>
    </aside>
  );
}

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={`min-h-9 px-3 rounded-md text-sm transition-colors ${active ? "bg-gray-100 text-gray-900 font-medium" : "text-gray-500 hover:bg-gray-50"}`}
    >
      {children}
    </button>
  );
}

function SessionRow({ session, active, running, archived, deletable, onSelect, onRename, onArchive, onRestore, onDelete }: {
  session: UserSessionSummary;
  active: boolean;
  running: boolean;
  archived?: boolean;
  deletable: boolean;
  onSelect: () => void;
  onRename: (id: string, title: string) => Promise<boolean>;
  onArchive: (id: string) => Promise<void>;
  onRestore?: (id: string) => Promise<void>;
  onDelete?: (id: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(session.title);
  const [busy, setBusy] = useState(false);
  const renameButton = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => { if (editing) { setDraft(session.title); input.current?.focus(); input.current?.select(); } }, [editing, session.title]);

  // 回车与失焦共用：空标题或超长不提交，标题未变直接退出编辑
  async function commit(): Promise<void> {
    const title = draft.trim();
    if (!title || title.length > 80) return;
    if (title === session.title) { cancel(); return; }
    if (busy) return;
    setBusy(true);
    await onRename(session.id, title);
    setBusy(false);
    setEditing(false);
    renameButton.current?.focus();
  }

  function cancel() {
    setEditing(false);
    renameButton.current?.focus();
  }

  return (
    <div
      className={`group border-b border-gray-100 ${active ? "bg-blue-50 border-l-2 border-l-blue-600" : "border-l-2 border-l-transparent hover:bg-gray-50"}`}
      role="listitem"
      data-active={active}
      data-session-id={session.id}
    >
      {editing ? (
        <form onSubmit={(event) => { event.preventDefault(); void commit(); }} className="px-3 py-2">
          <label className="sr-only">会话标题</label>
          <input
            ref={input}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => { void commit(); }}
            onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancel(); } }}
            maxLength={80}
            aria-invalid={draft.trim().length === 0}
            className="w-full min-h-9 px-2 py-1 text-sm border border-blue-400 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
          <p className="mt-1 text-xs text-gray-500">回车保存 · Esc 取消 · 1–80 字符</p>
        </form>
      ) : (
        <div className="flex items-start gap-1 pr-2">
          <button
            type="button"
            onClick={onSelect}
            className="flex-1 min-w-0 text-left px-3 py-2.5 cursor-pointer"
            aria-current={active ? "true" : undefined}
          >
            <span className="block text-sm text-gray-800 truncate">
              {running && <span className="inline-block w-1.5 h-1.5 rounded-full bg-blue-500 mr-1.5 animate-pulse align-middle" aria-label="调查进行中" />}
              {session.title || "未命名会话"}
            </span>
            <span className="block text-xs text-gray-400 mt-0.5">
              {archived && session.archived_at ? `归档于 ${formatTime(session.archived_at)}` : formatTime(session.updated_at)}
            </span>
          </button>
          <div className="flex shrink-0 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 transition-opacity">
            <IconButton label="重命名" onClick={() => setEditing(true)} ref={renameButton}>
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" /></svg>
            </IconButton>
            {archived ? (
              <IconButton label="恢复到会话列表" onClick={() => void onRestore?.(session.id)}>
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h10a4 4 0 110 8H9m-6-8l4-4m-4 4l4 4" /></svg>
              </IconButton>
            ) : (
              <IconButton
                label={running ? "调查进行中，结束后可归档" : "归档"}
                disabled={running}
                onClick={() => { if (confirm(`归档「${session.title}」？历史与报告地址保留，可随时在「归档」中恢复。`)) void onArchive(session.id); }}
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4" /></svg>
              </IconButton>
            )}
            {onDelete && deletable && (
              <IconButton label="删除会话" danger onClick={() => { if (confirm("确认删除此会话？对话记录将无法恢复，已分享的链接也会失效。")) void onDelete(session.id); }}>
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
              </IconButton>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

const IconButton = forwardRef<HTMLButtonElement, { label: string; onClick: () => void; disabled?: boolean; danger?: boolean; children: ReactNode }>(function IconButton({ label, onClick, disabled, danger, children }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={(event) => { event.stopPropagation(); onClick(); }}
      className={`min-h-9 min-w-9 p-2 rounded-md text-gray-400 hover:bg-gray-100 transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${danger ? "hover:text-red-600" : "hover:text-gray-700"}`}
    >
      {children}
    </button>
  );
});

function formatTime(iso: string): string {
  const d = new Date(iso);
  const diff = Date.now() - d.getTime();
  if (!Number.isFinite(diff)) return "";
  if (diff < 60000) return "刚刚";
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  return d.toLocaleDateString("zh-CN");
}
