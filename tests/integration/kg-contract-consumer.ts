import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { IntelligenceSyncClient, SyncClientError } from "../../src/intelligence/kg/sync-client.js";

const [checkoutArg, expectedSha, ...flags] = process.argv.slice(2);
const omitField = flags[0] === "--omit-sync-cursor";
assert.ok(checkoutArg && /^[0-9a-f]{40}$/.test(expectedSha)
  && (flags.length === 0 || (flags.length === 1 && omitField)),
  "usage: npm run test:kg-provider -- <News checkout> <full News SHA> [--omit-sync-cursor]");

const checkout = resolve(checkoutArg);
function git(...args: string[]): string {
  return execFileSync("git", ["-C", checkout, "--no-replace-objects", "--no-lazy-fetch", ...args],
    { encoding: "utf8", timeout: 5_000 }).trim();
}

assert.equal(git("rev-parse", "--show-toplevel"), checkout, "Expected a standalone News checkout root");
assert.equal(git("rev-parse", "HEAD"), expectedSha, "News HEAD differs from the expected commit");
assert.equal(git("status", "--porcelain=v1", "--untracked-files=all"), "", "News checkout must be clean");

const tempRoot = fileURLToPath(new URL("../../node_modules/.cache", import.meta.url));
mkdirSync(tempRoot, { recursive: true });
const fixture = mkdtempSync(join(tempRoot, "news-provider-"));
const providerScript = fileURLToPath(new URL("./kg-contract-provider.py", import.meta.url));
const python = process.env.NEWS_PYTHON ? resolve(process.env.NEWS_PYTHON) : join(checkout, ".venv/bin/python");
const child = spawn(python, ["-I", "-B", providerScript, checkout], {
  cwd: fixture,
  timeout: 30_000,
  env: { PATH: process.env.PATH, TMPDIR: fixture, XDG_CACHE_HOME: fixture },
  stdio: ["pipe", "pipe", "inherit"],
});
const exit = once(child, "close");
const startupError = once(child, "error");
const lines = createInterface({ input: child.stdout });
const replies = lines[Symbol.asyncIterator]();

function assertEventEnvelope(body: Record<string, unknown>) {
  assert.ok(body.entity && typeof body.entity === "object" && "entity_id" in body.entity && body.entity.entity_id === "ent_catl");
  assert.ok(Array.isArray(body.items), "response items must be an array");
  assert.equal(body.count, body.items.length, "response count must match items");
  assert.equal(typeof body.has_more, "boolean", "response has_more must be present");
  assert.ok(typeof body.sync_cursor === "string" && body.sync_cursor, "response sync_cursor must be present");
  assert.ok(body.has_more ? typeof body.next_cursor === "string" && body.next_cursor : body.next_cursor === null,
    "response next_cursor must be present and match has_more");
  for (const item of body.items) {
    assert.ok(typeof item.ku_id === "string" && typeof item.unit_type === "string" && typeof item.ingested_at === "string",
      "response item must carry KU identity, type and ingestion timestamp");
  }
}

let requests = 0;
const fetchFn: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  assert.equal(url.origin, "http://news-provider.test");
  assert.equal(url.pathname, "/api/sync/v1/entities/ent_catl/events");
  assert.equal(url.searchParams.get("limit"), "2");
  assert.equal(init?.method, "GET");
  requests += 1;
  child.stdin.write(JSON.stringify({
    method: init.method, path: url.pathname + url.search,
    headers: Object.fromEntries(new Headers(init.headers)),
  }) + "\n");
  const line = await replies.next();
  assert.ok(!line.done, "News provider exited before returning a response");
  const { status, body } = JSON.parse(line.value);
  if (status === 200) {
    if (omitField && requests === 2) delete body.sync_cursor;
    // 先检查原始响应，避免客户端的默认值掩盖缺字段。
    assertEventEnvelope(body);
  } else {
    assert.equal(status, 400);
    assert.equal(body.code, "INVALID_CURSOR");
    assert.equal(body.retryable, false);
    assert.ok(typeof body.detail === "string" && body.detail.length);
  }
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
};

async function exerciseClient() {
  // 传输断言抛错后客户端可能重试。保留原始断言，避免最终网络错误掩盖原因。
  let transportError: unknown;
  const client = new IntelligenceSyncClient({
    enabled: true,
    baseUrl: "http://news-provider.test/api/sync/v1",
    fetchFn: async (...args) => {
      if (transportError) throw transportError;
      try {
        return await fetchFn(...args);
      } catch (error) {
        transportError = error;
        throw error;
      }
    },
    sleep: async () => {},
  });
  try {
    const first = await client.getEntityEvents("ent_catl", { limit: 2 });
    assert.equal(first.count, 2);
    assert.equal(first.has_more, true);
    assert.ok(first.next_cursor);
    assert.equal(first.sync_cursor, first.next_cursor);
    const second = await client.getEntityEvents("ent_catl", { limit: 2, cursor: first.next_cursor });
    assert.equal(second.count, 1);
    assert.equal(second.has_more, false);
    assert.equal(second.next_cursor, null);
    assert.ok(second.sync_cursor && second.sync_cursor !== first.next_cursor);
    assert.deepEqual([...first.items, ...second.items].map((item) => item.ku_id), ["ku_1", "ku_2", "ku_3"]);

    const caught = await client.getEntityEvents("ent_catl", { limit: 2, cursor: "bad!!!" }).catch((error) => error);
    if (transportError) throw transportError;
    assert.ok(caught instanceof SyncClientError);
    assert.equal(caught.status, 400);
    assert.equal(caught.code, "INVALID_CURSOR");
    assert.equal(caught.retryable, false);
    assert.equal(requests, 3);
  } catch (error) {
    throw transportError ?? error;
  }
}

try {
  // spawn 的 error 事件由 once 转成 rejection。
  await Promise.race([exerciseClient(), startupError]);
  child.stdin.end();
  const [code, signal] = await exit;
  assert.equal(code, 0, `News fixture subprocess failed (${signal ?? code})`);
  console.log(`News ${expectedSha}: pages [ku_1, ku_2] + [ku_3], sync cursor and 400 INVALID_CURSOR verified`);
} finally {
  lines.close();
  child.kill();
  await exit;
  rmSync(fixture, { recursive: true, force: true });
}
