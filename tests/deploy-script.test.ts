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
    const args = ["--tag", scenario.tag ?? "v1.2.3"];
    if (scenario.digest !== undefined) args.push("--digest", scenario.digest);
    if (scenario.rollback) args.push("--rollback");
    const bash = process.env.BASH ?? (process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : "bash");
    const result = spawnSync(
      bash,
      [
        "-c",
        'export PATH="$1:$PATH"; shift; exec bash "$@"',
        "deploy-test",
        bashPath(bin),
        bashPath(join(ROOT, "scripts", "deploy.sh")),
        ...args,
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
    const commits = {
      v2: git(dir, "rev-parse", "v1.2.2^{commit}"),
      v3: git(dir, "rev-parse", "v1.2.3^{commit}"),
    };
    return {
      dir,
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

await test("工作流只构建一次，扫描解包布局并推送同一归档", () => {
  const workflow = readFileSync(join(ROOT, ".github", "workflows", "deploy.yml"), "utf8");
  assert.equal((workflow.match(/uses: docker\/build-push-action@/g) ?? []).length, 1);
  assert.ok(!workflow.includes("push: true"));
  assert.ok(workflow.includes("outputs: type=oci,dest=${{ env.OCI_ARCHIVE }}"));
  assert.equal((workflow.match(/input: \$\{\{ env\.OCI_LAYOUT \}\}/g) ?? []).length, 2);
  assert.ok(workflow.includes('tar -xf "$OCI_ARCHIVE" -C "$OCI_LAYOUT"'));
  assert.ok(workflow.includes('test -s "$OCI_LAYOUT/index.json"'));
  assert.ok(workflow.includes("skopeo copy --all --preserve-digests --digestfile"));
  assert.ok(workflow.includes("digest: ${{ steps.publish.outputs.digest }}"));
  assert.ok(workflow.includes('bash scripts/deploy.sh --tag "${TAG}" --digest "${DIGEST}"'));
});

await test("CI 使用与 Release 相同的 OCI 归档解包扫描路径", () => {
  const workflow = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
  assert.ok(workflow.includes("outputs: type=oci,dest=${{ env.OCI_ARCHIVE }}"));
  assert.ok(workflow.includes('tar -xf "$OCI_ARCHIVE" -C "$OCI_LAYOUT"'));
  assert.equal((workflow.match(/input: \$\{\{ env\.OCI_LAYOUT \}\}/g) ?? []).length, 1);
});

await test("Release 与 Rollback 共用生产并发组并传递 digest", () => {
  const release = readFileSync(join(ROOT, ".github", "workflows", "deploy.yml"), "utf8");
  const rollback = readFileSync(join(ROOT, ".github", "workflows", "rollback.yml"), "utf8");
  assert.ok(release.includes("group: production-deploy"));
  assert.ok(rollback.includes("group: production-deploy"));
  assert.ok(rollback.includes("docker buildx imagetools inspect"));
  assert.ok(rollback.includes('--tag "${TAG}" --digest "${DIGEST}" --rollback'));
});

await test("发布与回滚的 ssh 超时覆盖脚本内最坏拉取耗时", () => {
  for (const file of ["deploy.yml", "rollback.yml"]) {
    const workflow = readFileSync(join(ROOT, ".github", "workflows", file), "utf8");
    assert.ok(/\bcommand_timeout: 40m/.test(workflow), `${file} command_timeout 须覆盖 3 次拉取加 up --wait`);
    assert.ok(/timeout-minutes: 45/.test(workflow), `${file} job 超时须大于 command_timeout`);
  }
});
await test("发布与回滚在调用部署脚本前始终同步 main", () => {
  for (const file of ["deploy.yml", "rollback.yml"]) {
    const workflow = readFileSync(join(ROOT, ".github", "workflows", file), "utf8");
    assert.ok(
      /cd ~\/fin-trace\s+git pull --ff-only origin main\s+bash scripts\/deploy\.sh/.test(workflow),
      `${file} 必须先同步 main，再调用部署脚本`,
    );
    assert.ok(!workflow.includes("bootstrap:"), `${file} 不应按脚本是否存在决定是否同步`);
    assert.ok(!workflow.includes("if [ ! -f scripts/deploy.sh ]"), `${file} 不应保留条件 bootstrap`);
  }
});

await test("正常发布按 digest 拉取并使用目标 tag 的配置", () => {
  const result = runDeploy({
    name: "success",
    digest: D3,
    initialEnv: `IMAGE_TAG=v1.2.2\nIMAGE_REFERENCE=${REPO}@${D2}\n`,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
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
  assert.equal(linesContaining(result.log, "command=up").length, 0);
});
await test("健康检查失败后用旧 digest 和旧配置自动回滚", () => {
  const result = runDeploy({
    name: "health_fail_target",
    digest: D3,
    initialEnv: `IMAGE_TAG=v1.2.2\nIMAGE_REFERENCE=${REPO}@${D2}\n`,
  });
  assert.notEqual(result.status, 0);
  assert.ok(result.env.includes("IMAGE_TAG=v1.2.2"));
  assert.ok(result.env.includes(`IMAGE_REFERENCE=${REPO}@${D2}`));
  const contexts = linesContaining(result.log, "command=up");
  assert.equal(contexts.length, 2);
  assert.ok(contexts[0].includes(`.deploy/releases/${result.v3}/docker-compose.yml`));
  assert.ok(contexts[1].includes(`.deploy/releases/${result.v2}/docker-compose.yml`));
  assert.ok(contexts[1].includes(`IMAGE_TAG=v1.2.2@${D2}`));
});

await test("旧版人工回滚解析 digest 并兼容根路径健康检查", () => {
  const result = runDeploy({
    name: "legacy_health",
    tag: "v1.2.2",
    rollback: true,
    initialEnv: `IMAGE_TAG=v1.2.3\nIMAGE_REFERENCE=${REPO}@${D3}\n`,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.ok(result.env.includes("IMAGE_TAG=v1.2.2"));
  assert.ok(result.env.includes(`IMAGE_REFERENCE=${REPO}@${D2}`));
  assert.ok(linesContaining(result.log, `docker pull ${REPO}:v1.2.2`).length === 1);
  assert.ok(linesContaining(result.log, `docker pull ${REPO}@${D2}`).length === 1);
  assert.ok(linesContaining(result.log, "curl http://127.0.0.1:3001/").length > 0);
  const contexts = linesContaining(result.log, "command=up");
  assert.equal(contexts.length, 1);
  assert.ok(contexts[0].includes(`.deploy/releases/${result.v2}/docker-compose.yml`));
});

await test("Compose 校验失败不修改 .env", () => {
  const initialEnv = `IMAGE_TAG=v1.2.2\nIMAGE_REFERENCE=${REPO}@${D2}\nCUSTOM=value\n`;
  const result = runDeploy({ name: "config_fail_target", digest: D3, initialEnv });
  assert.notEqual(result.status, 0);
  assert.equal(result.env, initialEnv);
  assert.equal(linesContaining(result.log, "command=up").length, 0);
});

await test("自动回滚也失败时恢复部署前 .env", () => {
  const initialEnv = `IMAGE_TAG=v1.2.2\nIMAGE_REFERENCE=${REPO}@${D2}\nCUSTOM=value\n`;
  const result = runDeploy({ name: "up_fail_all", digest: D3, initialEnv });
  assert.notEqual(result.status, 0);
  assert.equal(result.env, initialEnv);
});

await test("正常发布缺少 digest 时在预检阶段拒绝", () => {
  const initialEnv = "IMAGE_TAG=v1.2.2\n";
  const result = runDeploy({ name: "success", initialEnv });
  assert.notEqual(result.status, 0);
  assert.equal(result.env, initialEnv);
  assert.equal(linesContaining(result.log, "command=up").length, 0);
});

console.log(`\n部署流程测试：${passed} 通过，${failures.length} 失败`);
if (failures.length > 0) {
  console.error(failures.join("\n\n"));
  process.exitCode = 1;
}
