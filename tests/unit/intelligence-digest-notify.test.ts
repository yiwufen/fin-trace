// fin-trace#55 多通道推送、邮件日报与站内今日速览 — 确定性单元测试（零 LLM / 零外网）
// 运行: npx tsx tests/unit/intelligence-digest-notify.test.ts

import { strict as assert } from "node:assert";
import { createHmac } from "node:crypto";
import net from "node:net";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { openIntelligenceDatabase, type IntelligenceDatabase } from "../../src/intelligence/db/database.js";
import { MIGRATIONS, runMigrations } from "../../src/intelligence/db/migrations.js";
import {
  attachPath, dismissItem, ensureEntity, getDigestCursor, getNotificationSettingsRow, insertNotificationDelivery,
  insertWatch, listQuietDeferredItemIds, listRecentDeliveries, upsertEvent, upsertEventParticipant,
  upsertIntelligenceItem, upsertRelation,
} from "../../src/intelligence/db/repositories.js";
import { DEFAULT_INTELLIGENCE_CONFIG, resolveIntelligenceConfig, type IntelligenceConfig } from "../../src/intelligence/config.js";
import { isHighPriorityRealtimeSignal, isRealtimePushAllowed } from "../../src/intelligence/services/signal.js";
import { buildUserDigest, type MarketWatchlistLike } from "../../src/intelligence/services/digest.js";
import {
  isPrivateOrReservedIp, maskWebhookUrl, sanitizeSensitiveText, SsrfError, validateWebhookUrl,
  WebhookTransportError, type DnsLookupFn,
} from "../../src/intelligence/services/ssrf.js";
import {
  buildEmailContent, buildFeishuPayload, buildWecomPayload, computeFeishuSignature, type DeliveryPayload,
} from "../../src/intelligence/services/adapters.js";
import { buildMimeMessage, sendSmtpMail, SmtpError, type SmtpConfig } from "../../src/intelligence/services/smtp.js";
import { getLocalClock, isInQuietHours, NotificationWorker } from "../../src/intelligence/services/notifier.js";
import { handleIntelligenceRequest } from "../../src/intelligence/handler.js";
import type { IntelligenceModule } from "../../src/intelligence/index.js";
import type { DigestEntry } from "../../src/intelligence/types.js";
import { resolveFeishuSecretPatch } from "../../web/src/intelligence/components/NotificationSettingsSection.js";

const failures: string[] = [];
let passed = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

const publicLookup: DnsLookupFn = async () => [{ address: "110.242.68.66", family: 4 }];

function makeConfig(overrides: Partial<IntelligenceConfig["notify"]> = {}): IntelligenceConfig {
  return {
    ...DEFAULT_INTELLIGENCE_CONFIG,
    notify: {
      ...DEFAULT_INTELLIGENCE_CONFIG.notify,
      base_url: "https://fin.example.com",
      ...overrides,
      smtp: {
        ...DEFAULT_INTELLIGENCE_CONFIG.notify.smtp,
        ...(overrides.smtp ?? {}),
      },
    },
  };
}

// ─── 1. V12 迁移与幂等性 + 信号守卫兼容性 ───

await test("V12 migration: V11 存量库升级到 V12 且重复执行幂等", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  try {
    const latestVersion = MIGRATIONS[MIGRATIONS.length - 1].version;
    const version = db.get<{ user_version: number }>("PRAGMA user_version")?.user_version;
    assert.ok((version ?? 0) >= 12);
    assert.equal(version, latestVersion);

    const tables = db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('user_notification_settings','notification_deliveries','digest_cursors')",
    ).map((r) => r.name).sort();
    assert.deepEqual(tables, ["digest_cursors", "notification_deliveries", "user_notification_settings"]);

    // 重复执行幂等无错
    runMigrations(db);
    assert.equal(db.get<{ user_version: number }>("PRAGMA user_version")?.user_version, latestVersion);
  } finally {
    db.close();
  }
});

await test("signal guard: 保留 #54 isRealtimePushAllowed 语义并新增 isHighPriorityRealtimeSignal", () => {
  assert.equal(isRealtimePushAllowed("high"), true);
  assert.equal(isRealtimePushAllowed("normal"), true);
  assert.equal(isRealtimePushAllowed("low"), false);
  assert.equal(isHighPriorityRealtimeSignal("high"), true);
  assert.equal(isHighPriorityRealtimeSignal("normal"), false);
  assert.equal(isHighPriorityRealtimeSignal("low"), false);
});

await test("config: resolveIntelligenceConfig 默认降级与 FIN_TRACE_SMTP_PASS 覆盖", () => {
  const prev = process.env.FIN_TRACE_SMTP_PASS;
  try {
    process.env.FIN_TRACE_SMTP_PASS = "env-secret-pass";
    const cfg = resolveIntelligenceConfig(undefined);
    assert.equal(cfg.notify.enabled, true);
    assert.equal(cfg.notify.smtp.pass, "env-secret-pass");
    assert.equal(cfg.notify.smtp.host, "");
    assert.ok(cfg.notify.webhook_allowed_hosts.includes("open.feishu.cn"));
  } finally {
    if (prev === undefined) delete process.env.FIN_TRACE_SMTP_PASS;
    else process.env.FIN_TRACE_SMTP_PASS = prev;
  }
});

// ─── 2. 统一聚合引擎（digest.ts） ───

await test("digest: 三级分类、cluster_id 跨公司去重、已忽略/开关排除、天级时间边界与行情降级", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  try {
    // 2026-12-30 08:30 北京时间 = 2026-12-30 00:30 UTC
    const now = Date.UTC(2026, 11, 30, 0, 30, 0);
    const userId = "u_digest";
    const entA = ensureEntity(db, { kg_entity_id: "kg_a", canonical_name: "宁德时代新能源科技股份有限公司" }, now);
    const entB = ensureEntity(db, { kg_entity_id: "kg_b", canonical_name: "比亚迪股份有限公司" }, now);
    const entC = ensureEntity(db, { kg_entity_id: "kg_c", canonical_name: "上游锂矿供应商" }, now);
    const entMuted = ensureEntity(db, { kg_entity_id: "kg_m", canonical_name: "已关直接提醒公司" }, now);

    insertWatch(db, userId, entA.id, { notify_direct: true, notify_indirect: true }, now, null, "宁德时代");
    insertWatch(db, userId, entB.id, { notify_direct: true, notify_indirect: true }, now, null, "比亚迪");
    insertWatch(db, userId, entMuted.id, { notify_direct: false, notify_indirect: true }, now, null, "静音公司");

    // 1) 同 cluster_id 的两条 high 事件（跨 entA 与 entB），摘要较长者应为代表条目且合并 target_entity_names
    upsertEvent(db, {
      ku_id: "ku_h1", event_type: "regulatory_action", summary: "监管短摘要", description: "短",
      event_time: "2026-12-29T18:00:00Z", published_at: null, cluster_id: "clu_1",
      source_name: "财联社", source_url: null, payload: null,
    }, now - 2 * 3_600_000);
    upsertEventParticipant(db, "ku_h1", { mention: "宁德时代", entity_id: entA.id, role: "主体", resolved: true });
    upsertIntelligenceItem(db, {
      target_entity_id: entA.id, event_id: "ku_h1", kind: "direct", title: "短", summary: "监管短摘要", relevance_reason: "直接",
    }, now - 2 * 3_600_000);

    upsertEvent(db, {
      ku_id: "ku_h2", event_type: "regulatory_action", summary: "监管措施详细摘要内容更长用于决胜代表条目", description: "长",
      event_time: "2026-12-29T18:05:00Z", published_at: null, cluster_id: "clu_1",
      source_name: "证监会", source_url: null, payload: null,
    }, now - 2 * 3_600_000);
    upsertEventParticipant(db, "ku_h2", { mention: "比亚迪", entity_id: entB.id, role: "主体", resolved: true });
    upsertIntelligenceItem(db, {
      target_entity_id: entB.id, event_id: "ku_h2", kind: "direct", title: "长", summary: "监管措施详细摘要内容更长用于决胜代表条目", relevance_reason: "直接",
    }, now - 2 * 3_600_000);

    // 2) 天级日期事件（2026-12-29 按 UTC 00:00 解析，距 12-30 00:30 UTC 为 24.5h，但 created_at 在 24h 内 -> 不应漏掉）
    upsertEvent(db, {
      ku_id: "ku_day", event_type: "strategic_cooperation", summary: "签署年度合作协议", description: "",
      event_time: "2026-12-29", published_at: null, cluster_id: null,
      source_name: "公告", source_url: null, payload: null, time_grain: "day", time_resolution: "inferred",
    }, now - 3 * 3_600_000);
    upsertEventParticipant(db, "ku_day", { mention: "宁德时代", entity_id: entA.id, role: "合作方", resolved: true });
    upsertIntelligenceItem(db, {
      target_entity_id: entA.id, event_id: "ku_day", kind: "direct", title: "合作", summary: "签署年度合作协议", relevance_reason: "直接",
    }, now - 3 * 3_600_000);

    // 3) 30 天首次建档回补旧事件（created_at 在 24h 内，但 event_time 是 15 天前 -> 必须被排除）
    upsertEvent(db, {
      ku_id: "ku_old", event_type: "debt_default", summary: "半个月前旧事件", description: "",
      event_time: "2026-12-10T00:00:00Z", published_at: null, cluster_id: null,
      source_name: "旧闻", source_url: null, payload: null,
    }, now - 1 * 3_600_000);
    upsertEventParticipant(db, "ku_old", { mention: "宁德时代", entity_id: entA.id, role: "主体", resolved: true });
    upsertIntelligenceItem(db, {
      target_entity_id: entA.id, event_id: "ku_old", kind: "direct", title: "旧闻", summary: "半个月前旧事件", relevance_reason: "直接",
    }, now - 1 * 3_600_000);

    // 4) low 弱相关提及（5 个参与方且 role=unknown -> 过滤并计入 filtered_low_count）
    upsertEvent(db, {
      ku_id: "ku_low", event_type: "investment", summary: "行业泛提及多公司", description: "",
      event_time: "2026-12-29T20:00:00Z", published_at: null, cluster_id: null,
      source_name: "媒体", source_url: null, payload: null,
    }, now - 3_600_000);
    upsertEventParticipant(db, "ku_low", { mention: "宁德时代", entity_id: entA.id, role: "unknown", resolved: true });
    for (let i = 1; i <= 4; i += 1) {
      upsertEventParticipant(db, "ku_low", { mention: `其他公司${i}`, role: "unknown", resolved: false });
    }
    upsertIntelligenceItem(db, {
      target_entity_id: entA.id, event_id: "ku_low", kind: "direct", title: "泛提及", summary: "行业泛提及多公司", relevance_reason: "直接",
    }, now - 3_600_000);

    // 5) indirect 线索
    const relId = upsertRelation(db, { from_id: entC.id, to_id: entA.id, type: "supplier", verification_status: "explicit" }, now);
    upsertEvent(db, {
      ku_id: "ku_ind", event_type: "risk_warning", summary: "锂矿产线检修影响供货", description: "",
      event_time: "2026-12-29T22:00:00Z", published_at: null, cluster_id: null,
      source_name: "公告", source_url: null, payload: null,
    }, now - 3_600_000);
    upsertEventParticipant(db, "ku_ind", { mention: "上游锂矿供应商", entity_id: entC.id, role: "主体", resolved: true });
    const indItem = upsertIntelligenceItem(db, {
      target_entity_id: entA.id, event_id: "ku_ind", kind: "indirect", actor_entity_id: entC.id,
      title: "供应商风险", summary: "锂矿产线检修影响供货", relevance_reason: "上游供应商风险", impact_status: "potential",
    }, now - 3_600_000);
    attachPath(db, indItem.id, relId, 0);

    // 6) 已忽略条目与关闭直接提醒公司的条目
    upsertEvent(db, {
      ku_id: "ku_dismissed", event_type: "debt_default", summary: "用户已忽略的违约", description: "",
      event_time: "2026-12-29T21:00:00Z", published_at: null, cluster_id: null,
      source_name: "公告", source_url: null, payload: null,
    }, now - 3_600_000);
    upsertEventParticipant(db, "ku_dismissed", { mention: "宁德时代", entity_id: entA.id, role: "主体", resolved: true });
    const dismissedRes = upsertIntelligenceItem(db, {
      target_entity_id: entA.id, event_id: "ku_dismissed", kind: "direct", title: "已忽略", summary: "用户已忽略的违约", relevance_reason: "直接",
    }, now - 3_600_000);
    dismissItem(db, userId, dismissedRes.id, "not_interested", now);

    upsertEvent(db, {
      ku_id: "ku_muted", event_type: "debt_default", summary: "静音公司事件", description: "",
      event_time: "2026-12-29T21:00:00Z", published_at: null, cluster_id: null,
      source_name: "公告", source_url: null, payload: null,
    }, now - 3_600_000);
    upsertEventParticipant(db, "ku_muted", { mention: "静音公司", entity_id: entMuted.id, role: "主体", resolved: true });
    upsertIntelligenceItem(db, {
      target_entity_id: entMuted.id, event_id: "ku_muted", kind: "direct", title: "静音", summary: "静音公司事件", relevance_reason: "直接",
    }, now - 3_600_000);

    const mockMarket: MarketWatchlistLike = {
      async watchlist() {
        return {
          items: [
            {
              entity_id: entB.id, secid: "0.002594", pending: false, degraded: false,
              quote: { secid: "0.002594", price: 298.5, change: 6.2, change_pct: 2.12, market_time: "15:00", stale: false },
            },
          ],
          degraded: false,
        };
      },
    };

    const digest = await buildUserDigest(db, userId, makeConfig(), { now, windowHours: 24, market: mockMarket });
    assert.equal(digest.has_effective_updates, true);
    assert.equal(digest.highlights.length, 1);
    assert.equal(digest.highlights[0].ku_id, "ku_h2");
    assert.equal(digest.highlights[0].related_count, 1);
    assert.deepEqual(digest.highlights[0].target_entity_names.sort(), ["宁德时代", "比亚迪"]);
    assert.equal(digest.highlights[0].quote?.price, 298.5);
    assert.equal(digest.indirect_clues.length, 1);
    assert.equal(digest.routine.length, 1);
    assert.equal(digest.routine[0].ku_id, "ku_day");
    assert.equal(digest.stats.filtered_low_count, 1);
    assert.equal(digest.quotes.length, 1);
    assert.equal(digest.quotes_degraded, false);

    // 行情抛错时优雅降级
    const failingMarket: MarketWatchlistLike = {
      async watchlist() { throw new Error("upstream down"); },
    };
    const degradedDigest = await buildUserDigest(db, userId, makeConfig(), { now, windowHours: 24, market: failingMarket });
    assert.equal(degradedDigest.quotes_degraded, true);
    assert.equal(degradedDigest.quotes.length, 0);
    assert.equal(degradedDigest.highlights.length, 1);
  } finally {
    db.close();
  }
});

// ─── 3. SSRF 校验（ssrf.ts） ───

await test("ssrf: 合法飞书/企微地址通过，跨通道误填与各类攻击向量全部拦截", async () => {
  const okFeishu = await validateWebhookUrl("https://open.feishu.cn/open-apis/bot/v2/hook/abc123456789", "feishu", { lookup: publicLookup });
  assert.equal(okFeishu.hostname, "open.feishu.cn");
  assert.equal(okFeishu.resolvedIp, "110.242.68.66");

  const okWecom = await validateWebhookUrl("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xyz123456789", "wecom", { lookup: publicLookup });
  assert.equal(okWecom.hostname, "qyapi.weixin.qq.com");

  const badCases: Array<[string, "feishu" | "wecom"]> = [
    ["https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc", "feishu"], // 跨通道
    ["https://open.feishu.cn/open-apis/bot/v2/hook/abc", "wecom"],          // 跨通道
    ["http://open.feishu.cn/open-apis/bot/v2/hook/abc", "feishu"],          // 非 HTTPS
    ["file:///etc/passwd", "feishu"],
    ["gopher://127.0.0.1:6379/_INFO", "feishu"],
    ["https://open.feishu.cn@127.0.0.1/open-apis/bot/v2/hook/abc", "feishu"], // userinfo 混淆
    ["https://open.feishu.cn:8080/open-apis/bot/v2/hook/abc", "feishu"],    // 非 443 端口
    ["https://open.feishu.cn:3001/open-apis/bot/v2/hook/abc", "feishu"],
    ["https://open.feishu.cn.evil.com/open-apis/bot/v2/hook/abc", "feishu"], // 子域拼接伪造
    ["https://127.0.0.1/open-apis/bot/v2/hook/abc", "feishu"],
    ["https://[::1]/open-apis/bot/v2/hook/abc", "feishu"],
    ["https://169.254.169.254/latest/meta-data", "feishu"],
    ["https://10.0.0.1/hook", "feishu"],
    ["https://192.168.1.1/hook", "wecom"],
    ["https://172.16.0.1/hook", "wecom"],
    ["https://open.feishu.cn/wrong/path", "feishu"],
    ["https://qyapi.weixin.qq.com/cgi-bin/webhook/send", "wecom"], // 缺 key
  ];
  for (const [url, ch] of badCases) {
    await assert.rejects(
      () => validateWebhookUrl(url, ch, { lookup: publicLookup }),
      SsrfError,
      `应拦截非法地址: ${url} (${ch})`,
    );
  }

  // DNS 解析返回私网/回环/元数据/IPv4-mapped IPv6 全部拦截
  for (const badIp of ["127.0.0.1", "169.254.169.254", "10.1.2.3", "172.16.5.4", "192.168.0.1", "fc00::1", "fe80::1", "::1", "::ffff:127.0.0.1"]) {
    assert.equal(isPrivateOrReservedIp(badIp), true, `${badIp} 应判定为私网/保留 IP`);
    await assert.rejects(
      () => validateWebhookUrl("https://open.feishu.cn/open-apis/bot/v2/hook/abc12345", "feishu", {
        lookup: async () => [{ address: badIp, family: badIp.includes(":") ? 6 : 4 }],
      }),
      SsrfError,
    );
  }

  // 扩展白名单：公网 IP 通过，内网 IP 仍拦截
  const extOk = await validateWebhookUrl("https://hook.corp-proxy.example/notify", "feishu", {
    allowedHosts: ["open.feishu.cn", "hook.corp-proxy.example"],
    lookup: publicLookup,
  });
  assert.equal(extOk.hostname, "hook.corp-proxy.example");
  await assert.rejects(
    () => validateWebhookUrl("https://hook.corp-proxy.example/notify", "feishu", {
      allowedHosts: ["open.feishu.cn", "hook.corp-proxy.example"],
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    }),
    SsrfError,
  );

  // 脱敏函数验证
  assert.equal(
    maskWebhookUrl("https://open.feishu.cn/open-apis/bot/v2/hook/abcd12345678wxyz", "feishu"),
    "https://open.feishu.cn/open-apis/bot/v2/hook/abcd****wxyz",
  );
  assert.equal(
    maskWebhookUrl("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abcd12345678wxyz", "wecom"),
    "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abcd****wxyz",
  );
  const sanitized = sanitizeSensitiveText("POST /hook/secretToken999?key=myKey12345 AUTH PLAIN dXNlcjpwYXNz");
  assert.ok(!sanitized.includes("secretToken999"));
  assert.ok(!sanitized.includes("myKey12345"));
  assert.ok(!sanitized.includes("dXNlcjpwYXNz"));
});

// ─── 4. 适配器格式与签名 + 零依赖 SMTP（adapters.ts + smtp.ts） ───

await test("adapters: 飞书 HMAC-SHA256 签名、企微 4096 字节上限与 HTML 邮件 XSS 转义", () => {
  const sampleEntry: DigestEntry = {
    group_key: "cluster:c1",
    item_id: "item_1",
    ku_id: "ku_1",
    target_entity_id: "ent_1",
    target_entity_name: "宁德时代",
    target_entity_names: ["宁德时代"],
    kind: "direct",
    signal_level: "high",
    event_type: "risk_warning",
    title: "风险提示",
    summary: "触发<script>alert(1)</script>风险警示条款",
    relevance_reason: "直接相关",
    impact_status: "unknown",
    event_time: "2026-12-30T01:00:00Z",
    time_resolution: "exact",
    time_grain: "minute",
    source_name: "交易所公告",
    source_url: null,
    sort_at: Date.UTC(2026, 11, 30, 1, 0, 0),
    read_at: null,
    related_count: 0,
    quote: { entity_id: "ent_1", entity_name: "宁德时代", secid: "0.300750", symbol: "300750", price: 218.5, change: 5.0, change_pct: 2.34, market_time: "15:00", stale: false },
  };

  // 飞书签名与官方协议完全一致
  const ts = 1767056400;
  const secret = "test-feishu-secret";
  const expectedSign = createHmac("sha256", `${ts}\n${secret}`).update("").digest("base64");
  assert.equal(computeFeishuSignature(secret, ts), expectedSign);

  const realtimePayload: DeliveryPayload = { kind: "realtime", entry: sampleEntry };
  const feishuSigned = buildFeishuPayload(realtimePayload, {
    baseUrl: "https://fin.example.com",
    secret,
    nowMs: ts * 1000,
  });
  assert.equal(feishuSigned.timestamp, String(ts));
  assert.equal(feishuSigned.sign, expectedSign);
  assert.equal(feishuSigned.msg_type, "interactive");
  assert.equal((feishuSigned.card as { header: { template: string } }).header.template, "red");

  const feishuUnsigned = buildFeishuPayload(realtimePayload, { baseUrl: "https://fin.example.com" });
  assert.equal(feishuUnsigned.timestamp, undefined);
  assert.equal(feishuUnsigned.sign, undefined);

  // 企微超长截断严格 <= 4096 字节并保留站内链接
  const manyEntries: DigestEntry[] = Array.from({ length: 20 }, (_, i) => ({
    ...sampleEntry,
    group_key: `ku:k${i}`,
    item_id: `item_${i}`,
    summary: `第${i + 1}条超长金融风险异动摘要内容用于测试企业微信四千零九十六字节硬上限截断逻辑`.repeat(6),
  }));
  const bigDigestPayload: DeliveryPayload = {
    kind: "digest_morning",
    slot: "morning",
    localDate: "2026-12-30",
    digest: {
      generated_at: ts * 1000,
      window_start_ms: ts * 1000 - 86_400_000,
      window_end_ms: ts * 1000,
      window_hours: 24,
      timezone: "Asia/Shanghai",
      has_effective_updates: true,
      stats: { total_effective: 20, high_count: 10, indirect_count: 5, routine_count: 5, filtered_low_count: 2, quiet_deferred_count: 1 },
      highlights: manyEntries.slice(0, 10),
      indirect_clues: manyEntries.slice(10, 15).map((e) => ({ ...e, kind: "indirect" })),
      routine: manyEntries.slice(15, 20).map((e) => ({ ...e, signal_level: "normal" })),
      quotes: [sampleEntry.quote!],
      quotes_degraded: false,
    },
  };
  const wecom = buildWecomPayload(bigDigestPayload, { baseUrl: "https://fin.example.com" });
  assert.equal(wecom.msgtype, "markdown");
  assert.ok(Buffer.byteLength(wecom.markdown.content, "utf-8") <= 4096);
  assert.ok(wecom.markdown.content.includes("https://fin.example.com/app"));

  // HTML 邮件 XSS 转义 + MIME multipart/alternative
  const email = buildEmailContent(realtimePayload, { baseUrl: "https://fin.example.com" });
  assert.ok(!email.html.includes("<script>alert(1)</script>"));
  assert.ok(email.html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  const mime = buildMimeMessage("bot@fin.example.com", "fin-trace 情报", {
    to: "user@example.com",
    subject: email.subject,
    text: email.text,
    html: email.html,
  });
  assert.ok(mime.raw.includes("multipart/alternative"));
  assert.ok(mime.raw.includes("Content-Transfer-Encoding: base64"));
});

await test("smtp: 本地 Fake SMTP Server 完整握手与 CRLF 注入拦截", async () => {
  const receivedCommands: string[] = [];
  let receivedData = "";

  const server = net.createServer((socket) => {
    let inData = false;
    let buf = "";
    socket.write("220 fake.smtp.local ESMTP ready\r\n");
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf-8");
      if (inData) {
        const endIdx = buf.indexOf("\r\n.\r\n");
        if (endIdx !== -1) {
          receivedData += buf.slice(0, endIdx);
          buf = buf.slice(endIdx + 5);
          inData = false;
          socket.write("250 2.0.0 OK queued\r\n");
        }
        return;
      }
      while (true) {
        const idx = buf.indexOf("\r\n");
        if (idx === -1) break;
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        receivedCommands.push(line);
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO ")) {
          socket.write("250-fake.smtp.local\r\n250 AUTH PLAIN LOGIN\r\n");
        } else if (upper.startsWith("AUTH PLAIN ")) {
          socket.write("235 2.7.0 Authentication successful\r\n");
        } else if (upper.startsWith("MAIL FROM:") || upper.startsWith("RCPT TO:")) {
          socket.write("250 2.1.0 OK\r\n");
        } else if (upper === "DATA") {
          inData = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
          break;
        } else if (upper === "QUIT") {
          socket.write("221 Bye\r\n");
          socket.end();
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as net.AddressInfo;
  try {
    const smtpCfg: SmtpConfig = {
      host: "127.0.0.1",
      port: addr.port,
      secure: false,
      user: "sender@fin.local",
      pass: "smtp-pass-123",
      from: "sender@fin.local",
      from_name: "fin-trace 金融情报",
      timeout_ms: 5000,
    };
    const res = await sendSmtpMail(smtpCfg, {
      to: "alice@example.com",
      subject: "盘前晨报测试",
      text: "纯文本内容",
      html: "<p>HTML 内容</p>",
    });
    assert.ok(res.messageId.startsWith("<"));
    assert.ok(receivedCommands.some((c) => c.startsWith("AUTH PLAIN ")));
    assert.ok(receivedCommands.includes("MAIL FROM:<sender@fin.local>"));
    assert.ok(receivedCommands.includes("RCPT TO:<alice@example.com>"));
    assert.ok(receivedData.includes("MIME-Version: 1.0"));

    // CRLF 注入拦截
    await assert.rejects(
      () => sendSmtpMail(smtpCfg, {
        to: "alice@example.com\r\nRCPT TO:<evil@example.com>",
        subject: "ok",
        text: "t",
        html: "<p>h</p>",
      }),
      SmtpError,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ─── 5. 勿扰窗口、实时推送、定时日报、退避重试与重启恢复（notifier.ts） ───

await test("notifier: 跨午夜勿扰时段 22:30–07:30 边界精确判定", () => {
  // Asia/Shanghai UTC+8
  const mk = (hour: number, min: number) => Date.UTC(2026, 11, 30, hour - 8, min, 0);
  const check = (h: number, m: number) => isInQuietHours(getLocalClock(mk(h, m), "Asia/Shanghai").minutesOfDay, "22:30", "07:30");
  assert.equal(check(22, 29), false);
  assert.equal(check(22, 30), true);
  assert.equal(check(0, 15), true);
  assert.equal(check(7, 29), true);
  assert.equal(check(7, 30), false);
});

await test("notifier: 实时门禁、同聚类幂等、勿扰并入次日晨报、空日报跳过与周末静音", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  try {
    // 2026-12-29 23:00 Asia/Shanghai = 2026-12-29 15:00 UTC (周二)
    let clockMs = Date.UTC(2026, 11, 29, 15, 0, 0);
    const userId = "u_notify";
    const ent = ensureEntity(db, { kg_entity_id: "kg_n1", canonical_name: "招商银行" }, clockMs);
    insertWatch(db, userId, ent.id, { notify_direct: true, notify_indirect: true }, clockMs);

    const sentPayloads: Array<{ channel: string; payload: unknown }> = [];
    const worker = new NotificationWorker(db, makeConfig(), {
      now: () => clockMs,
      listActiveUserIds: () => new Set([userId]),
      lookup: publicLookup,
      webhookPoster: async (_url, ch, payload) => {
        sentPayloads.push({ channel: ch, payload });
        return { statusCode: 200, bodyText: JSON.stringify({ code: 0, errcode: 0 }) };
      },
    });

    const saved = await worker.saveSettings(userId, {
      feishu_enabled: true,
      feishu_webhook_url: "https://open.feishu.cn/open-apis/bot/v2/hook/validtoken123456",
      realtime_enabled: true,
      quiet_hours_enabled: true,
      quiet_start: "22:30",
      quiet_end: "07:30",
      morning_digest_enabled: true,
      morning_digest_time: "08:30",
      timezone: "Asia/Shanghai",
    });
    assert.equal(saved.ok, true);

    // 创建 normal 事件 -> 不触发实时推送
    upsertEvent(db, {
      ku_id: "ku_norm", event_type: "strategic_cooperation", summary: "常规合作", description: "",
      event_time: "2026-12-29T14:00:00Z", published_at: null, cluster_id: null, source_name: "媒体", source_url: null, payload: null,
    }, clockMs);
    upsertEventParticipant(db, "ku_norm", { mention: "招商银行", entity_id: ent.id, role: "合作方", resolved: true });
    const normItem = upsertIntelligenceItem(db, {
      target_entity_id: ent.id, event_id: "ku_norm", kind: "direct", title: "常规合作", summary: "常规合作", relevance_reason: "直接",
    }, clockMs);
    assert.equal(worker.enqueueRealtimeForItems([normItem.id], { isInitial: false }), 0);

    // 创建 high 事件但 isInitial=true -> 不触发实时推送
    upsertEvent(db, {
      ku_id: "ku_high_q", event_type: "regulatory_action", summary: "夜间监管处罚", description: "",
      event_time: "2026-12-29T14:30:00Z", published_at: null, cluster_id: "clu_night", source_name: "监管", source_url: null, payload: null,
    }, clockMs);
    upsertEventParticipant(db, "ku_high_q", { mention: "招商银行", entity_id: ent.id, role: "主体", resolved: true });
    const highItem1 = upsertIntelligenceItem(db, {
      target_entity_id: ent.id, event_id: "ku_high_q", kind: "direct", title: "监管处罚", summary: "夜间监管处罚", relevance_reason: "直接",
    }, clockMs);
    assert.equal(worker.enqueueRealtimeForItems([highItem1.id], { isInitial: true }), 0);

    // 23:00 勿扰时段触发同 cluster 两次 -> 仅写入 1 条 skipped，不发包
    upsertEvent(db, {
      ku_id: "ku_high_q2", event_type: "regulatory_action", summary: "夜间监管处罚重复报道", description: "",
      event_time: "2026-12-29T14:35:00Z", published_at: null, cluster_id: "clu_night", source_name: "媒体", source_url: null, payload: null,
    }, clockMs);
    upsertEventParticipant(db, "ku_high_q2", { mention: "招商银行", entity_id: ent.id, role: "主体", resolved: true });
    const highItem2 = upsertIntelligenceItem(db, {
      target_entity_id: ent.id, event_id: "ku_high_q2", kind: "direct", title: "重复", summary: "夜间监管处罚重复报道", relevance_reason: "直接",
    }, clockMs);
    assert.equal(worker.enqueueRealtimeForItems([highItem1.id, highItem2.id], { isInitial: false }), 0);
    const nightLogs = listRecentDeliveries(db, userId, 10);
    assert.equal(nightLogs.length, 1);
    assert.equal(nightLogs[0].status, "skipped");
    assert.equal(sentPayloads.length, 0);

    // 次日 08:30 盘前晨报（2026-12-30 00:30 UTC）-> 自动并入夜间静默事件并发送
    clockMs = Date.UTC(2026, 11, 30, 0, 30, 0);
    const enqueued = await worker.evaluateDueDigests(clockMs);
    assert.equal(enqueued, 1);
    await worker.drainQueue();
    assert.equal(sentPayloads.length, 1);
    const digestLog = listRecentDeliveries(db, userId, 10).find((l) => l.kind === "digest_morning");
    assert.equal(digestLog?.status, "sent");
    const snap = JSON.parse(digestLog!.payload_json) as { digest: { highlights: DigestEntry[]; stats: { quiet_deferred_count: number } } };
    assert.equal(snap.digest.stats.quiet_deferred_count, 1);
    assert.equal(snap.digest.highlights[0].quiet_deferred, true);

    // 再过 1 天（2026-12-31 08:30，无新情报）-> 写 skipped_empty 且不发空消息
    clockMs = Date.UTC(2026, 11, 31, 0, 30, 0);
    assert.equal(await worker.evaluateDueDigests(clockMs), 0);
    const emptyCursor = getDigestCursor(db, userId, "morning", "2026-12-31");
    assert.equal(emptyCursor?.outcome, "skipped_empty");
    assert.equal(sentPayloads.length, 1);

    // 开启周末静音，周六 2027-01-02 08:30 -> skipped_weekend
    await worker.saveSettings(userId, { weekend_mute: true });
    clockMs = Date.UTC(2027, 0, 2, 0, 30, 0);
    assert.equal(await worker.evaluateDueDigests(clockMs), 0);
    const weekendCursor = getDigestCursor(db, userId, "morning", "2027-01-02");
    assert.equal(weekendCursor?.outcome, "skipped_weekend");
  } finally {
    db.close();
  }
});

await test("notifier: 失败指数退避、不可重试直接失败与模拟重启租约恢复", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  try {
    let clockMs = Date.UTC(2026, 11, 30, 2, 0, 0); // 10:00 Asia/Shanghai（非勿扰）
    const userId = "u_retry";
    const ent = ensureEntity(db, { kg_entity_id: "kg_r1", canonical_name: "平安银行" }, clockMs);
    insertWatch(db, userId, ent.id, { notify_direct: true, notify_indirect: true }, clockMs);

    let mode: "fail500" | "fail400" | "ok" = "fail500";
    let calls = 0;
    const mkWorker = () => new NotificationWorker(db, makeConfig({ max_attempts: 4, backoff_base_ms: 60_000, lease_ms: 120_000 }), {
      now: () => clockMs,
      listActiveUserIds: () => new Set([userId]),
      lookup: publicLookup,
      webhookPoster: async () => {
        calls += 1;
        if (mode === "fail500") return { statusCode: 502, bodyText: "bad gateway" };
        if (mode === "fail400") throw new WebhookTransportError("Webhook 拒绝跟随重定向", { retryable: false, httpStatus: 302 });
        return { statusCode: 200, bodyText: JSON.stringify({ code: 0 }) };
      },
    });

    const w1 = mkWorker();
    await w1.saveSettings(userId, {
      feishu_enabled: true,
      feishu_webhook_url: "https://open.feishu.cn/open-apis/bot/v2/hook/retrytoken12345",
      realtime_enabled: true,
      quiet_hours_enabled: false,
    });

    upsertEvent(db, {
      ku_id: "ku_r1", event_type: "debt_default", summary: "债券违约", description: "",
      event_time: "2026-12-30T01:50:00Z", published_at: null, cluster_id: "clu_r1", source_name: "公告", source_url: null, payload: null,
    }, clockMs);
    upsertEventParticipant(db, "ku_r1", { mention: "平安银行", entity_id: ent.id, role: "主体", resolved: true });
    const item1 = upsertIntelligenceItem(db, {
      target_entity_id: ent.id, event_id: "ku_r1", kind: "direct", title: "违约", summary: "债券违约", relevance_reason: "直接",
    }, clockMs);

    // 停掉 w1 防止异步自动 drain，手动步进测试指数退避
    await w1.stop();
    const w2 = mkWorker();
    // 直接入队（w2 未 stop，enqueue 后会触发一次 drain）
    w2.enqueueRealtimeForItems([item1.id]);
    await new Promise((r) => setTimeout(r, 30));

    let row = listRecentDeliveries(db, userId, 10)[0];
    assert.equal(row.status, "pending");
    assert.equal(row.attempts, 1);
    assert.equal(row.next_attempt_at, clockMs + 60_000);

    // 第 2 次失败 -> 退避 2m
    clockMs += 60_000;
    await w2.drainQueue();
    row = listRecentDeliveries(db, userId, 10)[0];
    assert.equal(row.status, "pending");
    assert.equal(row.attempts, 2);
    assert.equal(row.next_attempt_at, clockMs + 120_000);

    // 模拟进程崩溃：人为把记录置为 sending 且租约过期，然后新建 Worker 实例恢复
    db.run("UPDATE notification_deliveries SET status = 'sending', lease_until = ? WHERE id = ?", clockMs - 1000, row.id);
    mode = "ok";
    const wRestarted = mkWorker();
    const recovered = await wRestarted.drainQueue();
    assert.equal(recovered, 1);
    row = listRecentDeliveries(db, userId, 10)[0];
    assert.equal(row.status, "sent");

    // 重启后再次触发同一 cluster -> 幂等不重复发
    const callsBefore = calls;
    wRestarted.enqueueRealtimeForItems([item1.id]);
    await wRestarted.drainQueue();
    assert.equal(calls, callsBefore);

    // 不可重试错误（如 302 重定向）直接 failed，不退避
    mode = "fail400";
    upsertEvent(db, {
      ku_id: "ku_r2", event_type: "sanction", summary: "制裁处罚", description: "",
      event_time: "2026-12-30T01:55:00Z", published_at: null, cluster_id: "clu_r2", source_name: "公告", source_url: null, payload: null,
    }, clockMs);
    upsertEventParticipant(db, "ku_r2", { mention: "平安银行", entity_id: ent.id, role: "主体", resolved: true });
    const item2 = upsertIntelligenceItem(db, {
      target_entity_id: ent.id, event_id: "ku_r2", kind: "direct", title: "制裁", summary: "制裁处罚", relevance_reason: "直接",
    }, clockMs);
    wRestarted.enqueueRealtimeForItems([item2.id]);
    await new Promise((r) => setTimeout(r, 30));
    const failedRow = listRecentDeliveries(db, userId, 10).find((r) => r.event_group_key === "cluster:clu_r2");
    assert.equal(failedRow?.status, "failed");
    assert.equal(failedRow?.attempts, 1);
  } finally {
    db.close();
  }
});

// ─── 6. HTTP API 与脱敏红线（handler.ts） ───

async function invokeHandler(
  module: IntelligenceModule,
  userId: string,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload = body === undefined ? "" : JSON.stringify(body);
  const req = Readable.from(payload ? [Buffer.from(payload)] : []) as IncomingMessage;
  req.method = method;
  req.url = url;
  req.headers = { "content-type": "application/json" };

  let status = 200;
  let raw = "";
  const res = {
    writeHead(code: number) { status = code; return res; },
    end(chunk?: string | Buffer) { if (chunk) raw += chunk.toString(); },
  } as unknown as ServerResponse;

  const handled = await handleIntelligenceRequest(req, res, userId, module);
  assert.equal(handled, true);
  return { status, json: raw ? JSON.parse(raw) as Record<string, unknown> : {} };
}

await test("handler: /digest, /notifications/settings 脱敏与三态更新、SSRF 400 拒绝、/test 与 /logs", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  try {
    const userId = "u_api";
    const cfg = makeConfig();
    const notifier = new NotificationWorker(db, cfg, {
      lookup: publicLookup,
      listActiveUserIds: () => new Set([userId]),
      getUserById: () => ({
        id: userId, email: "alice@example.com", password_hash: "h", display_name: "Alice",
        usage_limit: 20, usage_count: 0, disabled: false, created_at: "2026-01-01T00:00:00Z",
      }),
      webhookPoster: async () => ({ statusCode: 200, bodyText: JSON.stringify({ code: 0 }) }),
    });
    const mod: IntelligenceModule = {
      enabled: true, available: true, config: cfg, db, gateway: null, scheduler: null, notifier, message: "",
    };

    // 1. GET /digest 非法 hours 返 400，合法返 200
    assert.equal((await invokeHandler(mod, userId, "GET", "/api/account/digest?hours=abc")).status, 400);
    const digRes = await invokeHandler(mod, userId, "GET", "/api/account/digest?hours=24");
    assert.equal(digRes.status, 200);
    assert.equal(digRes.json.has_effective_updates, false);

    // 2. PUT /notifications/settings 拒绝内网 SSRF 地址
    const ssrfRes = await invokeHandler(mod, userId, "PUT", "/api/account/notifications/settings", {
      feishu_enabled: true,
      feishu_webhook_url: "http://127.0.0.1:3001/api/health",
    });
    assert.equal(ssrfRes.status, 400);

    // 3. 保存合法飞书地址与 Secret -> 回显脱敏且不泄露明文
    const secretVal = "super-secret-feishu-key-999";
    const tokenVal = "abcd1234567890wxyz";
    const putOk = await invokeHandler(mod, userId, "PUT", "/api/account/notifications/settings", {
      feishu_enabled: true,
      feishu_webhook_url: `https://open.feishu.cn/open-apis/bot/v2/hook/${tokenVal}`,
      feishu_secret: secretVal,
    });
    assert.equal(putOk.status, 200);
    const rawPutText = JSON.stringify(putOk.json);
    assert.ok(!rawPutText.includes(secretVal));
    assert.ok(!rawPutText.includes(tokenVal));

    const getRes = await invokeHandler(mod, userId, "GET", "/api/account/notifications/settings");
    assert.equal(getRes.status, 200);
    const rawGetText = JSON.stringify(getRes.json);
    assert.ok(!rawGetText.includes(secretVal));
    assert.ok(!rawGetText.includes(tokenVal));
    assert.equal((getRes.json.settings as Record<string, unknown>).feishu_secret_configured, true);
    assert.equal((getRes.json.capabilities as Record<string, unknown>).email_available, false);

    // 4. 三态更新：不传 feishu_secret 保留原值；传 "" 清空
    await invokeHandler(mod, userId, "PUT", "/api/account/notifications/settings", { weekend_mute: true });
    assert.equal(getNotificationSettingsRow(db, userId)?.feishu_secret, secretVal);
    await invokeHandler(mod, userId, "PUT", "/api/account/notifications/settings", { feishu_secret: "" });
    assert.equal(getNotificationSettingsRow(db, userId)?.feishu_secret, null);

    // 5. POST /test & GET /logs
    const testRes = await invokeHandler(mod, userId, "POST", "/api/account/notifications/test", { channel: "feishu" });
    assert.equal(testRes.status, 200);
    assert.equal(testRes.json.ok, true);
    const logsRes = await invokeHandler(mod, userId, "GET", "/api/account/notifications/logs?limit=10");
    assert.equal(logsRes.status, 200);
    const items = logsRes.json.items as Array<Record<string, unknown>>;
    assert.equal(items.length, 1);
    assert.equal(items[0].status, "sent");
    assert.equal(items[0].kind, "test");
  } finally {
    db.close();
  }
});

// ─── 7. 阶段 2 盲审修复回归测试（P1 + P2-1..P2-4） ───

await test("P1 smtp: 超时立即销毁 socket 防泄漏与后台发信，且销毁阶段不触发未捕获 error", async () => {
  let serverSocketClosed = false;
  const hungServer = net.createServer((socket) => {
    socket.on("close", () => { serverSocketClosed = true; });
    // 故意不返回 220 greeting，模拟连接卡死超时
  });
  await new Promise<void>((resolve) => hungServer.listen(0, "127.0.0.1", resolve));
  const addr = hungServer.address() as net.AddressInfo;
  try {
    await assert.rejects(
      () => sendSmtpMail(
        {
          host: "127.0.0.1",
          port: addr.port,
          secure: false,
          user: "",
          pass: "",
          from: "sender@fin.local",
          from_name: "fin-trace",
          timeout_ms: 150,
        },
        { to: "bob@example.com", subject: "timeout", text: "t", html: "<p>h</p>" },
      ),
      (err: unknown) => err instanceof SmtpError && err.retryable === true && err.message.includes("超时"),
    );
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(serverSocketClosed, true, "超时后底层 socket 应已被销毁关闭");
  } finally {
    await new Promise<void>((resolve) => hungServer.close(() => resolve()));
  }
});

await test("P2-1 ssrf: 拦截 IPv6 保留与过渡地址段（IPv4-compatible / NAT64 / 6to4 / Teredo / discard / site-local）", () => {
  const blockedIpv6 = [
    "::127.0.0.1",             // IPv4-compatible ::0.0.0.0/96
    "::0.0.0.1",               // ::/96
    "64:ff9b::127.0.0.1",      // NAT64 64:ff9b::/96
    "64:ff9b:1::1",            // NAT64 64:ff9b:1::/48
    "2002:7f00:0001::1",       // 6to4 2002::/16
    "2001:0000:4136:e378::1",  // Teredo 2001::/32
    "100::1",                  // Discard 100::/64
    "fec0::1",                 // Deprecated site-local fec0::/10
  ];
  for (const ip of blockedIpv6) {
    assert.equal(isPrivateOrReservedIp(ip), true, `应拦截 IPv6 过渡/保留地址: ${ip}`);
  }
  assert.equal(isPrivateOrReservedIp("2606:4700:4700::1111"), false, "公网 IPv6 不应误杀");
});

await test("P2-2 smtp: 非本地主机明文无 STARTTLS 时拒绝发送 AUTH 凭据（防降级窃取）", async () => {
  const commands: string[] = [];
  const plainServer = net.createServer((socket) => {
    let buf = "";
    socket.write("220 plain.smtp.example ESMTP ready\r\n");
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf-8");
      while (true) {
        const idx = buf.indexOf("\r\n");
        if (idx === -1) break;
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        commands.push(line);
        if (line.toUpperCase().startsWith("EHLO ")) {
          // 刻意不声明 STARTTLS（模拟中间人剥离）
          socket.write("250-plain.smtp.example\r\n250 AUTH PLAIN LOGIN\r\n");
        }
      }
    });
  });
  await new Promise<void>((resolve) => plainServer.listen(0, "127.0.0.1", resolve));
  const addr = plainServer.address() as net.AddressInfo;
  try {
    await assert.rejects(
      () => sendSmtpMail(
        {
          host: "smtp.remote-provider.example",
          port: addr.port,
          secure: false,
          user: "alice@remote.example",
          pass: "secret-password",
          from: "alice@remote.example",
          from_name: "fin-trace",
          timeout_ms: 2000,
        },
        { to: "bob@example.com", subject: "test", text: "t", html: "<p>h</p>" },
        { netConnect: (_opts, cb) => net.connect({ host: "127.0.0.1", port: addr.port }, cb) },
      ),
      (err: unknown) => err instanceof SmtpError && err.retryable === false && err.message.includes("STARTTLS"),
    );
    assert.equal(commands.some((c) => c.toUpperCase().startsWith("AUTH ")), false, "绝不能在未加密连接上发送 AUTH 指令");
  } finally {
    await new Promise<void>((resolve) => plainServer.close(() => resolve()));
  }
});

await test("P2-3 repositories: 仅勿扰时段静默条目计入 quiet_deferred，通道关闭跳过不误标", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  try {
    const now = Date.UTC(2026, 11, 30, 0, 30, 0);
    const userId = "u_skip_sep";
    insertNotificationDelivery(db, {
      user_id: userId,
      channel: "feishu",
      kind: "realtime",
      idempotency_key: "rt:u_skip_sep:feishu:ku:quiet1",
      item_id: "item_quiet",
      status: "skipped",
      max_attempts: 4,
      next_attempt_at: now,
      payload_json: "{}",
      title: "夜间静默",
      last_error: "勿扰时段（22:30–07:30）已静默，已并入次日晨报",
      now: now - 3_600_000,
    });
    insertNotificationDelivery(db, {
      user_id: userId,
      channel: "feishu",
      kind: "realtime",
      idempotency_key: "rt:u_skip_sep:feishu:ku:closed1",
      item_id: "item_channel_closed",
      status: "skipped",
      max_attempts: 4,
      next_attempt_at: now,
      payload_json: "{}",
      title: "通道已关闭",
      last_error: "飞书通道已关闭或地址已清空",
      now: now - 3_600_000,
    });

    const deferred = listQuietDeferredItemIds(db, userId, now - 24 * 3_600_000);
    assert.deepEqual(deferred, ["item_quiet"]);
  } finally {
    db.close();
  }
});

await test("P2-4 ui: 飞书 Secret 更换留空保留原值、输入新值覆盖、清除显式传 null", () => {
  assert.equal(resolveFeishuSecretPatch("keep", ""), undefined);
  assert.equal(resolveFeishuSecretPatch("keep", "ignored"), undefined);
  assert.equal(resolveFeishuSecretPatch("replace", ""), undefined);
  assert.equal(resolveFeishuSecretPatch("replace", "   "), undefined);
  assert.equal(resolveFeishuSecretPatch("replace", " new-secret "), "new-secret");
  assert.equal(resolveFeishuSecretPatch("clear", ""), null);
});

// ─── 汇总 ───
console.log(`intelligence-digest-notify tests: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  for (const f of failures) console.error("FAIL:", f);
  process.exit(1);
}
