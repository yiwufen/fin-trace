// Webhook URL 强安全校验、DNS-pinned 防 SSRF 与敏感信息脱敏

import dns from "node:dns";
import https from "node:https";
import net from "node:net";

export type WebhookChannel = "feishu" | "wecom";

export const FEISHU_BUILTIN_HOSTS: ReadonlySet<string> = new Set([
  "open.feishu.cn",
  "open.larksuite.com",
]);

export const WECOM_BUILTIN_HOSTS: ReadonlySet<string> = new Set([
  "qyapi.weixin.qq.com",
]);

export const ALL_BUILTIN_WEBHOOK_HOSTS: ReadonlySet<string> = new Set([
  ...FEISHU_BUILTIN_HOSTS,
  ...WECOM_BUILTIN_HOSTS,
]);

export interface DnsLookupAddress {
  address: string;
  family: number;
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<DnsLookupAddress[]>;

export class SsrfError extends Error {
  readonly retryable = false;
  constructor(message: string) {
    super(message);
    this.name = "SsrfError";
  }
}

export class WebhookTransportError extends Error {
  readonly retryable: boolean;
  readonly httpStatus: number | null;
  constructor(message: string, options: { retryable: boolean; httpStatus?: number | null }) {
    super(message);
    this.name = "WebhookTransportError";
    this.retryable = options.retryable;
    this.httpStatus = options.httpStatus ?? null;
  }
}

export interface ValidatedWebhookTarget {
  url: string;
  parsed: URL;
  hostname: string;
  resolvedIp: string;
  family: number;
}

const DOMAIN_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MAX_URL_LENGTH = 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return true;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = nums;
  if (a === 0) return true;                            // 0.0.0.0/8
  if (a === 10) return true;                           // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true;   // 100.64.0.0/10
  if (a === 127) return true;                          // 127.0.0.0/8
  if (a === 169 && b === 254) return true;             // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true;    // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true;    // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true;    // 192.0.2.0/24
  if (a === 192 && b === 168) return true;             // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true;// 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true;  // 203.0.113.0/24
  if (a >= 224) return true;                           // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

function expandIpv6(raw: string): number[] | null {
  const ip = raw.toLowerCase().split("%")[0];
  // Handle IPv4-embedded suffix like ::ffff:127.0.0.1
  const lastColon = ip.lastIndexOf(":");
  let normalized = ip;
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const ipv4Part = ip.slice(lastColon + 1);
    if (net.isIPv4(ipv4Part) === false) return null;
    const octets = ipv4Part.split(".").map((n) => Number(n));
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && missing < 0) return null;
  const groups = halves.length === 2
    ? [...left, ...Array<string>(missing).fill("0"), ...right]
    : left;
  if (groups.length !== 8) return null;
  const values: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    values.push(parseInt(g, 16));
  }
  return values;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, "");
  const version = net.isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version !== 6) return true;
  const groups = expandIpv6(ip);
  if (!groups) return true;
  // ::/96（涵盖 ::/128、::1/128 及已弃用 IPv4-compatible ::0.0.0.0/96 如 ::127.0.0.1）
  if (groups.slice(0, 6).every((g) => g === 0)) return true;
  // ::ffff:0:0/96 (IPv4-mapped IPv6) -> 解包检查 IPv4
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const a = (groups[6] >> 8) & 0xff;
    const b = groups[6] & 0xff;
    const c = (groups[7] >> 8) & 0xff;
    const d = groups[7] & 0xff;
    return isPrivateIpv4(`${a}.${b}.${c}.${d}`);
  }
  // 64:ff9b::/96 与 64:ff9b:1::/48 (NAT64 过渡前缀)
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && (groups[2] === 0x0001 || groups.slice(2, 6).every((g) => g === 0))) {
    return true;
  }
  // 100::/64 (RFC 6666 Discard-Only)
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true;
  // 2001::/32 (Teredo 隧道过渡前缀)
  if (groups[0] === 0x2001 && groups[1] === 0x0000) return true;
  // 2002::/16 (6to4 过渡前缀)
  if (groups[0] === 0x2002) return true;
  // fc00::/7 (unique local)
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (link-local)
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  // fec0::/10 (已弃用 site-local)
  if ((groups[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (multicast)
  if ((groups[0] & 0xff00) === 0xff00) return true;
  // 2001:db8::/32 (documentation)
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;
  return false;
}

const defaultLookup: DnsLookupFn = async (hostname, options) => {
  const records = await dns.promises.lookup(hostname, options);
  return records.map((r) => ({ address: r.address, family: r.family }));
};

function allowedHostsForChannel(channel: WebhookChannel, configuredHosts?: readonly string[]): Set<string> {
  const allowed = new Set<string>(channel === "feishu" ? FEISHU_BUILTIN_HOSTS : WECOM_BUILTIN_HOSTS);
  for (const raw of configuredHosts ?? []) {
    const host = raw.trim().toLowerCase().replace(/\.$/, "");
    if (!host) continue;
    // 内置官方域名严格按通道隔离；仅额外配置的扩展域名同时允许用于通道代理
    if (!ALL_BUILTIN_WEBHOOK_HOSTS.has(host)) {
      allowed.add(host);
    }
  }
  return allowed;
}

export async function validateWebhookUrl(
  rawUrl: string,
  channel: WebhookChannel,
  options: {
    allowedHosts?: readonly string[];
    lookup?: DnsLookupFn;
  } = {},
): Promise<ValidatedWebhookTarget> {
  if (typeof rawUrl !== "string") {
    throw new SsrfError("Webhook 地址不能为空");
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) {
    throw new SsrfError("Webhook 地址为空或超过最大长度限制");
  }
  if (/[\r\n\t\0\s]/.test(trimmed)) {
    throw new SsrfError("Webhook 地址包含非法空白或控制字符");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SsrfError("Webhook 地址格式无效");
  }

  if (parsed.protocol !== "https:") {
    throw new SsrfError("Webhook 仅允许使用 HTTPS 协议");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new SsrfError("Webhook 地址禁止包含用户名或密码信息");
  }
  if (parsed.port !== "" && parsed.port !== "443") {
    throw new SsrfError("Webhook 仅允许使用默认 443 端口");
  }

  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!rawHost || net.isIP(rawHost) !== 0 || !DOMAIN_LABEL_PATTERN.test(rawHost)) {
    throw new SsrfError("Webhook 地址禁止直接使用 IP 或非法域名");
  }

  const allowed = allowedHostsForChannel(channel, options.allowedHosts);
  if (!allowed.has(rawHost)) {
    const channelLabel = channel === "feishu" ? "飞书" : "企业微信";
    throw new SsrfError(`${channelLabel} Webhook 域名不在允许白名单中`);
  }

  if (channel === "feishu" && FEISHU_BUILTIN_HOSTS.has(rawHost)) {
    const prefix = "/open-apis/bot/v2/hook/";
    if (!parsed.pathname.startsWith(prefix) || parsed.pathname.length <= prefix.length) {
      throw new SsrfError("飞书 Webhook 路径必须以 /open-apis/bot/v2/hook/ 开头并包含有效 Hook ID");
    }
  }
  if (channel === "wecom" && WECOM_BUILTIN_HOSTS.has(rawHost)) {
    const key = parsed.searchParams.get("key")?.trim();
    if (parsed.pathname !== "/cgi-bin/webhook/send" || !key) {
      throw new SsrfError("企业微信 Webhook 路径必须为 /cgi-bin/webhook/send 且包含有效 key 参数");
    }
  }

  const lookup = options.lookup ?? defaultLookup;
  let records: DnsLookupAddress[];
  try {
    records = await lookup(rawHost, { all: true, verbatim: true });
  } catch {
    throw new SsrfError("无法解析 Webhook 域名");
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new SsrfError("Webhook 域名未返回有效 IP 记录");
  }
  for (const record of records) {
    if (!record.address || isPrivateOrReservedIp(record.address)) {
      throw new SsrfError("Webhook 域名解析到内网或保留 IP，已安全拦截");
    }
  }

  const chosen = records[0];
  return {
    url: trimmed,
    parsed,
    hostname: rawHost,
    resolvedIp: chosen.address,
    family: chosen.family === 6 ? 6 : 4,
  };
}

export interface PinnedHttpsOptions {
  timeoutMs?: number;
  /** 仅用于本地确定性单测对接 Mock HTTPS Server，生产路径固定不传 */
  portOverride?: number;
  rejectUnauthorized?: boolean;
}

export function sendPinnedHttpsJson(
  target: ValidatedWebhookTarget,
  payload: unknown,
  options: PinnedHttpsOptions = {},
): Promise<{ statusCode: number; bodyText: string }> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const body = JSON.stringify(payload);
  const bodyLength = Buffer.byteLength(body, "utf-8");

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, result?: { statusCode: number; bodyText: string }) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(result!);
    };

    const req = https.request(
      {
        hostname: target.hostname,
        port: options.portOverride ?? 443,
        path: `${target.parsed.pathname}${target.parsed.search}`,
        method: "POST",
        servername: target.hostname,
        rejectUnauthorized: options.rejectUnauthorized ?? true,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": String(bodyLength),
          "User-Agent": "fin-trace-notifier/1.0",
        },
        // 连接固定到已校验的 IP，彻底防 DNS Rebinding
        lookup: ((
          _hostname: string,
          lookupOpts: dns.LookupOptions | ((err: NodeJS.ErrnoException | null, address: string, family: number) => void),
          cb?: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void,
        ) => {
          const callback = typeof lookupOpts === "function" ? lookupOpts : cb;
          const wantsAll = typeof lookupOpts === "object" && lookupOpts !== null && lookupOpts.all === true;
          if (!callback) return;
          if (wantsAll) {
            (callback as unknown as (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void)(
              null,
              [{ address: target.resolvedIp, family: target.family }],
            );
          } else {
            (callback as unknown as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
              null,
              target.resolvedIp,
              target.family,
            );
          }
        }) as typeof dns.lookup,
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode >= 300 && statusCode < 400) {
          res.resume();
          req.destroy();
          finish(new WebhookTransportError("Webhook 拒绝跟随重定向", { retryable: false, httpStatus: statusCode }));
          return;
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            res.destroy();
            req.destroy();
            finish(new WebhookTransportError("Webhook 响应体超过大小限制", { retryable: false, httpStatus: statusCode }));
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          finish(null, { statusCode, bodyText: Buffer.concat(chunks).toString("utf-8") });
        });
        res.on("error", (err) => {
          finish(new WebhookTransportError(sanitizeSensitiveText(err.message), { retryable: true, httpStatus: statusCode }));
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish(new WebhookTransportError("Webhook 请求超时", { retryable: true }));
    });
    req.on("error", (err) => {
      finish(new WebhookTransportError(sanitizeSensitiveText(err.message), { retryable: true }));
    });

    req.write(body);
    req.end();
  });
}

export async function postWebhookJson(
  rawUrl: string,
  channel: WebhookChannel,
  payload: unknown,
  options: {
    allowedHosts?: readonly string[];
    lookup?: DnsLookupFn;
    timeoutMs?: number;
  } = {},
): Promise<{ statusCode: number; bodyText: string }> {
  const target = await validateWebhookUrl(rawUrl, channel, {
    allowedHosts: options.allowedHosts,
    lookup: options.lookup,
  });
  return sendPinnedHttpsJson(target, payload, { timeoutMs: options.timeoutMs });
}

function maskToken(token: string): string {
  const clean = token.trim();
  if (clean.length <= 8) return "****";
  return `${clean.slice(0, 4)}****${clean.slice(-4)}`;
}

/** 前端回显脱敏：绝不返回完整 Webhook Token / Key */
export function maskWebhookUrl(rawUrl: string | null | undefined, channel: WebhookChannel): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (channel === "feishu") {
      const idx = parsed.pathname.lastIndexOf("/");
      if (idx >= 0 && idx < parsed.pathname.length - 1) {
        const prefix = parsed.pathname.slice(0, idx + 1);
        const token = parsed.pathname.slice(idx + 1);
        return `${parsed.origin}${prefix}${maskToken(token)}`;
      }
      return `${parsed.origin}/****`;
    }
    const key = parsed.searchParams.get("key");
    if (key) {
      return `${parsed.origin}${parsed.pathname}?key=${maskToken(key)}`;
    }
    return `${parsed.origin}${parsed.pathname}?****`;
  } catch {
    return "****";
  }
}

/** 擦除日志与错误信息中可能包含的 Webhook Token、签名、SMTP 凭据 */
export function sanitizeSensitiveText(input: string): string {
  return input
    .replace(/(\/hook\/)[A-Za-z0-9._-]+/gi, "$1****")
    .replace(/([?&]key=)[^&\s"'<>]+/gi, "$1****")
    .replace(/([?&]sign=)[^&\s"'<>]+/gi, "$1****")
    .replace(/("sign"\s*:\s*")[^"]+(")/gi, "$1****$2")
    .replace(/(AUTH\s+(?:PLAIN|LOGIN)\s+)[^\r\n]+/gi, "$1****")
    .replace(/(Bearer\s+)[^\s"']+/gi, "$1****");
}
