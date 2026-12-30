// 零第三方依赖轻量 SMTP 客户端（基于 Node 22 内置 node:net + node:tls）
// 支持 SMTPS (465) 与 STARTTLS (587)、AUTH PLAIN / LOGIN、RFC 2047 UTF-8 编码与 multipart/alternative Base64

import net from "node:net";
import tls from "node:tls";
import { randomUUID } from "node:crypto";
import { sanitizeSensitiveText } from "./ssrf.js";

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  from: string;
  from_name: string;
  timeout_ms: number;
}

export interface SmtpMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface SmtpSendResult {
  messageId: string;
}

export type SmtpSender = (config: SmtpConfig, message: SmtpMessage) => Promise<SmtpSendResult>;

export class SmtpError extends Error {
  readonly code: number | null;
  readonly retryable: boolean;
  constructor(message: string, options: { code?: number | null; retryable: boolean }) {
    super(sanitizeSensitiveText(message));
    this.name = "SmtpError";
    this.code = options.code ?? null;
    this.retryable = options.retryable;
  }
}

export function isSmtpConfigured(config: SmtpConfig): boolean {
  return Boolean(config.host.trim() && config.from.trim());
}

export function assertSafeSmtpValue(value: string, label: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new SmtpError(`${label}包含非法控制字符`, { retryable: false });
  }
  return value.trim();
}

function encodeMimeWord(value: string): string {
  const clean = assertSafeSmtpValue(value, "邮件头");
  if (/^[\x20-\x7e]*$/.test(clean) && !clean.includes("=?")) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, "utf-8").toString("base64")}?=`;
}

function wrapBase64(b64: string): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76));
  }
  return lines.join("\r\n");
}

export function buildMimeMessage(
  from: string,
  fromName: string,
  message: SmtpMessage,
  now = Date.now(),
): { messageId: string; raw: string } {
  const safeFrom = assertSafeSmtpValue(from, "发件人地址");
  const safeTo = assertSafeSmtpValue(message.to, "收件人地址");
  const safeSubject = assertSafeSmtpValue(message.subject, "邮件主题");
  const safeFromName = assertSafeSmtpValue(fromName || "fin-trace", "发件人名称");

  const domain = safeFrom.split("@")[1] || "fin-trace.local";
  const messageId = `<${randomUUID()}@${domain}>`;
  const boundary = `----=_fin_trace_${randomUUID().replace(/-/g, "")}`;
  const textB64 = wrapBase64(Buffer.from(message.text, "utf-8").toString("base64"));
  const htmlB64 = wrapBase64(Buffer.from(message.html, "utf-8").toString("base64"));

  const headers = [
    `Date: ${new Date(now).toUTCString()}`,
    `From: ${encodeMimeWord(safeFromName)} <${safeFrom}>`,
    `To: <${safeTo}>`,
    `Subject: ${encodeMimeWord(safeSubject)}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];

  const body = [
    `--${boundary}`,
    'Content-Type: text/plain; charset="utf-8"',
    "Content-Transfer-Encoding: base64",
    "",
    textB64,
    "",
    `--${boundary}`,
    'Content-Type: text/html; charset="utf-8"',
    "Content-Transfer-Encoding: base64",
    "",
    htmlB64,
    "",
    `--${boundary}--`,
  ];

  return {
    messageId,
    raw: `${headers.join("\r\n")}\r\n\r\n${body.join("\r\n")}`,
  };
}

interface SmtpResponse {
  code: number;
  lines: string[];
}

class SmtpClientSession {
  private socket: net.Socket | tls.TLSSocket;
  private buffer = "";
  private pendingResolve: ((res: SmtpResponse) => void) | null = null;
  private pendingReject: ((err: Error) => void) | null = null;
  private queuedResponses: SmtpResponse[] = [];
  private closedError: Error | null = null;
  private currentLines: string[] = [];

  constructor(socket: net.Socket | tls.TLSSocket) {
    this.socket = socket;
    this.bindSocket(socket);
  }

  private bindSocket(socket: net.Socket | tls.TLSSocket): void {
    socket.on("data", this.onData);
    socket.on("error", this.onError);
    socket.on("close", this.onClose);
  }

  private unbindSocket(socket: net.Socket | tls.TLSSocket): void {
    socket.off("data", this.onData);
    socket.off("error", this.onError);
    socket.off("close", this.onClose);
  }

  private onData = (chunk: Buffer | string): void => {
    this.buffer += Buffer.isBuffer(chunk) ? chunk.toString("utf-8") : chunk;
    while (true) {
      const idx = this.buffer.indexOf("\n");
      if (idx === -1) break;
      const line = this.buffer.slice(0, idx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(idx + 1);
      this.currentLines.push(line);
      const match = line.match(/^(\d{3})([ -])(.*)$/);
      if (!match) continue;
      if (match[2] === " ") {
        const response: SmtpResponse = {
          code: Number(match[1]),
          lines: [...this.currentLines],
        };
        this.currentLines = [];
        if (this.pendingResolve) {
          const resolve = this.pendingResolve;
          this.pendingResolve = null;
          this.pendingReject = null;
          resolve(response);
        } else {
          this.queuedResponses.push(response);
        }
      }
    }
  };

  private onError = (err: Error): void => {
    this.failPending(new SmtpError(`SMTP 连接异常：${err.message}`, { retryable: true }));
  };

  private onClose = (): void => {
    this.failPending(new SmtpError("SMTP 连接意外关闭", { retryable: true }));
  };

  private failPending(err: Error): void {
    if (!this.closedError) this.closedError = err;
    if (this.pendingReject) {
      const reject = this.pendingReject;
      this.pendingResolve = null;
      this.pendingReject = null;
      reject(err);
    }
  }

  readResponse(): Promise<SmtpResponse> {
    if (this.queuedResponses.length > 0) {
      return Promise.resolve(this.queuedResponses.shift()!);
    }
    if (this.closedError) {
      return Promise.reject(this.closedError);
    }
    return new Promise((resolve, reject) => {
      this.pendingResolve = resolve;
      this.pendingReject = reject;
    });
  }

  async command(line: string, expectedCodes: number[]): Promise<SmtpResponse> {
    await new Promise<void>((resolve, reject) => {
      this.socket.write(`${line}\r\n`, (err) => {
        if (err) reject(new SmtpError(`SMTP 发送失败：${err.message}`, { retryable: true }));
        else resolve();
      });
    });
    const res = await this.readResponse();
    if (!expectedCodes.includes(res.code)) {
      const summary = res.lines[res.lines.length - 1] ?? `SMTP ${res.code}`;
      throw new SmtpError(`SMTP 拒绝指令（${res.code}）：${summary}`, {
        code: res.code,
        retryable: res.code >= 400 && res.code < 500,
      });
    }
    return res;
  }

  async sendData(rawMime: string): Promise<SmtpResponse> {
    // Base64 内容不含行首 "."，仍按 RFC 5321 做一次防御性 dot-stuffing
    const stuffed = rawMime.replace(/(^|\r\n)\./g, "$1..");
    await new Promise<void>((resolve, reject) => {
      this.socket.write(`${stuffed}\r\n.\r\n`, (err) => {
        if (err) reject(new SmtpError(`SMTP 正文发送失败：${err.message}`, { retryable: true }));
        else resolve();
      });
    });
    const res = await this.readResponse();
    if (res.code !== 250) {
      const summary = res.lines[res.lines.length - 1] ?? `SMTP ${res.code}`;
      throw new SmtpError(`SMTP 投递失败（${res.code}）：${summary}`, {
        code: res.code,
        retryable: res.code >= 400 && res.code < 500,
      });
    }
    return res;
  }

  async upgradeStartTls(servername: string): Promise<void> {
    const plain = this.socket;
    this.unbindSocket(plain);
    const tlsSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const upgraded = tls.connect({ socket: plain, servername }, () => resolve(upgraded));
      upgraded.once("error", (err) => reject(new SmtpError(`STARTTLS 握手失败：${err.message}`, { retryable: true })));
    });
    this.socket = tlsSocket;
    this.bindSocket(tlsSocket);
  }

  destroy(): void {
    this.unbindSocket(this.socket);
    // 销毁前保留空 error 监听，避免底层关闭瞬间异步触发 ECONNRESET/EPIPE 导致 Unhandled 'error' event
    this.socket.on("error", () => {});
    this.failPending(new SmtpError("SMTP 会话已关闭", { retryable: true }));
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
  }
}

function isLoopbackHost(host: string): boolean {
  const clean = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return clean === "localhost" || clean === "::1" || /^127(?:\.\d{1,3}){3}$/.test(clean);
}

function destroySocketSafely(socket: net.Socket | tls.TLSSocket | null): void {
  if (!socket) return;
  socket.removeAllListeners();
  socket.on("error", () => {});
  if (!socket.destroyed) {
    socket.destroy();
  }
}

export interface SmtpTransportDeps {
  netConnect?: (options: { host: string; port: number }, listener: () => void) => net.Socket;
}

export async function sendSmtpMail(
  config: SmtpConfig,
  message: SmtpMessage,
  deps: SmtpTransportDeps = {},
): Promise<SmtpSendResult> {
  if (!isSmtpConfigured(config)) {
    throw new SmtpError("服务端尚未配置 SMTP 邮件服务", { retryable: false });
  }
  const safeFrom = assertSafeSmtpValue(config.from, "发件人地址");
  const safeTo = assertSafeSmtpValue(message.to, "收件人地址");
  assertSafeSmtpValue(message.subject, "邮件主题");

  const { messageId, raw } = buildMimeMessage(safeFrom, config.from_name, message);
  const timeoutMs = Math.max(100, config.timeout_ms || 15_000);

  let rawSocket: net.Socket | tls.TLSSocket | null = null;
  let session: SmtpClientSession | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let aborted = false;

  const abortAndCleanup = (): void => {
    aborted = true;
    session?.destroy();
    destroySocketSafely(rawSocket);
  };

  const run = async (): Promise<SmtpSendResult> => {
    const socket = await new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
      const onConnect = (s: net.Socket | tls.TLSSocket) => {
        if (aborted) {
          destroySocketSafely(s);
          reject(new SmtpError("SMTP 发送超时", { retryable: true }));
          return;
        }
        resolve(s);
      };
      if (config.secure) {
        const s = tls.connect({ host: config.host, port: config.port, servername: config.host }, () => onConnect(s));
        rawSocket = s;
        s.once("error", (err) => reject(new SmtpError(`SMTPS 连接失败：${err.message}`, { retryable: true })));
      } else {
        const connectFn = deps.netConnect ?? ((opts, cb) => net.connect(opts, cb));
        const s = connectFn({ host: config.host, port: config.port }, () => onConnect(s));
        rawSocket = s;
        s.once("error", (err) => reject(new SmtpError(`SMTP 连接失败：${err.message}`, { retryable: true })));
      }
    });

    if (aborted) {
      destroySocketSafely(socket);
      throw new SmtpError("SMTP 发送超时", { retryable: true });
    }

    session = new SmtpClientSession(socket);
    const greeting = await session.readResponse();
    if (greeting.code !== 220) {
      throw new SmtpError(`SMTP 欢迎响应异常（${greeting.code}）`, {
        code: greeting.code,
        retryable: greeting.code >= 400 && greeting.code < 500,
      });
    }

    const ehloHost = safeFrom.split("@")[1] || "fin-trace.local";
    let ehlo = await session.command(`EHLO ${ehloHost}`, [250]);
    let capabilities = ehlo.lines.join("\n").toUpperCase();
    let tlsActive = config.secure;

    if (!tlsActive && capabilities.includes("STARTTLS")) {
      await session.command("STARTTLS", [220]);
      await session.upgradeStartTls(config.host);
      tlsActive = true;
      ehlo = await session.command(`EHLO ${ehloHost}`, [250]);
      capabilities = ehlo.lines.join("\n").toUpperCase();
    }

    if (config.user || config.pass) {
      if (!tlsActive && !isLoopbackHost(config.host)) {
        throw new SmtpError("非本地 SMTP 认证要求加密传输，服务端未支持 STARTTLS，已拒绝明文发送凭据", { retryable: false });
      }
    }

    if (config.user) {
      const hasPlain = /AUTH[^\n]*\bPLAIN\b/.test(capabilities);
      const hasLogin = /AUTH[^\n]*\bLOGIN\b/.test(capabilities);
      if (hasPlain || !hasLogin) {
        const token = Buffer.from(`\0${config.user}\0${config.pass}`, "utf-8").toString("base64");
        await session.command(`AUTH PLAIN ${token}`, [235]);
      } else {
        await session.command("AUTH LOGIN", [334]);
        await session.command(Buffer.from(config.user, "utf-8").toString("base64"), [334]);
        await session.command(Buffer.from(config.pass, "utf-8").toString("base64"), [235]);
      }
    }

    if (aborted) {
      throw new SmtpError("SMTP 发送超时", { retryable: true });
    }

    await session.command(`MAIL FROM:<${safeFrom}>`, [250]);
    await session.command(`RCPT TO:<${safeTo}>`, [250, 251]);
    await session.command("DATA", [354]);
    await session.sendData(raw);
    try {
      await session.command("QUIT", [221, 250]);
    } catch {
      // 邮件已投递，QUIT 失败不影响结果
    }
    return { messageId };
  };

  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abortAndCleanup();
          reject(new SmtpError("SMTP 发送超时", { retryable: true }));
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    abortAndCleanup();
  }
}
