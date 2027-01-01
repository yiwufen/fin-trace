// 原文链接 — 渲染端协议白名单：只有 http / https 绝对地址才生成 <a href>，新标签页带 rel="noopener noreferrer"
// javascript: / data: / 协议相对 // / 相对路径 / 反斜杠 / 控制字符等一律不生成 href，只显示来源文字
import type { ReactNode } from "react";
import { NO_SOURCE_URL_TEXT, safeSourceUrl } from "../format";

export interface SourceLinkProps {
  /** 上游原始 source_url（任意类型，由 safeSourceUrl 判定） */
  url: unknown;
  /** 来源名称文字；没有可用链接时仍显示，便于核对来源 */
  name?: string | null;
  /** 有链接且没有来源名时的锚文本 */
  linkText?: string;
  /** 没有可用链接时括号内的提示 */
  missingText?: string;
  /** 锚点 / 文字的附加样式 */
  className?: string;
}

export function SourceLink({ url, name, linkText = "查看原文", missingText = NO_SOURCE_URL_TEXT, className }: SourceLinkProps): ReactNode {
  const href = safeSourceUrl(url);
  const label = typeof name === "string" && name.trim() ? name.trim() : null;
  if (href) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className={`text-blue-600 underline underline-offset-2 hover:text-blue-800 break-all ${className ?? ""}`}
      >
        {label ?? linkText}
      </a>
    );
  }
  return (
    <span className={`text-gray-500 ${className ?? ""}`}>
      {label ?? "上游未提供"}
      <span className="text-gray-400">（{missingText}）</span>
    </span>
  );
}
