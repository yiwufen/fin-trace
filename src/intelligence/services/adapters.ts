// 多通道消息适配器 — 飞书交互卡片（HMAC-SHA256 签名）、企业微信 Markdown（4096 字节截断）、HTML 邮件日报

import { createHmac } from "node:crypto";
import type { DigestEntry, DigestQuoteSnapshot, DigestResult, NotificationKind } from "../types.js";

export type DeliveryPayload =
  | {
    kind: "realtime";
    entry: DigestEntry;
  }
  | {
    kind: "digest_morning" | "digest_evening";
    slot: "morning" | "evening";
    localDate: string;
    digest: DigestResult;
  }
  | {
    kind: "test";
    channelLabel: string;
    sentAt: number;
  };

const EVENT_TYPE_LABELS: Record<string, string> = {
  debt_default: "债务违约",
  legal_proceeding: "法律诉讼",
  risk_warning: "风险警示",
  regulatory_action: "监管措施",
  sanction: "制裁处罚",
  restructuring: "重组并购",
  executive_change: "高管变动",
  shareholding_change: "股权变动",
  equity_pledge: "股权质押",
  financial_performance: "经营业绩",
  rating_change: "评级调整",
  ipo: "上市增发",
  strategic_cooperation: "战略合作",
  investment: "投融资",
  product_launch: "产品发布",
  business_strategy: "业务策略",
  dividend: "分红派息",
  disclosure: "公告披露",
  company_establishment: "设立新公司",
  policy_announcement: "政策动态",
  unknown: "其他动态",
};

const RISK_EVENT_TYPES = new Set([
  "debt_default", "legal_proceeding", "risk_warning", "regulatory_action", "sanction", "rating_change",
]);

function eventTypeLabel(eventType: string): string {
  return EVENT_TYPE_LABELS[eventType] ?? (eventType || "动态");
}

function formatQuoteInline(quote: DigestQuoteSnapshot | null): string {
  if (!quote || quote.price === null) return "";
  const pct = quote.change_pct;
  const pctStr = pct === null ? "" : ` (${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%)`;
  return `${quote.price.toFixed(2)}${pctStr}`;
}

function formatEventTimeMeta(entry: DigestEntry): string {
  const parts: string[] = [];
  if (entry.event_time) {
    const base = entry.event_time.slice(0, 16).replace("T", " ");
    if (entry.time_resolution && entry.time_resolution !== "exact") {
      parts.push(`${base}（上游推断）`);
    } else {
      parts.push(base);
    }
  }
  if (entry.source_name) parts.push(entry.source_name);
  return parts.join(" · ");
}

function companyDisplay(entry: DigestEntry): string {
  return entry.target_entity_names.length > 1
    ? entry.target_entity_names.join(" / ")
    : entry.target_entity_name;
}

function trimBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function evidenceUrl(baseUrl: string, itemId: string): string {
  return `${trimBaseUrl(baseUrl)}/app/intelligence/${encodeURIComponent(itemId)}`;
}

function companyUrl(baseUrl: string, entityId: string): string {
  return `${trimBaseUrl(baseUrl)}/app/company/${encodeURIComponent(entityId)}`;
}

export function payloadTitle(payload: DeliveryPayload): string {
  if (payload.kind === "realtime") {
    if (payload.entry.kind === "indirect") {
      const actor = payload.entry.alert_meta?.actor_entity_name;
      const actorPart = actor ? ` ← ${actor}` : "";
      return `[间接关联预警] ${companyDisplay(payload.entry)}${actorPart} · ${eventTypeLabel(payload.entry.event_type)}`;
    }
    return `[重点异动] ${companyDisplay(payload.entry)} · ${eventTypeLabel(payload.entry.event_type)}`;
  }
  if (payload.kind === "test") {
    return `fin-trace 推送通道测试（${payload.channelLabel}）`;
  }
  if (payload.kind === "digest_morning") {
    return `盘前晨报（${payload.localDate}）· 重点 ${payload.digest.stats.high_count} / 共 ${payload.digest.stats.total_effective} 条`;
  }
  return `盘后复盘（${payload.localDate}）· 重点 ${payload.digest.stats.high_count} / 共 ${payload.digest.stats.total_effective} 条`;
}

// ─── 1. 飞书自定义机器人（HMAC-SHA256 + 交互卡片） ───

/**
 * 飞书自定义机器人签名协议：
 * stringToSign = "${timestampSec}\n${secret}"
 * sign = Base64(HMAC-SHA256(key = stringToSign, data = ""))
 */
export function computeFeishuSignature(secret: string, timestampSec: number): string {
  const stringToSign = `${timestampSec}\n${secret}`;
  return createHmac("sha256", stringToSign).update("").digest("base64");
}

function feishuEntryLine(entry: DigestEntry, baseUrl: string): string {
  const company = companyDisplay(entry);
  const quoteText = formatQuoteInline(entry.quote);
  const quotePart = quoteText ? ` \`${quoteText}\`` : "";
  const deferredTag = entry.quiet_deferred ? " [夜间静默并入]" : "";
  const meta = formatEventTimeMeta(entry);
  const summary = entry.summary.length > 140 ? `${entry.summary.slice(0, 139)}…` : entry.summary;
  const link = evidenceUrl(baseUrl, entry.item_id);
  if (entry.kind === "indirect" && entry.alert_meta) {
    const m = entry.alert_meta;
    return [
      `• **${company}**${quotePart} · **${eventTypeLabel(entry.event_type)}**${deferredTag}`,
      `  **谁出事了**：${m.who_happened}`,
      `  **关联依据**：${m.relation_basis}`,
      `  **影响局限**：${m.impact_limitation}`,
      `  ${meta ? `${meta} · ` : ""}[查看证据](${link})`,
    ].join("\n");
  }
  const extra = entry.kind === "indirect" ? `\n> ${entry.relevance_reason}` : "";
  return `• **${company}**${quotePart} · **${eventTypeLabel(entry.event_type)}**${deferredTag}\n  ${summary}${extra}\n  ${meta ? `${meta} · ` : ""}[查看证据](${link})`;
}

function feishuHeaderTemplate(payload: DeliveryPayload): string {
  if (payload.kind === "test") return "turquoise";
  if (payload.kind === "realtime") {
    if (payload.entry.kind === "indirect") {
      return RISK_EVENT_TYPES.has(payload.entry.event_type) ? "orange" : "purple";
    }
    return "red";
  }
  const d = payload.digest;
  if (d.highlights.some((e) => RISK_EVENT_TYPES.has(e.event_type))) return "red";
  if (d.highlights.length === 0 && d.routine.length === 0 && d.indirect_clues.length > 0) return "purple";
  return "blue";
}

export function buildFeishuPayload(
  payload: DeliveryPayload,
  options: { baseUrl: string; secret?: string | null; nowMs?: number },
): Record<string, unknown> {
  const base = trimBaseUrl(options.baseUrl);
  const elements: Array<Record<string, unknown>> = [];

  if (payload.kind === "test") {
    elements.push({
      tag: "markdown",
      content: `您的 **${payload.channelLabel}** 推送通道已连通！\n\n后续当关注公司出现重点异动或到达日报发送时间时，情报将推送至此处。`,
    });
    elements.push({
      tag: "action",
      actions: [
        {
          tag: "button",
          text: { tag: "plain_text", content: "管理推送设置" },
          type: "primary",
          url: `${base}/app/settings`,
        },
      ],
    });
  } else if (payload.kind === "realtime") {
    const entry = payload.entry;
    elements.push({
      tag: "markdown",
      content: feishuEntryLine(entry, base),
    });
    elements.push({
      tag: "action",
      actions: [
        {
          tag: "button",
          text: { tag: "plain_text", content: "查看证据详情" },
          type: "primary",
          url: evidenceUrl(base, entry.item_id),
        },
        {
          tag: "button",
          text: { tag: "plain_text", content: "前往公司档案/调查" },
          type: "default",
          url: companyUrl(base, entry.target_entity_id),
        },
      ],
    });
  } else {
    const d = payload.digest;
    const statsParts = [
      `重点异动 **${d.stats.high_count}** 条`,
      `间接线索 **${d.stats.indirect_count}** 条`,
      `常规动态 **${d.stats.routine_count}** 条`,
    ];
    if (d.stats.filtered_low_count > 0) {
      statsParts.push(`已过滤弱提及 ${d.stats.filtered_low_count} 条`);
    }
    elements.push({ tag: "markdown", content: statsParts.join(" · ") });

    if (d.quotes.length > 0) {
      const quoteLine = d.quotes
        .slice(0, 8)
        .map((q) => `${q.entity_name} ${formatQuoteInline(q)}`)
        .join(" · ");
      elements.push({ tag: "markdown", content: `**关注股行情**：${quoteLine}` });
    }

    const pushSection = (heading: string, list: DigestEntry[], cap: number) => {
      if (list.length === 0) return;
      const shown = list.slice(0, cap).map((e) => feishuEntryLine(e, base));
      if (list.length > cap) {
        shown.push(`另有 ${list.length - cap} 条未展开，点击前往站内查看。`);
      }
      elements.push({ tag: "hr" });
      elements.push({ tag: "markdown", content: `**${heading}**\n${shown.join("\n\n")}` });
    };

    pushSection("重点异动", d.highlights, 8);
    pushSection("间接关联线索（潜在影响，尚未证实）", d.indirect_clues, 5);
    pushSection("常规动态", d.routine, 5);

    elements.push({
      tag: "action",
      actions: [
        {
          tag: "button",
          text: { tag: "plain_text", content: "打开今日重点速览" },
          type: "primary",
          url: `${base}/app`,
        },
        {
          tag: "button",
          text: { tag: "plain_text", content: "管理推送设置" },
          type: "default",
          url: `${base}/app/settings`,
        },
      ],
    });
  }

  const body: Record<string, unknown> = {
    msg_type: "interactive",
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: feishuHeaderTemplate(payload),
        title: { tag: "plain_text", content: payloadTitle(payload) },
      },
      elements,
    },
  };

  const secret = options.secret?.trim();
  if (secret) {
    const timestampSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
    body.timestamp = String(timestampSec);
    body.sign = computeFeishuSignature(secret, timestampSec);
  }

  return body;
}

// ─── 2. 企业微信群机器人（Markdown，严格 <= 4096 UTF-8 字节） ───

const WECOM_MAX_BYTES = 4096;
const WECOM_SOFT_BYTES = 3900;

function wecomEntryBlock(entry: DigestEntry, baseUrl: string, color: "warning" | "info" | "comment"): string {
  const company = companyDisplay(entry);
  const quoteText = formatQuoteInline(entry.quote);
  const quotePart = quoteText ? ` <font color="${entry.quote && (entry.quote.change_pct ?? 0) >= 0 ? "warning" : "info"}">${quoteText}</font>` : "";
  const deferredTag = entry.quiet_deferred ? " <font color=\"comment\">[夜间静默并入]</font>" : "";
  const summary = entry.summary.length > 120 ? `${entry.summary.slice(0, 119)}…` : entry.summary;
  const meta = formatEventTimeMeta(entry);
  const link = evidenceUrl(baseUrl, entry.item_id);
  const lines = [
    `> **${company}**${quotePart} · <font color="${color}">${eventTypeLabel(entry.event_type)}</font>${deferredTag}`,
  ];
  if (entry.kind === "indirect" && entry.alert_meta) {
    const m = entry.alert_meta;
    lines.push(`> **谁出事了**：${m.who_happened}`);
    lines.push(`> **关联依据**：${m.relation_basis}`);
    lines.push(`> <font color="comment">**影响局限**：${m.impact_limitation}</font>`);
  } else {
    lines.push(`> ${summary}`);
    if (entry.kind === "indirect") {
      lines.push(`> <font color="comment">${entry.relevance_reason}</font>`);
    }
  }
  lines.push(`> <font color="comment">${meta ? `${meta} · ` : ""}</font>[查看证据](${link})`);
  return lines.join("\n");
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf-8") <= maxBytes) return text;
  let out = "";
  for (const ch of text) {
    if (Buffer.byteLength(out + ch, "utf-8") > maxBytes) break;
    out += ch;
  }
  return out;
}

export function buildWecomPayload(
  payload: DeliveryPayload,
  options: { baseUrl: string },
): { msgtype: "markdown"; markdown: { content: string } } {
  const base = trimBaseUrl(options.baseUrl);
  const footer = `\n\n[打开 fin-trace 站内查看全部](${base}/app)`;
  const footerBytes = Buffer.byteLength(footer, "utf-8");

  if (payload.kind === "test") {
    const content = `### ${payloadTitle(payload)}\n您的 <font color="info">${payload.channelLabel}</font> 推送通道已连通！\n后续重点异动与定时日报将推送至此群。${footer}`;
    return { msgtype: "markdown", markdown: { content: truncateUtf8(content, WECOM_MAX_BYTES) } };
  }

  const blocks: string[] = [`### ${payloadTitle(payload)}`];
  if (payload.kind === "realtime") {
    blocks.push(wecomEntryBlock(payload.entry, base, "warning"));
    blocks.push(`[前往公司档案](${companyUrl(base, payload.entry.target_entity_id)})`);
  } else {
    const d = payload.digest;
    blocks.push(
      `重点异动 <font color="warning">${d.stats.high_count}</font> · 间接线索 **${d.stats.indirect_count}** · 常规动态 **${d.stats.routine_count}**`
      + (d.stats.filtered_low_count > 0 ? ` · <font color="comment">已过滤弱提及 ${d.stats.filtered_low_count}</font>` : ""),
    );
    if (d.quotes.length > 0) {
      const qLine = d.quotes.slice(0, 6).map((q) => `${q.entity_name} ${formatQuoteInline(q)}`).join(" · ");
      blocks.push(`**关注股行情**：${qLine}`);
    }
    if (d.highlights.length > 0) {
      blocks.push("**重点异动**");
      for (const e of d.highlights.slice(0, 8)) blocks.push(wecomEntryBlock(e, base, "warning"));
    }
    if (d.indirect_clues.length > 0) {
      blocks.push("**间接关联线索**");
      for (const e of d.indirect_clues.slice(0, 5)) blocks.push(wecomEntryBlock(e, base, "info"));
    }
    if (d.routine.length > 0) {
      blocks.push("**常规动态**");
      for (const e of d.routine.slice(0, 5)) blocks.push(wecomEntryBlock(e, base, "comment"));
    }
  }

  const budget = Math.min(WECOM_SOFT_BYTES, WECOM_MAX_BYTES - footerBytes - 48);
  let assembled = "";
  let omitted = 0;
  for (const block of blocks) {
    const candidate = assembled ? `${assembled}\n\n${block}` : block;
    if (Buffer.byteLength(candidate, "utf-8") <= budget) {
      assembled = candidate;
    } else {
      omitted += 1;
    }
  }
  if (!assembled) {
    assembled = truncateUtf8(blocks[0], budget);
  }
  const omittedNote = omitted > 0 ? `\n\n<font color="comment">内容较长，另有 ${omitted} 段已折叠，请前往站内查看全部。</font>` : "";
  const finalContent = truncateUtf8(`${assembled}${omittedNote}${footer}`, WECOM_MAX_BYTES);
  return { msgtype: "markdown", markdown: { content: finalContent } };
}

// ─── 3. 邮件日报与实时提醒（HTML + Plain Text） ───

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHttpUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:" || u.protocol === "http:") return u.toString();
  } catch {
    // ignore
  }
  return "#";
}

function htmlQuoteBadge(quote: DigestQuoteSnapshot | null): string {
  if (!quote || quote.price === null) return "";
  const pct = quote.change_pct;
  const color = pct === null ? "#4b5563" : pct > 0 ? "#dc2626" : pct < 0 ? "#16a34a" : "#4b5563";
  const bg = pct === null ? "#f3f4f6" : pct > 0 ? "#fef2f2" : pct < 0 ? "#f0fdf4" : "#f3f4f6";
  const text = formatQuoteInline(quote);
  return `<span style="display:inline-block;margin-left:6px;padding:1px 6px;border-radius:4px;font-size:12px;font-weight:600;color:${color};background:${bg};">${escapeHtml(text)}</span>`;
}

function htmlEntryCard(entry: DigestEntry, baseUrl: string, borderColor: string): string {
  const company = escapeHtml(companyDisplay(entry));
  const typeLabel = escapeHtml(eventTypeLabel(entry.event_type));
  const summary = escapeHtml(entry.summary);
  const meta = escapeHtml(formatEventTimeMeta(entry));
  const link = escapeHtml(safeHttpUrl(evidenceUrl(baseUrl, entry.item_id)));
  const deferredBadge = entry.quiet_deferred
    ? `<span style="display:inline-block;margin-left:6px;padding:1px 6px;border-radius:4px;font-size:11px;color:#92400e;background:#fef3c7;">夜间静默并入</span>`
    : "";
  const indirectNote = entry.kind === "indirect"
    ? entry.alert_meta
      ? `<div style="margin-top:8px;font-size:12px;color:#4c1d95;background:#f5f3ff;padding:8px 10px;border-radius:4px;line-height:1.6;">
          <div><strong>谁出事了：</strong>${escapeHtml(entry.alert_meta.who_happened)}</div>
          <div style="margin-top:4px;"><strong>关联依据：</strong>${escapeHtml(entry.alert_meta.relation_basis)}</div>
          <div style="margin-top:4px;color:#6b7280;"><strong>影响局限：</strong>${escapeHtml(entry.alert_meta.impact_limitation)}</div>
        </div>`
      : `<div style="margin-top:6px;font-size:12px;color:#6d28d9;background:#f5f3ff;padding:6px 8px;border-radius:4px;">${escapeHtml(entry.relevance_reason)}</div>`
    : "";

  const summaryBlock = entry.kind === "indirect" && entry.alert_meta
    ? ""
    : `<div style="margin-top:6px;font-size:13px;color:#374151;line-height:1.6;">${summary}</div>`;

  return `
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-bottom:10px;border:1px solid #e5e7eb;border-left:4px solid ${borderColor};border-radius:6px;background:#ffffff;">
      <tr>
        <td style="padding:12px 14px;">
          <div style="font-size:14px;font-weight:600;color:#111827;line-height:1.4;">
            ${company}${htmlQuoteBadge(entry.quote)}
            <span style="display:inline-block;margin-left:6px;padding:1px 6px;border-radius:4px;font-size:11px;color:#374151;background:#f3f4f6;">${typeLabel}</span>${deferredBadge}
          </div>
          ${summaryBlock}
          ${indirectNote}
          <div style="margin-top:8px;font-size:12px;color:#6b7280;">
            ${meta ? `${meta} &nbsp;·&nbsp; ` : ""}<a href="${link}" style="color:#2563eb;text-decoration:none;font-weight:500;">查看证据 →</a>
          </div>
        </td>
      </tr>
    </table>`;
}

function plainEntry(entry: DigestEntry, baseUrl: string): string {
  const company = companyDisplay(entry);
  const quoteText = formatQuoteInline(entry.quote);
  const meta = formatEventTimeMeta(entry);
  if (entry.kind === "indirect" && entry.alert_meta) {
    const m = entry.alert_meta;
    return [
      `- ${company}${quoteText ? ` (${quoteText})` : ""} | ${eventTypeLabel(entry.event_type)}${entry.quiet_deferred ? " [夜间静默并入]" : ""}`,
      `  谁出事了：${m.who_happened}`,
      `  关联依据：${m.relation_basis}`,
      `  影响局限：${m.impact_limitation}`,
      `  ${meta ? `${meta} | ` : ""}查看证据：${evidenceUrl(baseUrl, entry.item_id)}`,
    ].join("\n");
  }
  return [
    `- ${company}${quoteText ? ` (${quoteText})` : ""} | ${eventTypeLabel(entry.event_type)}${entry.quiet_deferred ? " [夜间静默并入]" : ""}`,
    `  ${entry.summary}`,
    ...(entry.kind === "indirect" ? [`  关联依据：${entry.relevance_reason}`] : []),
    `  ${meta ? `${meta} | ` : ""}查看证据：${evidenceUrl(baseUrl, entry.item_id)}`,
  ].join("\n");
}

export function buildEmailContent(
  payload: DeliveryPayload,
  options: { baseUrl: string },
): { subject: string; text: string; html: string } {
  const base = trimBaseUrl(options.baseUrl);
  const subject = payloadTitle(payload);
  const settingsUrl = escapeHtml(safeHttpUrl(`${base}/app/settings`));
  const appUrl = escapeHtml(safeHttpUrl(`${base}/app`));

  let bodyHtml = "";
  let bodyText = "";

  if (payload.kind === "test") {
    bodyHtml = `
      <p style="font-size:14px;color:#374151;line-height:1.7;margin:0 0 14px;">
        您的 <strong>${escapeHtml(payload.channelLabel)}</strong> 推送通道已连通。后续关注公司出现重点异动或到达日报时间时，系统将自动发送邮件至此地址。
      </p>
      <a href="${settingsUrl}" style="display:inline-block;padding:8px 16px;border-radius:6px;background:#2563eb;color:#ffffff;text-decoration:none;font-size:13px;font-weight:500;">管理推送与日报设置</a>`;
    bodyText = `${subject}\n\n您的 ${payload.channelLabel} 推送通道已连通。\n管理设置：${base}/app/settings`;
  } else if (payload.kind === "realtime") {
    const borderColor = payload.entry.kind === "indirect"
      ? (RISK_EVENT_TYPES.has(payload.entry.event_type) ? "#d97706" : "#7c3aed")
      : "#dc2626";
    bodyHtml = htmlEntryCard(payload.entry, base, borderColor);
    bodyText = `${subject}\n\n${plainEntry(payload.entry, base)}\n\n公司档案：${companyUrl(base, payload.entry.target_entity_id)}`;
  } else {
    const d = payload.digest;
    const quoteStrip = d.quotes.length > 0
      ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-bottom:14px;background:#f9fafb;border:1px solid #e5e7eb;border-radius:6px;"><tr><td style="padding:10px 12px;font-size:12px;color:#374151;line-height:1.8;"><strong>关注股行情：</strong>${d.quotes.map((q) => `<span style="display:inline-block;margin-right:10px;">${escapeHtml(q.entity_name)}${htmlQuoteBadge(q)}</span>`).join("")}</td></tr></table>`
      : "";

    const sectionHtml = (title: string, list: DigestEntry[], color: string, cap: number): string => {
      if (list.length === 0) return "";
      const cards = list.slice(0, cap).map((e) => htmlEntryCard(e, base, color)).join("");
      const more = list.length > cap
        ? `<p style="font-size:12px;color:#6b7280;margin:4px 0 12px;">另有 ${list.length - cap} 条未展开，请前往站内查看全部。</p>`
        : "";
      return `<h3 style="margin:16px 0 8px;font-size:14px;color:#111827;">${escapeHtml(title)}（${list.length}）</h3>${cards}${more}`;
    };

    bodyHtml = `
      <p style="margin:0 0 12px;font-size:13px;color:#4b5563;">
        重点异动 <strong>${d.stats.high_count}</strong> 条 · 间接线索 <strong>${d.stats.indirect_count}</strong> 条 · 常规动态 <strong>${d.stats.routine_count}</strong> 条${d.stats.filtered_low_count > 0 ? ` · 已过滤弱提及 ${d.stats.filtered_low_count} 条` : ""}
      </p>
      ${quoteStrip}
      ${sectionHtml("重点异动", d.highlights, "#dc2626", 12)}
      ${sectionHtml("间接关联线索（潜在影响）", d.indirect_clues, "#7c3aed", 8)}
      ${sectionHtml("常规动态", d.routine, "#2563eb", 8)}
      <div style="margin-top:16px;">
        <a href="${appUrl}" style="display:inline-block;padding:8px 16px;border-radius:6px;background:#2563eb;color:#ffffff;text-decoration:none;font-size:13px;font-weight:500;">打开站内今日重点速览</a>
      </div>`;

    const textParts: string[] = [
      subject,
      `重点异动 ${d.stats.high_count} 条 | 间接线索 ${d.stats.indirect_count} 条 | 常规动态 ${d.stats.routine_count} 条`,
    ];
    if (d.quotes.length > 0) {
      textParts.push(`关注股行情：${d.quotes.map((q) => `${q.entity_name} ${formatQuoteInline(q)}`).join(" / ")}`);
    }
    if (d.highlights.length > 0) {
      textParts.push("\n[重点异动]\n" + d.highlights.slice(0, 12).map((e) => plainEntry(e, base)).join("\n\n"));
    }
    if (d.indirect_clues.length > 0) {
      textParts.push("\n[间接关联线索]\n" + d.indirect_clues.slice(0, 8).map((e) => plainEntry(e, base)).join("\n\n"));
    }
    if (d.routine.length > 0) {
      textParts.push("\n[常规动态]\n" + d.routine.slice(0, 8).map((e) => plainEntry(e, base)).join("\n\n"));
    }
    textParts.push(`\n站内今日重点速览：${base}/app\n管理推送与日报设置：${base}/app/settings`);
    bodyText = textParts.join("\n");
  }

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f3f4f6;padding:16px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:640px;background:#ffffff;border-radius:10px;overflow:hidden;border:1px solid #e5e7eb;">
          <tr>
            <td style="background:#1e3a8a;color:#ffffff;padding:16px 20px;">
              <div style="font-size:12px;opacity:0.85;letter-spacing:0.5px;">fin-trace 金融情报</div>
              <div style="font-size:17px;font-weight:600;margin-top:4px;line-height:1.4;">${escapeHtml(subject)}</div>
            </td>
          </tr>
          <tr>
            <td style="padding:18px 20px;">${bodyHtml}</td>
          </tr>
          <tr>
            <td style="padding:12px 20px;background:#f9fafb;border-top:1px solid #e5e7eb;font-size:12px;color:#6b7280;">
              本邮件由 fin-trace 自动汇总生成，不消耗调查额度。
              <a href="${settingsUrl}" style="color:#2563eb;text-decoration:none;margin-left:8px;">管理推送与日报设置</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { subject, text: bodyText, html };
}

export function notificationKindLabel(kind: NotificationKind): string {
  switch (kind) {
    case "realtime": return "实时异动";
    case "digest_morning": return "盘前晨报";
    case "digest_evening": return "盘后复盘";
    case "test": return "测试消息";
  }
}
