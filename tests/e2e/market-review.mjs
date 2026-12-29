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
    let marketStatus = "bound";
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
      const hk = { name: "同名公司", symbol: "00700", secid: "116.00700" };
      if (path === "market" && route.request().method() === "PUT") {
        assert.equal(route.request().postDataJSON().secid, hk.secid);
        marketStatus = "bound";
      }
      const data = {
        sessions: { id: "abc", title: "测试", created_at: new Date().toISOString() },
        messages: { messages: [], processing: false },
        me: { user: { id: "a", username: "测试", remaining: 10 }, sessions: [], intelligence_enabled: true },
        test: { entity: company, watching, aliases: [], sync_status: status, event_count: count },
        status: { status: { ...status, syncing: false } },
        events: { items: [event(0)] },
        relations: { items: [] },
        market: {
          status: marketStatus,
          candidates: [{ ...stock, name: hk.name }, hk],
          stock: company.canonical_name === "同名公司" ? hk : stock,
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
    // 直接从锚点发起草稿，检查最终输入框，不只验证格式化函数。
    watching = true;
    await page.reload();
    if (width === 390) await marker.tap();
    else await marker.click();
    await page.getByRole("button", { name: "就此事件生成调查草稿" }).click();
    const input = page.locator("textarea").first();
    await input.waitFor();
    const draft = await input.inputValue();
    assert(draft.includes("交易日：2026-12-29；事件时间：2026-12-29 00:10 北京时间"));
    assert(draft.includes("KU：test-0"));
    console.log(
      width,
      draft.split("\n").find((line) => line.includes("交易日：")),
    );
    await input.press("Control+Home");
    for (let i = 0; i < (width === 390 ? 7 : 3); i++) await input.press("ArrowDown");
    await shot("draft");

    const open = async (state, name) => {
      company.canonical_name = name;
      marketStatus = state;
      await page.goto(server.resolvedUrls.local[0] + "app/company/test");
    };
    await open("unmatched", "贵州茅台酒股份有限公司");
    await page.getByText(/未精确匹配/).waitFor();
    assert((await detail.innerText()).includes("2026-12-29 00:10 北京时间"));
    await shot("unmatched");
    await open("ambiguous", "同名公司");
    await page.getByText(/有多个同名证券/).waitFor();
    await page.getByRole("button", { name: "校准代码" }).click();
    await page.getByPlaceholder("A 股或港股代码、简称").fill("同名公司");
    await page.getByRole("button", { name: "搜索", exact: true }).click();
    const option = page.getByRole("button", { name: /绑定 .*116\.00700/ });
    await option.waitFor();
    await shot("ambiguous");
    await option.click();
    await page.getByText(/116\.00700 · 港元/).waitFor();
    await shot("calibrated");
    for (const [name, shotName] of [["腾讯控股有限公司", "emptyHK"], ["华新未上市股份有限公司", "emptyPrivate"]]) {
      await open("no_results", name);
      await page.getByText(/未查到证券，可用代码或简称校准/).waitFor();
      await page.getByText(/美股和未上市企业暂未覆盖行情/).waitFor();
      assert.equal(await marker.count(), 0);
      await shot(shotName);
      await page.getByRole("button", { name: "校准代码" }).click();
      await page.getByPlaceholder("A 股或港股代码、简称").waitFor();
    }
    await open("unsupported", "英伟达");
    await page.getByText("暂未覆盖该市场行情，事件情报持续追踪").waitFor();
    assert.equal(await marker.count(), 0);
    await shot("unsupported");
    await page.close();
  }
} finally {
  await browser.close();
  await server.close();
}
