// 公开报告页凭据解析（纯函数，无 JSX / 样式依赖）
// 凭据只放在 URL 片段（#token），不会进入请求路径、查询串、服务器日志或 Referer。

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

/** 从 location.hash 取有效凭据；非法（过短 / 过长 / 含其他字符）返回 null */
export function reportTokenFromHash(hash: string): string | null {
  const value = hash.replace(/^#/, "").trim();
  return TOKEN_PATTERN.test(value) ? value : null;
}
