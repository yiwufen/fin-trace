// 工作空间上下文 — 登录态、客户端导航与调查草稿入口
import { createContext, useContext } from "react";
import type { AccountUser, UserSessionSummary } from "../api";

export interface MeResponse {
  user: AccountUser;
  sessions: UserSessionSummary[];
  /** 情报模块是否可用（服务端 /me 下发；旧后端缺省视为关闭） */
  intelligence_enabled?: boolean;
  /** 间接关联提醒是否开启 */
  intelligence_indirect?: boolean;
}

export interface WorkspaceActions {
  navigate: (path: string, options?: { replace?: boolean }) => void;
  /** 从情报生成调查草稿：新建会话并预填输入框，不自动发送 */
  startResearch: (draft: string, title?: string) => Promise<void>;
  researchBusy: boolean;
  refreshMe: () => Promise<void>;
}

export const MeContext = createContext<MeResponse | null>(null);
export const WorkspaceContext = createContext<WorkspaceActions | null>(null);

export function useMe(): MeResponse {
  const value = useContext(MeContext);
  if (!value) throw new Error("MeContext 未提供");
  return value;
}

export function useWorkspace(): WorkspaceActions {
  const value = useContext(WorkspaceContext);
  if (!value) throw new Error("WorkspaceContext 未提供");
  return value;
}
