// 在本地安装 playwright-core 并设置 NODE_PATH，使用 Edge 验证模拟接口的并发与交易日展示。
// 从仓库根目录运行 node tests/e2e/market-review.mjs，截图输出至 data/market-review。
import { createRequire } from "node:module";
import { createServer } from "vite";
import assert from "node:assert/strict";
const { chromium } = createRequire(import.meta.url)("playwright-core");
const server = await createServer({ root: "web", server: { host: "127.0.0.1", port: 0 } });
await server.listen();
const browser = await chromium.launch({ channel: "msedge" });
try {
  for (const width of [390, 1280]) {
    const page = await browser.newPage({
      viewport: { width, height: width === 390 ? 844 : 960 },
      hasTouch: width === 390,
      timezoneId: "America/Los_Angeles",
    });
    page.setDefaultTimeout(6000);
    page.on("dialog", (dialog) => dialog.accept());
    // 仅接管同步轮询时钟，控制同步完成与用户操作的先后。
    await page.addInitScript(() => {
      const original = window.setInterval;
      window.setInterval = (fn, ms, ...args) => {
        if (ms === 5000) {
          window.poll = fn;
          return -1;
        }
        return original(fn, ms, ...args);
      };
    });
    let watching = true,
      version = 1,
      count = 1,
      slow = false,
      release,
      requests = 0;
    const date = "2026-12-29",
      company = {
        id: "test",
        canonical_name: "贵州茅台",
        entity_type: "Company",
        resolution_status: "verified",
      };
    const stock = { secid: "1.600519", symbol: "600519", name: "贵州茅台" };
    const bar = { date, open: 1400, close: 1440, low: 1390, high: 1450 };
    const status = {
      status: "ok",
      syncing: true,
      coverage_from: "2026-12-01",
      coverage_to: date,
      limits: [],
    };
    const event = (i) => ({
      ku_id: "test-" + i,
      event_time: "2026-12-28T16:10:00Z",
      event_type: i ? "dividend" : "risk_warning",
      summary: i ? "分红公告" : "风险提示",
      evidence_texts: ["证据版本 " + version],
      participants: [],
    });
    await page.route("**/api/**", async (route) => {
      const path = new URL(route.request().url()).pathname.split("/").pop();
      if (route.request().method() === "DELETE") watching = false;
      const data = {
        sessions: { id: "abc", title: "测试", created_at: new Date().toISOString() },
        messages: { messages: [], processing: false },
        me: { user: { id: "a", username: "测试" }, sessions: [], intelligence_enabled: true },
        test: { entity: company, watching, aliases: [], sync_status: status, event_count: count },
        status: { status: { ...status, syncing: false } },
        events: { items: [event(0)] },
        relations: { items: [] },
        market: {
          status: "bound",
          stock,
          quote: null,
          bars: [bar],
          anchors: Array.from({ length: count }, (_, i) => ({ date, risk: !i, event: event(i) })),
        },
      }[path] ?? { count: 0 };
      if (path === "market") requests++;
      if (path === "test" && slow) {
        slow = false;
        await new Promise((ok) => (release = ok));
      }
      await route.fulfill({ json: data }).catch(() => {});
    });
    const shot = async (name) => {
      await page.waitForTimeout(150);
      await page.screenshot({ path: "data/market-review/" + name + width + ".png" });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    };
    const poll = async () => {
      await page.evaluate(() => window.poll());
      await page.waitForTimeout(450);
    };
    await page.goto(server.resolvedUrls.local[0] + "app/company/test");
    const marker = page.locator('button[aria-label*="条事件"]');
    await marker.click();
    const detail = page.locator("#company-events");
    const initial = await detail.innerText();
    version = 2;
    await poll();
    const same = await detail.innerText();
    version = 3;
    count = 2;
    await poll();
    const added = await detail.innerText();
    await detail.scrollIntoViewIfNeeded();
    await shot("selection");
    await marker.hover();
    await shot("mixed");
    assert((await page.getByText(/仅标注已缓存/).innerText()).includes("2026-12-01"));
    assert(await page.getByText(/风险 · 风险提示.*常规 · 分红公告/).count());
    slow = true;
    await poll();
    assert(release);
    await page.getByRole("button", { name: "取消关注", exact: true }).click();
    await page.getByText("关注此公司", { exact: true }).waitFor();
    release();
    await page.waitForTimeout(350);
    const visible = await page.getByText("校准代码", { exact: true }).count();
    console.log({ width, initial, same, added, visible, requests });
    assert(initial.includes("2026-12-29 00:10 北京时间"));
    assert(same.includes("证据版本 2"));
    assert(
      added.includes("证据版本 3") &&
        added.includes("分红公告") &&
        added.includes("常规") &&
        added.includes("风险"),
    );
    assert.equal(visible, 0);
    await page.close();
  }
} finally {
  await browser.close();
  await server.close();
}
