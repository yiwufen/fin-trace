import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { check, classify, diff, formatReport, getBytes, validateLock } from "../../scripts/intelligence/check-kg-contract.js";

const read = (path: string) => readFileSync(new URL(path, import.meta.url));
const lockBytes = read("../../contracts/kg-contract.source.json");
const mirror = read("../../contracts/kg-contract.json");
const lock = validateLock(lockBytes, mirror);
const kg = JSON.parse(mirror.toString());
const marketdata = JSON.parse(read("../fixtures/kg-contract/marketdata-1.4.0.json").toString());
const openapi = {
  openapi: "3.1.0",
  info: { version: "1.3.0" },
  paths: {
    "/entity/events": { get: {
      parameters: [{ name: "limit", in: "query", required: false, schema: { type: "integer" } }],
      responses: { "200": {} },
    } },
  },
};
const baseline = { kg, openapi };
// 保持 News #38 的原始键顺序和换行，锁定离线最小样本与真实 canonical JSON 的关系。
const { sync_api, ...beforeSync } = kg;
const reviewedKg = { ...beforeSync, schema_version: "1.4.0", marketdata, sync_api };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n");

test("raw KG locks bind the mirror and the actual News #38 delta", () => {
  assert.equal(createHash("sha256").update(encode(reviewedKg)).digest("hex"), lock.reviewed.kg.sha256);
  assert.equal(classify(baseline, { kg: reviewedKg, openapi }, marketdata).status, "COMPATIBLE_UNCONSUMED");
  assert.throws(() => validateLock(lockBytes, Buffer.concat([mirror, Buffer.from(" ")])), /FinTrace mirror: SHA256/);
  assert.throws(() => validateLock(Buffer.from("{}"), mirror), /invalid repository/);
  assert.throws(() => validateLock(Buffer.from("{"), mirror), /UTF-8 JSON object/);
});

test("diff ignores object order but preserves arrays, types, null and missing keys", () => {
  assert.deepEqual(diff({ b: 1, a: 2 }, { a: 2, b: 1 }), []);
  assert.deepEqual(diff({ "a/b~c": [null, 2], toString: null }, { "a/b~c": [2, null] }), [
    { path: "/a~1b~0c/0", before: null, after: 2 },
    { path: "/a~1b~0c/1", before: 2, after: null },
    { path: "/toString", before: null, after: undefined },
  ]);
  assert.equal(classify(baseline, { kg: JSON.parse(JSON.stringify(kg)), openapi }, marketdata).status, "EXACT");
});

const scenarios: {
  name: string;
  mutate: (candidate: { kg: typeof kg; openapi: typeof openapi }) => void;
  status: string;
  path: string;
}[] = [
  { name: "unknown field", mutate: (c) => { c.kg.extra = true; }, status: "REVIEW_REQUIRED", path: "/extra" },
  { name: "unknown KG release", mutate: (c) => { c.kg.schema_version = "1.4.1"; }, status: "REVIEW_REQUIRED", path: "/schema_version" },
  { name: "reviewed subtree edit", mutate: (c) => { (c.kg.marketdata as typeof marketdata).us_units.price = "EUR"; },
    status: "REVIEW_REQUIRED", path: "/marketdata/us_units/price" },
  { name: "closed enum addition", mutate: (c) => { c.kg.entity_roles.push("observer"); },
    status: "REVIEW_REQUIRED", path: "/entity_roles/7" },
  { name: "actor removal", mutate: (c) => { c.kg.entity_roles.shift(); }, status: "BREAKING", path: "/entity_roles/0" },
  { name: "enum replacement", mutate: (c) => { c.kg.entity_roles[0] = "observer"; },
    status: "BREAKING", path: "/entity_roles/0" },
  { name: "consumed field deletion", mutate: (c) => { delete c.kg.sync_api.cursor_format; },
    status: "BREAKING", path: "/sync_api/cursor_format" },
  { name: "tightened maximum", mutate: (c) => { c.kg.sync_api.limits.events_limit_max = 199; },
    status: "BREAKING", path: "/sync_api/limits/events_limit_max" },
  { name: "unknown limit", mutate: (c) => { c.kg.sync_api.limits.events_size_max = 10; },
    status: "REVIEW_REQUIRED", path: "/sync_api/limits/events_size_max" },
  { name: "changed endpoint method", mutate: (c) => { c.kg.sync_api.endpoints.entity_events = "POST /api/sync/v1/entities/{entity_id}/events"; },
    status: "BREAKING", path: "/sync_api/endpoints/entity_events" },
  { name: "reverse cursor order", mutate: (c) => { c.kg.sync_api.cursor_sort_order.reverse(); },
    status: "BREAKING", path: "/sync_api/cursor_sort_order/0" },
  { name: "changed error payload", mutate: (c) => { c.kg.error_payload.field = "message"; },
    status: "BREAKING", path: "/error_payload/field" },
  { name: "type change", mutate: (c) => { c.kg.sync_api.limits.events_limit_max = null; },
    status: "BREAKING", path: "/sync_api/limits/events_limit_max" },
];
for (const scenario of scenarios) {
  test(`known extension alongside ${scenario.name}`, () => {
    const candidate = structuredClone({ kg: reviewedKg, openapi });
    scenario.mutate(candidate);
    const result = classify(baseline, candidate, marketdata);
    assert.equal(result.status, scenario.status);
    assert.ok(result.changes.some((change) => change.path === scenario.path && change.status === scenario.status));
  });
}

test("Sync OpenAPI alone can require review or break consumers", () => {
  const changed = structuredClone(baseline);
  changed.openapi.info.version = "1.3.1";
  assert.deepEqual(classify(baseline, changed, marketdata), {
    status: "REVIEW_REQUIRED",
    changes: [{ file: "openapi", path: "/info/version", kind: "changed", status: "REVIEW_REQUIRED" }],
  });
  assert.equal(classify(baseline, { kg: reviewedKg, openapi: changed.openapi }, marketdata).status, "REVIEW_REQUIRED");
  Reflect.deleteProperty(changed.openapi.paths["/entity/events"], "get");
  assert.equal(classify(baseline, changed, marketdata).status, "BREAKING");
});

test("requiring an existing optional Sync query parameter breaks consumers", () => {
  const changed = structuredClone(openapi);
  changed.paths["/entity/events"].get.parameters[0].required = true;
  const result = classify(baseline, { kg: reviewedKg, openapi: changed }, marketdata);
  assert.equal(result.status, "BREAKING");
  assert.ok(result.changes.some((change) => change.status === "BREAKING"
    && change.path === "/paths/~1entity~1events/get/parameters/0/required"));
});

test("JSON log escapes workflow command prefixes without changing the decoded report", () => {
  const key = "##[group]example::warning::\ntext";
  const report = classify(baseline, { kg: { ...kg, [key]: true }, openapi }, marketdata);
  const formatted = formatReport(report);
  assert.equal(formatted.includes("##["), false);
  assert.equal(formatted.includes("::"), false);
  assert.ok(JSON.stringify(JSON.parse(formatted)) === JSON.stringify(report));
  assert.ok(report.changes[0].path === `/${key}`);
});

test("independent immutable reads verify both pins and both files", async () => {
  const testLock = structuredClone(lock);
  const openapiBytes = encode(openapi);
  const digest = createHash("sha256").update(openapiBytes).digest("hex");
  testLock.consumer.openapi.sha256 = digest;
  testLock.reviewed.openapi.sha256 = digest;
  const requests: string[] = [];
  const source: Parameters<typeof check>[2] = async (sha, file) => {
    requests.push(`${sha}:${file}`);
    if (file === "openapi") return openapiBytes;
    return sha === lock.consumer.sha ? mirror : encode(reviewedKg);
  };
  const report = await check(testLock, marketdata, source, async () => lock.reviewed.sha);
  assert.equal(report.status, "COMPATIBLE_UNCONSUMED");
  assert.deepEqual(requests, [`${lock.consumer.sha}:kg`, `${lock.consumer.sha}:openapi`,
    `${lock.reviewed.sha}:kg`, `${lock.reviewed.sha}:openapi`]);

  const unrelated = "a".repeat(40);
  const reformatted = await check(testLock, marketdata,
    (sha, file) => sha === unrelated
      ? Promise.resolve(Buffer.from(JSON.stringify(Object.fromEntries(Object.entries(baseline[file]).reverse()))))
      : source(sha, file),
    async () => unrelated);
  assert.equal(reformatted.status, "EXACT");
  assert.notEqual(reformatted.candidate.files[0].sha256, report.consumer.files[0].sha256);

  await assert.rejects(check(testLock, marketdata, async (sha, file) => {
    const content = await source(sha, file);
    return file === "openapi" && sha === lock.consumer.sha ? Buffer.concat([content, Buffer.from(" ")]) : content;
  }, async () => lock.reviewed.sha), { status: "INVALID", message: /sync-openapi.json: SHA256/ });

  await assert.rejects(check(testLock, marketdata, (sha, file) => sha === unrelated
    ? Promise.resolve(Buffer.from("invalid JSON")) : source(sha, file), async () => unrelated), { status: "INVALID" });

  const readCandidate = (candidateKg: Buffer, candidateOpenApi: Buffer) => check(testLock, marketdata,
    (sha, file) => sha === unrelated ? Promise.resolve(file === "kg" ? candidateKg : candidateOpenApi) : source(sha, file),
    async () => unrelated);
  const duplicateLimits = Buffer.from(encode(reviewedKg).toString().replace('"events_limit_max": 200',
    '"events_limit_max": 1, "events_limit_max": 200'));
  await assert.rejects(readCandidate(duplicateLimits, openapiBytes),
    { status: "INVALID", message: /duplicate JSON key "events_limit_max"/ });
  const duplicatePaths = Buffer.from(openapiBytes.toString().replace('"paths": {', '"paths": {}, "paths": {'));
  await assert.rejects(readCandidate(encode(reviewedKg), duplicatePaths),
    { status: "INVALID", message: /duplicate JSON key "paths"/ });
  const duplicateParameterMember = Buffer.from(openapiBytes.toString().replace('"required": false',
    '"re\\u0071uired": true, "required": false'));
  await assert.rejects(readCandidate(encode(reviewedKg), duplicateParameterMember),
    { status: "INVALID", message: /duplicate JSON key "required"/ });
  const withEscapedString = encode({ ...reviewedKg, extra: [{ key: '\"required\":false' }, { key: "backslash \\" }] });
  assert.equal((await readCandidate(withEscapedString, openapiBytes)).status, "REVIEW_REQUIRED");

  const changedLock = structuredClone(testLock);
  const changedMirror = Buffer.concat([mirror, Buffer.from(" ")]);
  changedLock.consumer.kg.sha256 = createHash("sha256").update(changedMirror).digest("hex");
  validateLock(encode({ ...JSON.parse(lockBytes.toString()), ...changedLock }), changedMirror);
  await assert.rejects(check(changedLock, marketdata, source, async () => lock.reviewed.sha),
    { status: "INVALID", message: /kg-contract.json: SHA256/ });
});

test("404 fails immediately and timeouts retry once before failing closed", async () => {
  let calls = 0;
  await assert.rejects(getBytes("https://example.invalid/contract", async () => {
    calls += 1;
    return new Response(null, { status: 404 });
  }), { status: "UNAVAILABLE", message: /HTTP 404/ });
  assert.equal(calls, 1);

  calls = 0;
  await assert.rejects(getBytes("https://example.invalid/contract", async (_url, options) => {
    calls += 1;
    const signal = options?.signal;
    assert.ok(signal);
    return new Promise((_resolve, reject) => {
      const keepAlive = setTimeout(() => reject(new Error("abort signal did not fire")), 1000);
      signal.addEventListener("abort", () => {
        clearTimeout(keepAlive);
        reject(signal.reason);
      }, { once: true });
    });
  }, 5), { status: "UNAVAILABLE", message: /timeout/i });
  assert.equal(calls, 2);
});
