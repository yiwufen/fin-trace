// 实体下钻上下文 — 登录且有情报模块的工作区才把实体渲染为可点击，其余场景保持文字
import { createContext, useContext } from "react";

export interface EntityLinkContextValue {
  /** 情报模块可用且位于登录工作区 */
  enabled: boolean;
  /** 当前路径：跳转档案时作为 ?from= 来源，返回时回到同一报告 */
  from: string;
}

export const EntityLinkContext = createContext<EntityLinkContextValue>({ enabled: false, from: "" });

export function useEntityLinkContext(): EntityLinkContextValue {
  return useContext(EntityLinkContext);
}
