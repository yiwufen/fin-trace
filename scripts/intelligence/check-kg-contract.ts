import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const repository = "yiwufen/news";
const ref = "refs/heads/master";
const paths = {
  kg: "contracts/v1/kg-contract.json",
  openapi: "contracts/v1/sync-openapi.json",
} as const;
const files = ["kg", "openapi"] as const;
const commitPattern = /^[0-9a-f]{40}$/;
const versionPattern = /^\d+\.\d+\.\d+$/;
const maxBytes = 512 * 1024;

const exitCodes = {
  EXACT: 0,
  COMPATIBLE_UNCONSUMED: 0,
  BREAKING: 1,
  REVIEW_REQUIRED: 2,
  INVALID: 3,
  UNAVAILABLE: 4,
} as const;

type Status = keyof typeof exitCodes;
type File = typeof files[number];
type Json = null | boolean | number | string | Json[] | JsonObject;
type JsonObject = { [key: string]: Json };
type Bytes = Record<File, Buffer>;
type Documents = Record<File, JsonObject>;
type Pin = { sha: string } & Record<File, { version: string; sha256: string }>;
type ReadSource = (sha: string, file: File) => Promise<Buffer>;
type Difference = { path: string; before: Json | undefined; after: Json | undefined };
type Change = { file: File; path: string; kind: string; status: "BREAKING" | "REVIEW_REQUIRED" | "COMPATIBLE_UNCONSUMED" };

class CheckError extends Error {
  readonly status: "INVALID" | "UNAVAILABLE";

  constructor(status: "INVALID" | "UNAVAILABLE", message: string) {
    super(message);
    this.status = status;
  }
}

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function property(value: JsonObject, key: string): Json | undefined {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

function parse(bytes: Buffer, label: string): JsonObject {
  let text: string;
  let value: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    value = JSON.parse(text);
  } catch {
    throw new CheckError("INVALID", `${label}: expected a UTF-8 JSON object`);
  }
  if (!object(value)) throw new CheckError("INVALID", `${label}: expected a UTF-8 JSON object`);
  rejectDuplicateKeys(text, label);
  return value;
}

// JSON.parse 已验证语法。这里只识别容器与字符串，补查对象内解码后的键。
function rejectDuplicateKeys(text: string, label: string) {
  const containers: (Set<string> | null)[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const token = text[index];
    if (token === "{") containers.push(new Set());
    if (token === "[") containers.push(null);
    if (token === "}" || token === "]") containers.pop();
    if (token !== '"') continue;

    const start = index;
    index += 1;
    while (text[index] !== '"') {
      index += text[index] === "\\" ? 2 : 1;
    }
    let next = index + 1;
    while (" \t\r\n".includes(text[next])) next += 1;
    if (text[next] !== ":") continue;

    const keys = containers.at(-1)!;
    const key: string = JSON.parse(text.slice(start, index + 1));
    if (keys.has(key)) {
      throw new CheckError("INVALID", `${label}: duplicate JSON key ${JSON.stringify(key)} at offset ${start}`);
    }
    keys.add(key);
  }
}

function version(value: JsonObject, file: File): string {
  const result = file === "kg" ? value.schema_version : object(value.info) && value.info.version;
  if (typeof result === "string" && versionPattern.test(result)
    && (file === "kg" || (typeof value.openapi === "string" && object(value.paths)))) return result;
  throw new CheckError("INVALID", `${paths[file]}: missing or invalid version/document structure`);
}

function validPin(pin: unknown): pin is Pin {
  if (!object(pin) || typeof pin.sha !== "string" || !commitPattern.test(pin.sha)) return false;
  return files.every((file) => {
    const entry = pin[file];
    return object(entry) && typeof entry.version === "string" && versionPattern.test(entry.version)
      && typeof entry.sha256 === "string" && /^[0-9a-f]{64}$/.test(entry.sha256);
  });
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export function validateLock(bytes: Buffer, mirror: Buffer) {
  const source = parse(bytes, "source lock");
  const { consumer, reviewed } = source;
  const extension = object(reviewed) ? reviewed.extension : undefined;
  if (source.repository !== repository || source.ref !== ref || !object(source.paths)
    || source.paths.kg !== paths.kg || source.paths.openapi !== paths.openapi
    || !validPin(consumer) || !validPin(reviewed) || !object(extension)
    || consumer.kg.version !== "1.3.0" || reviewed.kg.version !== "1.4.0"
    || extension.from !== consumer.kg.version || extension.to !== reviewed.kg.version
    || extension.pointer !== "/marketdata" || typeof extension.description !== "string"
    || !extension.description.trim()) {
    throw new CheckError("INVALID", "source lock: invalid repository, paths, pins or reviewed extension");
  }
  verifyDigest(mirror, consumer.kg.sha256, "FinTrace mirror");
  const baseline = parse(mirror, "FinTrace mirror");
  if (version(baseline, "kg") !== consumer.kg.version || Object.hasOwn(baseline, "marketdata")) {
    throw new CheckError("INVALID", "FinTrace mirror: expected the v1.3.0 consumption boundary");
  }
  return { consumer, reviewed };
}

function verifyDigest(bytes: Buffer, expected: string, label: string) {
  const actual = sha256(bytes);
  if (actual !== expected) {
    throw new CheckError("INVALID", `${label}: SHA256 ${actual}, expected ${expected}`);
  }
}

function valueType(value: Json | undefined): string {
  if (value === undefined) return "missing";
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

export function diff(before: Json | undefined, after: Json | undefined, path = ""): Difference[] {
  if (before === after) return [];
  if (object(before) && object(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    return keys.flatMap((key) => diff(property(before, key), property(after, key),
      `${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`));
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    return Array.from({ length: Math.max(before.length, after.length) }, (_, index) =>
      diff(before[index], after[index], `${path}/${index}`)).flat();
  }
  return [{ path, before, after }];
}

// 仅已知限值采用方向判断。新增字段、默认值变化与放宽进入评审。
const kgMin = new Set(["/limits/hops_min", "/limits/top_k_min",
  ...["events", "relations", "entity_search", "feedback"].map((name) => `/sync_api/limits/${name}_limit_min`)]);
const kgMax = new Set([
  ...["hops_max", "top_k_max", "query_max_length", "quotes_max_symbols", "history_max_limit"].map((name) => `/limits/${name}`),
  ...["events_limit_max", "feed_max_entity_ids", "relations_limit_max", "entity_search_limit_max",
    "entity_search_offset_max", "entity_search_query_max_len", "feedback_limit_max", "feedback_offset_max",
    "feedback_comment_max_len", "feedback_context_max_bytes", "feedback_external_id_max_len"]
    .map((name) => `/sync_api/limits/${name}`),
]);

function hasRemovedMember(before: Json | undefined, after: Json | undefined): boolean {
  return Array.isArray(before) && Array.isArray(after) && before.some((item) => !after.includes(item));
}

function kgBreaking(change: Difference, baseline: JsonObject, candidate: JsonObject): boolean {
  const { path, before, after } = change;
  if (path === "/schema_version" || path.startsWith("/marketdata")) return false;
  if (path.startsWith("/sync_api/cursor_sort_order/")) return true;
  if (before === undefined) return false;
  if (valueType(before) !== valueType(after)) return true;
  if (path.startsWith("/sync_api/endpoints/") || path === "/sync_api/base_path"
    || path === "/sync_api/cursor_format"
    || path.startsWith("/error_payload/")) return true;
  if (typeof before === "number" && typeof after === "number") {
    return (kgMin.has(path) && after > before) || (kgMax.has(path) && after < before);
  }
  return removedEnumMember(path, baseline, candidate);
}

function removedEnumMember(path: string, baseline: JsonObject, candidate: JsonObject) {
  const segments = path.split("/").slice(1, -1).map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
  const parent = (doc: JsonObject) => segments.reduce<Json | undefined>((value, segment) => {
    if (object(value)) return property(value, segment);
    return Array.isArray(value) ? value[Number(segment)] : undefined;
  }, doc);
  return hasRemovedMember(parent(baseline), parent(candidate));
}

function openApiBreaking({ path, before, after }: Difference, baseline: JsonObject, candidate: JsonObject): boolean {
  if (path === "/openapi" || path.startsWith("/info/")) return false;
  if (before !== undefined && after !== undefined && valueType(before) !== valueType(after)) return true;
  if (/^\/paths\/[^/]+(?:\/(get|put|post|delete|options|head|patch|trace))?$/.test(path)) return after === undefined;
  if (/\/(?:properties|responses)\/[^/]+$/.test(path) && after === undefined) return true;
  if (before !== undefined && /\/(?:type|\$ref)$/.test(path)) return true;
  if (before === false && after === true
    && /^(?:\/paths\/[^/]+(?:\/(?:get|put|post|delete|options|head|patch|trace))?\/parameters\/\d+|\/components\/parameters\/[^/]+)\/required$/.test(path)) return true;
  if (/\/enum\/\d+$/.test(path) && removedEnumMember(path, baseline, candidate)) return true;
  if (typeof before === "number" && typeof after === "number") {
    if (/\/(?:maximum|maxLength|maxItems|maxProperties)$/.test(path)) return after < before;
    if (/\/(?:minimum|minLength|minItems|minProperties)$/.test(path)) return after > before;
  }
  return false;
}

export function classify(baseline: Documents, candidate: Documents, reviewedMarketdata: JsonObject) {
  const kgChanges = diff(baseline.kg, candidate.kg);
  const extensionChanges = diff(reviewedMarketdata, candidate.kg.marketdata, "/marketdata");
  const knownExtension = baseline.kg.schema_version === "1.3.0" && candidate.kg.schema_version === "1.4.0"
    && !Object.hasOwn(baseline.kg, "marketdata") && extensionChanges.length === 0;
  const changes: Change[] = kgChanges.flatMap((change): Change[] => {
    if (change.path === "/marketdata" && extensionChanges.length && object(candidate.kg.marketdata)) {
      return extensionChanges.map((item) => ({
        file: "kg", path: item.path, kind: describe(item), status: "REVIEW_REQUIRED",
      }));
    }
    const approved = knownExtension && ["/schema_version", "/marketdata"].includes(change.path);
    return [{
      file: "kg", path: change.path, kind: describe(change),
      status: approved ? "COMPATIBLE_UNCONSUMED"
        : kgBreaking(change, baseline.kg, candidate.kg) ? "BREAKING" : "REVIEW_REQUIRED",
    }];
  });
  for (const change of diff(baseline.openapi, candidate.openapi)) {
    changes.push({
      file: "openapi", path: change.path, kind: describe(change),
      status: openApiBreaking(change, baseline.openapi, candidate.openapi) ? "BREAKING" : "REVIEW_REQUIRED",
    });
  }
  const status: Status = (["BREAKING", "REVIEW_REQUIRED", "COMPATIBLE_UNCONSUMED"] as const)
    .find((severity) => changes.some((change) => change.status === severity)) ?? "EXACT";
  return { status, changes };
}

function describe({ before, after }: Difference) {
  if (before === undefined) return `added (${valueType(after)})`;
  if (after === undefined) return `removed (${valueType(before)})`;
  if (valueType(before) !== valueType(after)) return `${valueType(before)} -> ${valueType(after)}`;
  if (typeof before === "number" && typeof after === "number") return `${before} -> ${after}`;
  return "changed";
}

async function readPair(read: ReadSource, sha: string): Promise<Bytes> {
  const [kg, openapi] = await Promise.all(files.map((file) => read(sha, file)));
  return { kg, openapi };
}

function inspect(bytes: Bytes, sha: string, pin?: Pin) {
  const kg = parse(bytes.kg, `${sha}:${paths.kg}`);
  const openapi = parse(bytes.openapi, `${sha}:${paths.openapi}`);
  const docs = { kg, openapi };
  const metadata = files.map((file) => ({
    path: paths[file], version: version(docs[file], file), sha256: sha256(bytes[file]),
  }));
  if (pin) {
    for (const [index, file] of files.entries()) {
      verifyDigest(bytes[file], pin[file].sha256, `${sha}:${paths[file]}`);
      if (metadata[index].version !== pin[file].version) {
        throw new CheckError("INVALID", `${sha}:${paths[file]}: version does not match pin`);
      }
    }
  }
  return { docs, source: { sha, files: metadata } };
}

export async function check(lock: ReturnType<typeof validateLock>, reviewedMarketdata: JsonObject,
  read: ReadSource, resolveCandidate: () => Promise<string>) {
  const candidateSha = await resolveCandidate();
  if (!commitPattern.test(candidateSha)) throw new CheckError("INVALID", "expected a full News commit SHA");

  const consumer = inspect(await readPair(read, lock.consumer.sha), lock.consumer.sha, lock.consumer);
  const reviewed = inspect(await readPair(read, lock.reviewed.sha), lock.reviewed.sha, lock.reviewed);
  const expected = { ...consumer.docs.kg, schema_version: lock.reviewed.kg.version, marketdata: reviewedMarketdata };
  if (diff(expected, reviewed.docs.kg).length || diff(consumer.docs.openapi, reviewed.docs.openapi).length) {
    throw new CheckError("INVALID", `${lock.reviewed.sha}: reviewed snapshots do not match the approved KG delta and Sync OpenAPI`);
  }
  const candidate = candidateSha === lock.consumer.sha ? consumer : candidateSha === lock.reviewed.sha ? reviewed
    : inspect(await readPair(read, candidateSha), candidateSha);
  return {
    ...classify(consumer.docs, candidate.docs, reviewedMarketdata),
    consumer: consumer.source, reviewed: reviewed.source, candidate: candidate.source,
  };
}

export async function getBytes(url: string, request = fetch, timeoutMs = 8_000): Promise<Buffer> {
  for (let attempt = 0; ; attempt += 1) {
    let retryable = true;
    try {
      const response = await request(url, {
        redirect: "error", signal: AbortSignal.timeout(timeoutMs),
        headers: { "user-agent": "FinTrace-contract-drift" },
      });
      if (!response.ok) {
        retryable = response.status >= 500;
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status}`);
      }
      if (!response.body) throw new Error("missing response body");
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > maxBytes) {
            retryable = false;
            await reader.cancel();
            throw new Error(`response exceeds ${maxBytes} bytes`);
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      return Buffer.concat(chunks, size);
    } catch (error) {
      if (!retryable || attempt === 1) {
        const message = error instanceof Error ? error.message : String(error);
        throw new CheckError("UNAVAILABLE", `${url}: ${message}`);
      }
    }
  }
}

function githubRead(sha: string, file: File) {
  return getBytes(`https://raw.githubusercontent.com/${repository}/${sha}/${paths[file]}`);
}

async function githubHead() {
  const result = parse(await getBytes(`https://api.github.com/repos/${repository}/git/ref/heads/master`), "News master ref");
  if (result.ref === ref && object(result.object) && result.object.type === "commit" && typeof result.object.sha === "string") {
    return result.object.sha;
  }
  throw new CheckError("INVALID", "News master ref: expected a commit");
}

function localGitRead(checkout: string): ReadSource {
  return async (sha, file) => {
    try {
      return execFileSync("git", ["-C", checkout, "--no-replace-objects", "--no-lazy-fetch", "show", `${sha}^{commit}:${paths[file]}`],
        { timeout: 5_000, maxBuffer: maxBytes, stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      throw new CheckError("UNAVAILABLE", `${sha}:${paths[file]}: Git object unavailable in ${checkout}`);
    }
  };
}

function readLocal(path: string): Buffer {
  try {
    return readFileSync(new URL(path, import.meta.url));
  } catch {
    throw new CheckError("UNAVAILABLE", `${path}: local file unavailable`);
  }
}

export function formatReport(result: object): string {
  // 保留 JSON 的解码结果，并避免日志触发 GitHub Actions 工作流命令。
  return JSON.stringify(result, null, 2)
    .replaceAll("##[", "\\u0023#[")
    .replaceAll("::", "\\u003a\\u003a");
}

async function main() {
  const args = process.argv.slice(2);
  let result: Awaited<ReturnType<typeof check>> | { status: Status; error: string };
  try {
    if (args.length !== 0 && !(args.length === 3 && args[0] === "--news-checkout" && commitPattern.test(args[2]))) {
      throw new CheckError("INVALID", "usage: npm run check:kg-contract [-- --news-checkout <path> <full-sha>]");
    }
    const lock = validateLock(readLocal("../../contracts/kg-contract.source.json"), readLocal("../../contracts/kg-contract.json"));
    const fixture = parse(readLocal("../../tests/fixtures/kg-contract/marketdata-1.4.0.json"), "reviewed marketdata");
    result = await check(lock, fixture, args.length ? localGitRead(args[1]) : githubRead,
      args.length ? async () => args[2] : githubHead);
  } catch (error) {
    const status = error instanceof CheckError ? error.status : "INVALID";
    result = { status, error: error instanceof Error ? error.message : String(error) };
  }
  console.log(formatReport(result));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const summary = "candidate" in result
      ? `${result.status} · News \`${result.candidate.sha}\` · ${result.changes.length} differences. See the step log for versions, digests and JSON Pointers.`
      : `${result.status} · See the step log for the source error.`;
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### News contract drift\n\n${summary}\n`);
  }
  process.exitCode = exitCodes[result.status];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
