// 发布脚本与工作流集成测试。
// 运行：npx tsx tests/deploy-script.test.ts
// 使用临时 Git 仓库与假 docker/curl，不访问 GHCR，也不操作真实容器。

import { strict as assert } from "node:assert";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.cwd();
const REPO = "ghcr.io/yiwufen/fin-trace";
const D2 = `sha256:${"2".repeat(64)}`;
const D3 = `sha256:${"3".repeat(64)}`;
const failures: string[] = [];
let passed = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.stack : String(err)}`);
  }
}

function bashPath(path: string): string {
  if (process.platform !== "win32") return path;
  return path.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_all, drive: string) => `/${drive.toLowerCase()}`);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

interface Scenario {
  tag?: string;
  digest?: string;
  rollback?: boolean;
  verified?: boolean;
  hold?: boolean;
  recover?: boolean;
  empty?: boolean;
  initialEnv?: string;
  name: string;
}

function runDeploy(scenario: Scenario) {
  const dir = mkdtempSync(join(tmpdir(), "fin-trace-deploy-test-"));
  const bin = join(dir, "mock-bin");
  const state = join(dir, "mock-state");
  mkdirSync(bin);
  mkdirSync(state);
  for (const name of ["docker", "curl", "sleep"]) {
    const target = join(bin, name);
    copyFileSync(join(ROOT, "tests", "fixtures", "deploy-mocks", name), target);
    chmodSync(target, 0o755);
  }

  try {
    mkdirSync(join(dir, "data"));
    writeFileSync(join(dir, "config.json"), "{}\n");
    writeFileSync(join(dir, ".gitignore"), ".env\n.deploy/\nconfig.json\ndata/\n");
    writeFileSync(
      join(dir, "docker-compose.yml"),
      `services:\n  fin-trace:\n    image: ${REPO}:\${IMAGE_TAG:-latest}\n`,
    );
    git(dir, "init", "--initial-branch=main");
    git(dir, "config", "user.email", "deploy-test@example.invalid");
    git(dir, "config", "user.name", "Deploy Test");
    git(dir, "config", "commit.gpgsign", "false");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "test legacy release");
    git(dir, "tag", "v1.2.2");
    writeFileSync(
      join(dir, "docker-compose.yml"),
      `services:\n  fin-trace:\n    image: \${IMAGE_REFERENCE:-${REPO}:\${IMAGE_TAG:-latest}}\n`,
    );
    git(dir, "add", "docker-compose.yml");
    git(dir, "commit", "-m", "test digest release");
    git(dir, "tag", "v1.2.3");
    git(dir, "remote", "add", "origin", ".");
    if (scenario.initialEnv !== undefined) {
      writeFileSync(join(dir, ".env"), scenario.initialEnv);
    }

    const log = join(state, "commands.log");
    const marker = join(dir, ".deploy", "recovery-required");
    const schema = join(dir, "data", "schema");
    const shares = join(dir, "data", "shares");
    if (!scenario.empty) {
      writeFileSync(schema, scenario.tag === "v1.2.2" && !scenario.rollback ? "V14" : "V12");
      writeFileSync(shares, "old");
    }
    if (scenario.name === "history") mkdirSync(join(dir, ".deploy", "releases"), { recursive: true });
    if (scenario.name === "hidden") writeFileSync(join(dir, "data", ".db"), "V14");
    if (scenario.name === "locked") mkdirSync(join(dir, ".deploy"));
    if (scenario.hold) writeFileSync(join(dir, ".deploy-hold"), "held");
    const args = ["--tag", scenario.tag ?? "v1.2.3"];
    if (scenario.digest !== undefined) args.push("--digest", scenario.digest);
    if (scenario.rollback) args.push("--rollback");
    if (scenario.verified) args.push("--paired-restore-verified");
    const bash = process.env.BASH ?? (process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : "bash");
    const invoke = (options: string[]) => spawnSync(
      bash,
      [
        "-c",
        'export PATH="$1:$PATH"; shift; if [[ $MOCK_SCENARIO == locked ]]; then exec flock .deploy bash "$@"; fi; exec bash "$@"',
        "deploy-test",
        bashPath(bin),
        bashPath(join(ROOT, "scripts", "deploy.sh")),
        ...options,
      ],
      {
        cwd: dir,
        encoding: "utf8",
        timeout: 30_000,
        env: {
          ...process.env,
          MOCK_LOG: bashPath(log),
          MOCK_STATE_DIR: bashPath(state),
          MOCK_SCENARIO: scenario.name,
          MOCK_DIGEST_V2: D2,
          MOCK_DIGEST_V3: D3,
        },
      },
    );
    const result = invoke(args);
    if (scenario.recover) {
      assert.equal(result.status, 1);
      assert.equal(readFileSync(join(marker, "env.before"), "utf8"), scenario.initialEnv);
      writeFileSync(join(dir, ".deploy-hold"), "held");
      const rollback = ["--tag", "v1.2.2", "--digest", D2, "--rollback", "--paired-restore-verified"];
      assert.equal(invoke(args).status, 1);
      assert.equal(invoke(rollback).status, 1);
      assert.equal(readFileSync(schema, "utf8"), "V14");
      assert.equal(readFileSync(shares, "utf8"), "new");
      // 模拟经授权的离线配套恢复，保留失败现场。
      renameSync(join(dir, "data"), join(state, "failed-data"));
      mkdirSync(join(dir, "data"));
      writeFileSync(schema, "V12");
      writeFileSync(shares, "old");
      copyFileSync(join(marker, "env.before"), join(dir, ".env"));
      renameSync(marker, join(state, "failed-switch"));
      const recovered = invoke(rollback);
      assert.equal(recovered.status, 0, recovered.stderr);
      assert.equal(readFileSync(join(state, "failed-data", "schema"), "utf8"), "V14");
      assert.equal(readFileSync(join(dir, ".deploy-hold"), "utf8"), "held");
    }
    const commits = {
      v2: git(dir, "rev-parse", "v1.2.2^{commit}"),
      v3: git(dir, "rev-parse", "v1.2.3^{commit}"),
    };
    return {
      dir,
      blocked: existsSync(marker),
      schema: existsSync(schema) ? readFileSync(schema, "utf8") : undefined,
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      log: existsSync(log) ? readFileSync(log, "utf8") : "",
      env: existsSync(join(dir, ".env")) ? readFileSync(join(dir, ".env"), "utf8") : "",
      ...commits,
    };
  } finally {
    // Windows 下句柄/杀毒扫描可能短暂占用临时目录，按 Node 语义对 EPERM 线性退避重试；清理失败只告警
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (err) {
      if (existsSync(dir)) console.error(`警告：临时目录未能清理，可手动删除 ${dir}：${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function linesContaining(text: string, fragment: string): string[] {
  return text.split(/\r?\n/).filter((line) => line.includes(fragment));
}

await test("工作流只构建一次，扫描解包布局并推送同一归档（pull-only，不走 SSH 推部署）", () => {
  const workflow = readFileSync(join(ROOT, ".github", "workflows", "deploy.yml"), "utf8");
  assert.equal((workflow.match(/uses: docker\/build-push-action@/g) ?? []).length, 1);
  assert.ok(!workflow.includes("push: true"));
  assert.ok(workflow.includes("outputs: type=oci,dest=${{ env.OCI_ARCHIVE }}"));
  assert.equal((workflow.match(/input: \$\{\{ env\.OCI_LAYOUT \}\}/g) ?? []).length, 2);
  assert.ok(workflow.includes('tar -xf "$OCI_ARCHIVE" -C "$OCI_LAYOUT"'));
  assert.ok(workflow.includes('test -s "$OCI_LAYOUT/index.json"'));
  assert.ok(workflow.includes("skopeo copy --all --preserve-digests --digestfile"));
  assert.ok(workflow.includes("digest: ${{ steps.publish.outputs.digest }}"));
  assert.ok(workflow.includes("bash scripts/deploy.sh --tag ${TAG} --digest ${DIGEST}"));
  assert.ok(!workflow.includes("appleboy/ssh-action"), "pull-only 模式下 Release 不应再 SSH 推部署");
  assert.ok(!workflow.includes("secrets.SSH_HOST"), "pull-only 模式下 Release 不应依赖 SSH_HOST");
  assert.ok(
    !existsSync(join(ROOT, ".github", "workflows", "rollback.yml")),
    "SSH 回滚工作流已下线，回滚改为在个人主机本地执行 scripts/deploy.sh --rollback",
  );
});

await test("CI 使用与 Release 相同的 OCI 归档解包扫描路径", () => {
  const workflow = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
  assert.ok(workflow.includes("outputs: type=oci,dest=${{ env.OCI_ARCHIVE }}"));
  assert.ok(workflow.includes('tar -xf "$OCI_ARCHIVE" -C "$OCI_LAYOUT"'));
  assert.equal((workflow.match(/input: \$\{\{ env\.OCI_LAYOUT \}\}/g) ?? []).length, 1);
});

await test("docker-compose.yml 镜像名拼写正确并支持通过 .env 覆盖入口网络", () => {
  const compose = readFileSync(join(ROOT, "docker-compose.yml"), "utf8");
  assert.ok(
    compose.includes("${IMAGE_REFERENCE:-ghcr.io/yiwufen/fin-trace:${IMAGE_TAG:-latest}}"),
    "镜像回退地址应为 ghcr.io/yiwufen/fin-trace",
  );
  assert.ok(compose.includes("name: ${INGRESS_NETWORK:-edge-net}"), "应支持通过 INGRESS_NETWORK 覆盖外部网络名");
  assert.ok(compose.includes("BASE_URL=${BASE_URL:-https://fin.yiyiyiwufeng.cn}"), "应支持通过 BASE_URL 覆盖外网地址");
});

await test("正常发布按 digest 拉取并使用目标 tag 的配置", () => {
  const result = runDeploy({
    name: "success",
    digest: D3,
    initialEnv: `IMAGE_TAG=v1.2.2\nIMAGE_REFERENCE=${REPO}@${D2}\n`,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.blocked, false);
  assert.ok(result.env.includes(`IMAGE_TAG=v1.2.3\n`));
  assert.ok(result.env.includes(`IMAGE_REFERENCE=${REPO}@${D3}`));
  assert.ok(linesContaining(result.log, `docker pull ${REPO}@${D3}`).length === 1);
  const contexts = linesContaining(result.log, "command=up");
  assert.equal(contexts.length, 1);
  assert.ok(contexts[0].includes(`.deploy/releases/${result.v3}/docker-compose.yml`));
  assert.ok(contexts[0].includes(`IMAGE_TAG=v1.2.3@${D3}`));
});

await test("镜像拉取首次失败时在脚本内重试，成功后继续部署", () => {
  const result = runDeploy({
    name: "pull_retry_target",
    digest: D3,
    initialEnv: `IMAGE_TAG=v1.2.2\nIMAGE_REFERENCE=${REPO}@${D2}\n`,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(linesContaining(result.log, `docker pull ${REPO}@${D3}`).length, 2);
  assert.ok(result.stderr.includes("第 1 次失败"), result.stderr);
  assert.equal(linesContaining(result.log, "command=up").length, 1);
  assert.ok(result.env.includes(`IMAGE_REFERENCE=${REPO}@${D3}`));
});

await test("镜像拉取重试耗尽时部署失败且不改动 .env", () => {
  const initialEnv = `IMAGE_TAG=v1.2.2\nIMAGE_REFERENCE=${REPO}@${D2}\n`;
  const result = runDeploy({ name: "pull_fail_target", digest: D3, initialEnv });
  assert.notEqual(result.status, 0);
  assert.equal(linesContaining(result.log, `docker pull ${REPO}@${D3}`).length, 3);
  assert.equal(result.env, initialEnv);
  assert.equal(result.blocked, false);
  assert.equal(result.schema, "V12");
  assert.equal(linesContaining(result.log, "command=up").length, 0);
});
const oldEnv = `IMAGE_TAG=v1.2.2\nIMAGE_REFERENCE=${REPO}@${D2}\n`;
const newEnv = `IMAGE_TAG=v1.2.3\nIMAGE_REFERENCE=${REPO}@${D3}\n`;

const restored = { tag: "v1.2.2", digest: D2, rollback: true, verified: true, hold: true, initialEnv: oldEnv };

function rejectsBeforeSwitch(options: Scenario) {
  const result = runDeploy(options);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.blocked, false);
  assert.equal(result.env, options.initialEnv ?? "");
  assert.equal(linesContaining(result.log, "command=up").length, 0);
}

for (const [name, initialEnv] of Object.entries({
  missing: undefined, no_tag: newEnv.split("\n")[1], blank: newEnv.replace("v1.2.3", ""),
  duplicate: newEnv + oldEnv, exported: "export IMAGE_TAG=v1.2.3\n" + oldEnv,
  no_ref: "IMAGE_TAG=v1.2.2\n", conflict: oldEnv.replace(D2, D3),
})) {
  await test(name + "：已有数据必须有唯一匹配的部署记录", () =>
    rejectsBeforeSwitch({ name, initialEnv, tag: "v1.2.2", digest: D2 }));
}
await test("禁止旧 digest 冒充新版本", () =>
  rejectsBeforeSwitch({ name: "success", digest: D2, initialEnv: oldEnv }));
await test("禁止恢复记录重复", () =>
  rejectsBeforeSwitch({ ...restored, name: "success", initialEnv: oldEnv + oldEnv }));
await test("禁止已冻结时发布", () =>
  rejectsBeforeSwitch({ name: "success", hold: true, digest: D3, initialEnv: oldEnv }));
for (const name of ["bad_version", "bad_revision", "missing_labels", "ambiguous_labels", "late_hold", "locked"]) {
  await test(name + "：切换前拒绝", () => rejectsBeforeSwitch({ name, digest: D3, initialEnv: oldEnv }));
}
await test("首次部署须无数据、容器和历史记录", () => {
  const options = { digest: D3, empty: true, initialEnv: "CUSTOM=value\n" };
  const result = runDeploy({ ...options, name: "success" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.env, options.initialEnv + newEnv);
  for (const name of ["existing_container", "history", "hidden"]) rejectsBeforeSwitch({ ...options, name });
});
for (const name of ["legacy_500", "legacy_bad_body", "legacy_timeout"]) {
  await test(name + "：真实故障禁止回退到首页", () => {
    const result = runDeploy({ ...restored, name });
    assert.equal(result.status, 1);
    assert.equal(result.blocked, true);
    assert.ok(!result.log.split("\n").includes("curl http://127.0.0.1:3001/"));
    assert.equal(linesContaining(result.log, "command=stop").length, 1);
  });
}

await test("预检期间出现重复记录时保留现场且不切换", () => {
  const result = runDeploy({ name: "late_record", digest: D3, initialEnv: oldEnv });
  assert.equal(result.status, 1);
  assert.equal(result.env, oldEnv + "IMAGE_TAG=v1.2.2\n");
  assert.equal(result.blocked, false);
  assert.equal(linesContaining(result.log, "command=up").length, 0);
});
await test("升级前核对原 digest 对应的版本", () =>
  rejectsBeforeSwitch({ name: "success", digest: D3, initialEnv: oldEnv.replace(D2, D3) }));

for (const name of ["health_fail_target", "up_fail_all", "wrong_image", "stop_fail"]) {
  await test(`${name}：保留迁移现场，停止目标且不启动旧镜像`, () => {
    const result = runDeploy({ name, digest: D3, initialEnv: oldEnv });
    assert.equal(result.status, 1);
    assert.equal(result.schema, "V14");
    assert.equal(result.blocked, true);
    assert.equal(result.env, newEnv);
    assert.equal(linesContaining(result.log, "command=up").length, 1);
    assert.equal(linesContaining(result.log, "command=stop").length, 1);
    assert.ok(!result.log.includes("older-start"));
    if (name === "stop_fail") assert.match(result.stderr, /停止失败/);
  });
}

await test("禁止普通降级、未冻结、未确认、缺少 digest 或与配套版本不符的回滚", () => {
  const approved = { name: "success", tag: "v1.2.2", digest: D2, rollback: true, verified: true, hold: true, initialEnv: oldEnv };
  for (const options of [
    { rollback: false, verified: false, hold: false, initialEnv: newEnv }, { hold: false }, { verified: false },
    { digest: undefined }, { digest: D3 }, { initialEnv: newEnv },
    { rollback: false, verified: false, hold: false, digest: D3 },
  ]) {
    const result = runDeploy({ ...approved, ...options });
    assert.equal(result.status, 1);
    assert.equal(linesContaining(result.log, "command=up").length, 0);
  }
});

await test("失败阻断重试，经配套恢复后才用旧 digest 和旧配置启动", () => {
  const result = runDeploy({ name: "health_fail_target", digest: D3, initialEnv: oldEnv, recover: true });
  assert.equal(result.env, oldEnv);
  assert.equal(result.blocked, false);
  assert.deepEqual(linesContaining(result.log, "older-start"), ["older-start V12 old"]);
  const contexts = linesContaining(result.log, "command=up");
  assert.equal(contexts.length, 2);
  assert.ok(contexts[1].includes(`.deploy/releases/${result.v2}/docker-compose.yml`));
  assert.ok(contexts[1].includes(`IMAGE_TAG=v1.2.2@${D2}`));
});

await test("人工回滚启动失败仍阻断，不能重启另一版本", () => {
  const result = runDeploy({ name: "up_fail_all", tag: "v1.2.2", digest: D2,
    rollback: true, verified: true, hold: true, initialEnv: oldEnv });
  assert.equal(result.status, 1);
  assert.equal(result.blocked, true);
  assert.equal(linesContaining(result.log, "command=up").length, 1);
  assert.equal(linesContaining(result.log, "command=stop").length, 1);
});

await test("已确认恢复的旧镜像兼容根路径健康检查", () => {
  const result = runDeploy({ name: "legacy_health", tag: "v1.2.2", digest: D2,
    rollback: true, verified: true, hold: true, initialEnv: oldEnv });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.log.split("\n").includes("curl http://127.0.0.1:3001/"));
});

await test("Compose 校验失败不修改 .env", () => {
  const initialEnv = `IMAGE_TAG=v1.2.2\nIMAGE_REFERENCE=${REPO}@${D2}\nCUSTOM=value\n`;
  const result = runDeploy({ name: "config_fail_target", digest: D3, initialEnv });
  assert.notEqual(result.status, 0);
  assert.equal(result.env, initialEnv);
  assert.equal(result.blocked, false);
  assert.equal(result.schema, "V12");
  assert.equal(linesContaining(result.log, "command=up").length, 0);
});

await test("正常发布缺少 digest 时在预检阶段拒绝", () => {
  const initialEnv = "IMAGE_TAG=v1.2.2\n";
  const result = runDeploy({ name: "success", initialEnv });
  assert.notEqual(result.status, 0);
  assert.equal(result.env, initialEnv);
  assert.equal(result.blocked, false);
  assert.equal(result.schema, "V12");
  assert.equal(linesContaining(result.log, "command=up").length, 0);
});

console.log(`\n部署流程测试：${passed} 通过，${failures.length} 失败`);
if (failures.length > 0) {
  console.error(failures.join("\n\n"));
  process.exitCode = 1;
}
