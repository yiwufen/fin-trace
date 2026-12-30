// 设置页「推送与日报」区块 — 三通道配置（脱敏回显）、防打扰策略、测试发送与最近 10 条投递日志
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { intelligenceApi, errorMessage } from "../api";
import type {
  DeliveryLogItem, DeliveryStatus, NotificationCapabilities, NotificationChannel,
  NotificationKind, NotificationSettingsPatch, NotificationSettingsView,
} from "../types";
import { formatDateTime, type Tone } from "../format";
import { Badge, Button, ErrorState, Field, inputClass, Loading, SectionTitle, Toggle } from "./ui";

const TIMEZONES = [
  { value: "Asia/Shanghai", label: "Asia/Shanghai（北京时间 UTC+8）" },
  { value: "Asia/Hong_Kong", label: "Asia/Hong_Kong（香港时间 UTC+8）" },
  { value: "Asia/Singapore", label: "Asia/Singapore（新加坡 UTC+8）" },
  { value: "Asia/Tokyo", label: "Asia/Tokyo（东京 UTC+9）" },
  { value: "UTC", label: "UTC（协调世界时）" },
  { value: "America/New_York", label: "America/New_York（美东时间）" },
  { value: "Europe/London", label: "Europe/London（伦敦时间）" },
];

function channelLabel(ch: NotificationChannel): string {
  switch (ch) {
    case "feishu": return "飞书";
    case "wecom": return "企业微信";
    case "email": return "邮件";
  }
}

function kindLabel(kind: NotificationKind): string {
  switch (kind) {
    case "realtime": return "实时异动";
    case "digest_morning": return "盘前晨报";
    case "digest_evening": return "盘后复盘";
    case "test": return "测试消息";
  }
}

function statusBadge(status: DeliveryStatus): { label: string; tone: Tone } {
  switch (status) {
    case "sent": return { label: "成功", tone: "green" };
    case "failed": return { label: "失败", tone: "red" };
    case "pending": return { label: "待重试", tone: "amber" };
    case "sending": return { label: "发送中", tone: "amber" };
    case "skipped": return { label: "已静默", tone: "gray" };
  }
}

export type FeishuSecretEditMode = "keep" | "replace" | "clear";

/** 飞书 Secret 三态提交映射：keep 保持不变；replace 仅在输入非空时覆盖；clear 显式清空 */
export function resolveFeishuSecretPatch(
  mode: FeishuSecretEditMode,
  input: string,
): string | null | undefined {
  if (mode === "clear") return null;
  if (mode === "replace") {
    const trimmed = input.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

interface FormState {
  feishu_enabled: boolean;
  feishu_webhook_input: string;
  feishu_webhook_dirty: boolean;
  feishu_secret_input: string;
  feishu_secret_mode: FeishuSecretEditMode;
  wecom_enabled: boolean;
  wecom_webhook_input: string;
  wecom_webhook_dirty: boolean;
  email_enabled: boolean;
  email_address: string;
  realtime_enabled: boolean;
  quiet_hours_enabled: boolean;
  quiet_start: string;
  quiet_end: string;
  morning_digest_enabled: boolean;
  morning_digest_time: string;
  evening_digest_enabled: boolean;
  evening_digest_time: string;
  weekend_mute: boolean;
  timezone: string;
}

function formFromView(v: NotificationSettingsView): FormState {
  return {
    feishu_enabled: v.feishu_enabled,
    feishu_webhook_input: "",
    feishu_webhook_dirty: false,
    feishu_secret_input: "",
    feishu_secret_mode: v.feishu_secret_configured ? "keep" : "replace",
    wecom_enabled: v.wecom_enabled,
    wecom_webhook_input: "",
    wecom_webhook_dirty: false,
    email_enabled: v.email_enabled,
    email_address: v.email_address ?? "",
    realtime_enabled: v.realtime_enabled,
    quiet_hours_enabled: v.quiet_hours_enabled,
    quiet_start: v.quiet_start,
    quiet_end: v.quiet_end,
    morning_digest_enabled: v.morning_digest_enabled,
    morning_digest_time: v.morning_digest_time,
    evening_digest_enabled: v.evening_digest_enabled,
    evening_digest_time: v.evening_digest_time,
    weekend_mute: v.weekend_mute,
    timezone: v.timezone,
  };
}

export function NotificationSettingsSection(): ReactNode {
  const [view, setView] = useState<NotificationSettingsView | null>(null);
  const [caps, setCaps] = useState<NotificationCapabilities | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [logs, setLogs] = useState<DeliveryLogItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [logsLoading, setLogsLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testingChannel, setTestingChannel] = useState<NotificationChannel | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "green" | "red"; text: string } | null>(null);
  const [testFeedback, setTestFeedback] = useState<Partial<Record<NotificationChannel, { ok: boolean; text: string }>>>({});

  const loadLogs = useCallback(async () => {
    setLogsLoading(true);
    try {
      const res = await intelligenceApi.notificationLogs(10);
      setLogs(res.items);
    } catch {
      // 忽略日志瞬时刷新失败
    } finally {
      setLogsLoading(false);
    }
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [settingsRes, logsRes] = await Promise.all([
        intelligenceApi.notificationSettings(),
        intelligenceApi.notificationLogs(10),
      ]);
      setView(settingsRes.settings);
      setCaps(settingsRes.capabilities);
      setForm(formFromView(settingsRes.settings));
      setLogs(logsRes.items);
    } catch (err) {
      setLoadError(errorMessage(err, "推送与日报设置读取失败"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadAll(); }, [loadAll]);

  const isDirty = useCallback((f: FormState, v: NotificationSettingsView): boolean => {
    const secretChanged = f.feishu_secret_mode === "clear"
      || (f.feishu_secret_mode === "replace" && f.feishu_secret_input.trim().length > 0);
    return f.feishu_enabled !== v.feishu_enabled
      || f.feishu_webhook_dirty
      || secretChanged
      || f.wecom_enabled !== v.wecom_enabled
      || f.wecom_webhook_dirty
      || f.email_enabled !== v.email_enabled
      || f.email_address.trim() !== (v.email_address ?? "")
      || f.realtime_enabled !== v.realtime_enabled
      || f.quiet_hours_enabled !== v.quiet_hours_enabled
      || f.quiet_start !== v.quiet_start
      || f.quiet_end !== v.quiet_end
      || f.morning_digest_enabled !== v.morning_digest_enabled
      || f.morning_digest_time !== v.morning_digest_time
      || f.evening_digest_enabled !== v.evening_digest_enabled
      || f.evening_digest_time !== v.evening_digest_time
      || f.weekend_mute !== v.weekend_mute
      || f.timezone !== v.timezone;
  }, []);

  const buildPatch = useCallback((f: FormState): NotificationSettingsPatch => {
    const patch: NotificationSettingsPatch = {
      feishu_enabled: f.feishu_enabled,
      wecom_enabled: f.wecom_enabled,
      email_enabled: f.email_enabled,
      email_address: f.email_address.trim() || null,
      realtime_enabled: f.realtime_enabled,
      quiet_hours_enabled: f.quiet_hours_enabled,
      quiet_start: f.quiet_start,
      quiet_end: f.quiet_end,
      morning_digest_enabled: f.morning_digest_enabled,
      morning_digest_time: f.morning_digest_time,
      evening_digest_enabled: f.evening_digest_enabled,
      evening_digest_time: f.evening_digest_time,
      weekend_mute: f.weekend_mute,
      timezone: f.timezone,
    };
    if (f.feishu_webhook_dirty) {
      patch.feishu_webhook_url = f.feishu_webhook_input.trim() || null;
    }
    const secretPatch = resolveFeishuSecretPatch(f.feishu_secret_mode, f.feishu_secret_input);
    if (secretPatch !== undefined) {
      patch.feishu_secret = secretPatch;
    }
    if (f.wecom_webhook_dirty) {
      patch.wecom_webhook_url = f.wecom_webhook_input.trim() || null;
    }
    return patch;
  }, []);

  const saveForm = useCallback(async (): Promise<boolean> => {
    if (!form) return false;
    setSaving(true);
    setFeedback(null);
    try {
      const res = await intelligenceApi.saveNotificationSettings(buildPatch(form));
      setView(res.settings);
      setForm(formFromView(res.settings));
      setFeedback({ tone: "green", text: "推送与日报设置已保存" });
      return true;
    } catch (err) {
      setFeedback({ tone: "red", text: errorMessage(err, "保存失败") });
      return false;
    } finally {
      setSaving(false);
    }
  }, [form, buildPatch]);

  const sendTest = useCallback(async (channel: NotificationChannel) => {
    if (!form || !view) return;
    setTestingChannel(channel);
    setTestFeedback((prev) => ({ ...prev, [channel]: undefined }));
    try {
      if (isDirty(form, view)) {
        const saved = await saveForm();
        if (!saved) return;
      }
      const res = await intelligenceApi.testNotification(channel);
      setTestFeedback((prev) => ({
        ...prev,
        [channel]: res.ok
          ? { ok: true, text: "测试消息发送成功，请查收" }
          : { ok: false, text: res.error || "测试发送失败" },
      }));
      await loadLogs();
    } catch (err) {
      setTestFeedback((prev) => ({
        ...prev,
        [channel]: { ok: false, text: errorMessage(err, "测试发送失败") },
      }));
      await loadLogs();
    } finally {
      setTestingChannel(null);
    }
  }, [form, view, isDirty, saveForm, loadLogs]);

  if (loading) {
    return (
      <section className="bg-white border border-gray-200 rounded-xl p-4 sm:p-5 shadow-sm">
        <SectionTitle>推送与日报</SectionTitle>
        <Loading label="加载推送设置…" />
      </section>
    );
  }

  if (loadError || !form || !view || !caps) {
    return (
      <section className="bg-white border border-gray-200 rounded-xl p-4 sm:p-5 shadow-sm">
        <SectionTitle>推送与日报</SectionTitle>
        <ErrorState message={loadError ?? "无法加载推送设置"} onRetry={() => void loadAll()} />
      </section>
    );
  }

  const updateForm = (patch: Partial<FormState>) => {
    setForm((prev) => (prev ? { ...prev, ...patch } : prev));
    setFeedback(null);
  };

  return (
    <section className="bg-white border border-gray-200 rounded-xl p-4 sm:p-5 shadow-sm space-y-5">
      <SectionTitle extra={<Badge tone="blue">0 额度消耗</Badge>}>推送与日报</SectionTitle>

      {/* 1. 三通道配置 */}
      <div className="space-y-3">
        {/* 飞书机器人 */}
        <div className="rounded-xl border border-gray-200 p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Toggle
                checked={form.feishu_enabled}
                onChange={(checked) => updateForm({ feishu_enabled: checked })}
                label="开启飞书机器人推送"
              />
              <span className="text-sm font-medium text-gray-900">飞书机器人</span>
              <Badge tone={view.feishu_webhook_configured ? "green" : "gray"}>
                {view.feishu_webhook_configured ? "已配置" : "未配置"}
              </Badge>
            </div>
            <Button
              size="sm"
              variant="secondary"
              loading={testingChannel === "feishu"}
              disabled={saving || (!view.feishu_webhook_configured && !form.feishu_webhook_input.trim())}
              onClick={() => void sendTest("feishu")}
            >
              发送测试消息
            </Button>
          </div>

          {view.feishu_webhook_configured && !form.feishu_webhook_dirty ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-gray-50 px-3 py-2 text-xs">
              <span className="text-gray-600 break-all font-mono">{view.feishu_webhook_masked}</span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => updateForm({ feishu_webhook_dirty: true, feishu_webhook_input: "" })}
                  className="text-blue-600 hover:text-blue-800 font-medium cursor-pointer"
                >
                  更换
                </button>
                <button
                  type="button"
                  onClick={() => updateForm({ feishu_webhook_dirty: true, feishu_webhook_input: "", feishu_enabled: false })}
                  className="text-red-600 hover:text-red-800 font-medium cursor-pointer"
                >
                  清除
                </button>
              </div>
            </div>
          ) : (
            <Field label="Webhook 地址（仅限 HTTPS）" hint="支持 open.feishu.cn / open.larksuite.com 自定义机器人地址">
              <input
                type="url"
                value={form.feishu_webhook_input}
                onChange={(e) => updateForm({ feishu_webhook_dirty: true, feishu_webhook_input: e.target.value })}
                placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
                className={inputClass}
              />
            </Field>
          )}

          {view.feishu_secret_configured && form.feishu_secret_mode === "keep" ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-gray-50 px-3 py-2 text-xs">
              <span className="text-gray-600">已配置签名密钥（Secret 已脱敏保护）</span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => updateForm({ feishu_secret_mode: "replace", feishu_secret_input: "" })}
                  className="text-blue-600 hover:text-blue-800 font-medium cursor-pointer"
                >
                  更换
                </button>
                <button
                  type="button"
                  onClick={() => updateForm({ feishu_secret_mode: "clear", feishu_secret_input: "" })}
                  className="text-red-600 hover:text-red-800 font-medium cursor-pointer"
                >
                  清除
                </button>
              </div>
            </div>
          ) : form.feishu_secret_mode === "clear" ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs">
              <span className="text-amber-800">点击「保存设置」后将清除已配置的签名密钥</span>
              <button
                type="button"
                onClick={() => updateForm({ feishu_secret_mode: "keep", feishu_secret_input: "" })}
                className="text-blue-600 hover:text-blue-800 font-medium cursor-pointer shrink-0"
              >
                撤销
              </button>
            </div>
          ) : (
            <div className="space-y-1.5">
              <Field
                label="签名密钥 Secret（可选）"
                hint={view.feishu_secret_configured ? "输入新密钥以替换原密钥；留空直接保存将保留原密钥" : "若飞书机器人启用了「签名校验」，请填写对应密钥"}
              >
                <input
                  type="password"
                  autoComplete="new-password"
                  value={form.feishu_secret_input}
                  onChange={(e) => updateForm({ feishu_secret_mode: "replace", feishu_secret_input: e.target.value })}
                  placeholder={view.feishu_secret_configured ? "输入新的签名密钥（留空保留原值）" : "可选，留空表示不启用签名校验"}
                  className={inputClass}
                />
              </Field>
              {view.feishu_secret_configured && (
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => updateForm({ feishu_secret_mode: "keep", feishu_secret_input: "" })}
                    className="text-xs text-gray-500 hover:text-gray-800 cursor-pointer"
                  >
                    取消更换
                  </button>
                </div>
              )}
            </div>
          )}

          {testFeedback.feishu && (
            <p className={`text-xs ${testFeedback.feishu.ok ? "text-emerald-700" : "text-red-600"}`}>
              {testFeedback.feishu.text}
            </p>
          )}
        </div>

        {/* 企业微信机器人 */}
        <div className="rounded-xl border border-gray-200 p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Toggle
                checked={form.wecom_enabled}
                onChange={(checked) => updateForm({ wecom_enabled: checked })}
                label="开启企业微信机器人推送"
              />
              <span className="text-sm font-medium text-gray-900">企业微信机器人</span>
              <Badge tone={view.wecom_webhook_configured ? "green" : "gray"}>
                {view.wecom_webhook_configured ? "已配置" : "未配置"}
              </Badge>
            </div>
            <Button
              size="sm"
              variant="secondary"
              loading={testingChannel === "wecom"}
              disabled={saving || (!view.wecom_webhook_configured && !form.wecom_webhook_input.trim())}
              onClick={() => void sendTest("wecom")}
            >
              发送测试消息
            </Button>
          </div>

          {view.wecom_webhook_configured && !form.wecom_webhook_dirty ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-gray-50 px-3 py-2 text-xs">
              <span className="text-gray-600 break-all font-mono">{view.wecom_webhook_masked}</span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => updateForm({ wecom_webhook_dirty: true, wecom_webhook_input: "" })}
                  className="text-blue-600 hover:text-blue-800 font-medium cursor-pointer"
                >
                  更换
                </button>
                <button
                  type="button"
                  onClick={() => updateForm({ wecom_webhook_dirty: true, wecom_webhook_input: "", wecom_enabled: false })}
                  className="text-red-600 hover:text-red-800 font-medium cursor-pointer"
                >
                  清除
                </button>
              </div>
            </div>
          ) : (
            <Field label="Webhook 地址（仅限 HTTPS）" hint="支持 qyapi.weixin.qq.com 群机器人地址">
              <input
                type="url"
                value={form.wecom_webhook_input}
                onChange={(e) => updateForm({ wecom_webhook_dirty: true, wecom_webhook_input: e.target.value })}
                placeholder="https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=..."
                className={inputClass}
              />
            </Field>
          )}

          {testFeedback.wecom && (
            <p className={`text-xs ${testFeedback.wecom.ok ? "text-emerald-700" : "text-red-600"}`}>
              {testFeedback.wecom.text}
            </p>
          )}
        </div>

        {/* 邮件日报（SMTP） */}
        <div className="rounded-xl border border-gray-200 p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Toggle
                checked={form.email_enabled}
                disabled={!caps.email_available}
                onChange={(checked) => updateForm({ email_enabled: checked })}
                label="开启邮件日报推送"
              />
              <span className="text-sm font-medium text-gray-900">邮件日报（SMTP）</span>
              <Badge tone={caps.email_available ? "green" : "gray"}>
                {caps.email_available ? "服务可用" : "未配置 SMTP"}
              </Badge>
            </div>
            <Button
              size="sm"
              variant="secondary"
              loading={testingChannel === "email"}
              disabled={saving || !caps.email_available}
              onClick={() => void sendTest("email")}
            >
              发送测试消息
            </Button>
          </div>

          {!caps.email_available && (
            <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
              {caps.email_unavailable_reason ?? "服务端尚未配置 SMTP 邮件服务"}，当前不影响飞书/企微推送与站内今日速览。
            </p>
          )}

          <Field label="收件邮箱" hint={`留空默认使用账号注册邮箱（${caps.default_email || "未设置"}）`}>
            <input
              type="email"
              value={form.email_address}
              disabled={!caps.email_available}
              onChange={(e) => updateForm({ email_address: e.target.value })}
              placeholder={caps.default_email || "name@example.com"}
              className={inputClass}
            />
          </Field>

          {testFeedback.email && (
            <p className={`text-xs ${testFeedback.email.ok ? "text-emerald-700" : "text-red-600"}`}>
              {testFeedback.email.text}
            </p>
          )}
        </div>
      </div>

      {/* 2. 投递策略与防打扰 */}
      <div className="rounded-xl border border-gray-200 p-3.5 space-y-3.5">
        <h3 className="text-xs font-semibold text-gray-700">投递策略与防打扰</h3>

        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-sm text-gray-800">重点异动实时推送</p>
            <p className="text-xs text-gray-400">仅高优先级重点异动触发即时推送，同一事件聚类自动去重</p>
          </div>
          <Toggle
            checked={form.realtime_enabled}
            onChange={(checked) => updateForm({ realtime_enabled: checked })}
            label="重点异动实时推送"
          />
        </div>

        <div className="border-t border-gray-100 pt-3 space-y-2.5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-sm text-gray-800">勿扰时段</p>
              <p className="text-xs text-gray-400">勿扰时段内实时异动静默不打扰，自动并入次日盘前晨报</p>
            </div>
            <Toggle
              checked={form.quiet_hours_enabled}
              onChange={(checked) => updateForm({ quiet_hours_enabled: checked })}
              label="开启勿扰时段"
            />
          </div>
          {form.quiet_hours_enabled && (
            <div className="grid grid-cols-2 gap-3 max-w-xs">
              <Field label="开始时间">
                <input
                  type="time"
                  value={form.quiet_start}
                  onChange={(e) => updateForm({ quiet_start: e.target.value })}
                  className={inputClass}
                />
              </Field>
              <Field label="结束时间">
                <input
                  type="time"
                  value={form.quiet_end}
                  onChange={(e) => updateForm({ quiet_end: e.target.value })}
                  className={inputClass}
                />
              </Field>
            </div>
          )}
        </div>

        <div className="border-t border-gray-100 pt-3 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="flex items-center justify-between gap-2 rounded-lg bg-gray-50 px-3 py-2">
              <div className="flex items-center gap-2">
                <Toggle
                  checked={form.morning_digest_enabled}
                  onChange={(checked) => updateForm({ morning_digest_enabled: checked })}
                  label="开启盘前晨报"
                />
                <span className="text-xs font-medium text-gray-800">盘前晨报</span>
              </div>
              <input
                type="time"
                aria-label="盘前晨报时间"
                value={form.morning_digest_time}
                disabled={!form.morning_digest_enabled}
                onChange={(e) => updateForm({ morning_digest_time: e.target.value })}
                className="rounded-md border border-gray-300 bg-white px-2 py-1 text-xs text-gray-800 disabled:bg-gray-100"
              />
            </div>

            <div className="flex items-center justify-between gap-2 rounded-lg bg-gray-50 px-3 py-2">
              <div className="flex items-center gap-2">
                <Toggle
                  checked={form.evening_digest_enabled}
                  onChange={(checked) => updateForm({ evening_digest_enabled: checked })}
                  label="开启盘后复盘"
                />
                <span className="text-xs font-medium text-gray-800">盘后复盘</span>
              </div>
              <input
                type="time"
                aria-label="盘后复盘时间"
                value={form.evening_digest_time}
                disabled={!form.evening_digest_enabled}
                onChange={(e) => updateForm({ evening_digest_time: e.target.value })}
                className="rounded-md border border-gray-300 bg-white px-2 py-1 text-xs text-gray-800 disabled:bg-gray-100"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Toggle
                checked={form.weekend_mute}
                onChange={(checked) => updateForm({ weekend_mute: checked })}
                label="周末静音定时日报"
              />
              <span className="text-xs text-gray-700">周六、周日静音定时日报</span>
            </div>
            <div className="min-w-[200px]">
              <select
                aria-label="时区"
                value={form.timezone}
                onChange={(e) => updateForm({ timezone: e.target.value })}
                className="w-full rounded-lg border border-gray-300 bg-white px-2.5 py-1.5 text-xs text-gray-800"
              >
                {TIMEZONES.map((tz) => (
                  <option key={tz.value} value={tz.value}>{tz.label}</option>
                ))}
              </select>
            </div>
          </div>
          <p className="text-xs text-gray-400">无新增有效情报时自动静默跳过，绝不发送空日报。</p>
        </div>

        <div className="pt-2 border-t border-gray-100 flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs">
            {feedback && (
              <span className={feedback.tone === "green" ? "text-emerald-700" : "text-red-600"}>
                {feedback.text}
              </span>
            )}
          </div>
          <Button variant="primary" loading={saving} onClick={() => void saveForm()}>
            保存设置
          </Button>
        </div>
      </div>

      {/* 3. 最近 10 条投递日志 */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-gray-700">最近 10 条投递日志</h3>
          <Button size="sm" variant="ghost" loading={logsLoading} onClick={() => void loadLogs()}>
            刷新日志
          </Button>
        </div>

        {logs.length === 0 ? (
          <p className="text-xs text-gray-400 py-3 text-center rounded-lg bg-gray-50 border border-gray-100">
            暂无投递记录。配置通道后可点击「发送测试消息」验证连通性。
          </p>
        ) : (
          <div className="divide-y divide-gray-100 border border-gray-200 rounded-xl overflow-hidden">
            {logs.map((item) => {
              const st = statusBadge(item.status);
              return (
                <div key={item.id} className="px-3.5 py-2.5 text-xs space-y-1 bg-white">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone="blue">{channelLabel(item.channel)}</Badge>
                      <Badge tone="gray">{kindLabel(item.kind)}</Badge>
                      <Badge tone={st.tone}>{st.label}</Badge>
                      {item.attempts > 1 && <span className="text-gray-400">第 {item.attempts} 次</span>}
                    </div>
                    <span className="text-gray-400 tabular-nums">{formatDateTime(item.sent_at ?? item.created_at)}</span>
                  </div>
                  <p className="text-gray-800 font-medium break-words">{item.title}</p>
                  {item.last_error && (
                    <p className="text-gray-500 break-all">{item.last_error}</p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
