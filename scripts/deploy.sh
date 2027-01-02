#!/usr/bin/env bash
# fin-trace 生产部署脚本（在服务器上以 deployer 身份运行，cwd 必须是 ~/fin-trace）
#
# 用法：
#   bash scripts/deploy.sh --tag vX.Y.Z --digest sha256:...             # 正常发布
#   人工回滚见 docs/deploy.md，须先核验配套恢复。
#
# 设计约束：
#   - build once, deploy many：服务器只 pull 镜像，不构建
#   - 发布按 digest 拉取；切换期间以恢复标记区分待核验的 .env
#   - Compose 配置取目标 tag 的提交快照，数据与 config.json 仍使用当前部署目录
#   - 启动后状态可能已迁移；失败时保留现场并阻断后续部署
#   - 镜像拉取带有限次重试：服务器经代理访问 GHCR 不稳定，重试耗尽才视为失败

set -Eeuo pipefail

IMAGE_REPO="ghcr.io/yiwufen/fin-trace"
SERVICE="fin-trace"
COMPOSE_FILENAME="docker-compose.yml"
HEALTH_URL="http://127.0.0.1:3001/api/health"
STATE_DIR=".deploy"
RECOVERY_DIR="$STATE_DIR/recovery-required"
RESTORE_VERIFIED=0

TAG=""
DIGEST=""
ROLLBACK_MODE=0
ROOT_DIR=""
TARGET_COMPOSE=""
IMAGE_REF=""
TAG_AND_DIGEST=""
DEPLOY_STARTED=0

log()  { printf '[deploy] %s\n' "$*"; }
warn() { printf '[deploy] WARN: %s\n' "$*" >&2; }

# 服务器经代理拉 GHCR 的失败形态有 TLS handshake timeout、拉到一半 EOF、以及对真实存在的
# digest 报 not found（代理链路假阴性），重跑即恢复。有限次重试并线性退避，让单次 run 内自愈，
# 避免人工重跑 workflow。只包裹拉取动作；切换后的失败保留现场，不重试。
RETRY_ATTEMPTS="${RETRY_ATTEMPTS:-3}"
RETRY_BASE_DELAY="${RETRY_BASE_DELAY:-15}"

with_retry() {
  local desc="$1" attempt=1 delay
  shift
  while true; do
    if "$@"; then
      return 0
    fi
    if [ "$attempt" -ge "$RETRY_ATTEMPTS" ]; then
      warn "${desc} 连续 ${attempt} 次失败"
      return 1
    fi
    delay=$((RETRY_BASE_DELAY * attempt))
    warn "${desc} 第 ${attempt} 次失败，${delay}s 后重试"
    attempt=$((attempt + 1))
    sleep "$delay"
  done
}

usage() {
  cat <<'USAGE'
Usage: bash scripts/deploy.sh --tag vX.Y.Z --digest sha256:... [--rollback --paired-restore-verified]

  --tag vX.Y.Z       要部署的镜像 tag（必须已存在于 GHCR）
  --digest sha256:... 已发布镜像的 digest（必填）
  --rollback         人工回滚，须有 .deploy-hold 和匹配的已恢复 .env
  --paired-restore-verified  运维确认已验证备份并恢复配套数据与配置
USAGE
}

valid_tag() {
  [[ "$1" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
}

valid_digest() {
  [[ "$1" =~ ^sha256:[a-f0-9]{64}$ ]]
}

# 缺失与空值必须区分；不使用 dotenv 的末行覆盖语义。
read_record() {
  [ ! -L .env ] || return 1
  [ -e .env ] || return 0
  [ -f .env ] || return 1
  awk -v key="$1" '
    { sub(/\r$/, "") }
    $0 ~ ("^[[:space:]]*(export[[:space:]]+)?" key "([^[:alnum:]_]|$)") {
      if (++seen > 1 || index($0, key "=") != 1 || length($0) <= length(key)+1) exit 1
      print substr($0, length(key)+2)
    }
  ' .env
}

check_hold() {
  if [ "$ROLLBACK_MODE" = 1 ]; then
    [ -f .deploy-hold ] && [ ! -L .deploy-hold ] || die "回滚须冻结更新"
  else
    [ ! -e .deploy-hold ] && [ ! -L .deploy-hold ] || die "已冻结 FinTrace 更新"
  fi
}

check_bootstrap() {
  local entry containers
  entry="$(find data -mindepth 1 -print -quit)" || die "无法确认数据目录为空"
  containers="$(docker ps -aq --filter "name=^/${SERVICE}$")" || die "无法确认容器状态"
  [ ! -L data ] && [ -z "$entry" ] && [ -z "$containers" ] || die "已有安装缺少版本记录"
}

verify_labels() {
  local ref="$1" version="$2" commit="$3" labels
  labels="$(docker image inspect "$ref" --format '{{index .Config.Labels "org.opencontainers.image.version"}} {{index .Config.Labels "org.opencontainers.image.revision"}}')" \
    || die "无法检查镜像标签"
  [ "$labels" = "$version $commit" ] || die "镜像版本或提交与 $version 不符"
}

write_env() {
  local tag="$1" ref="$2" tmp
  tmp="$(mktemp "${ROOT_DIR}/.env.XXXXXX")"
  if [ -f .env ]; then
    if ! awk '!/^(IMAGE_TAG|IMAGE_REFERENCE)=/' .env > "$tmp"; then
      rm -f "$tmp"
      return 1
    fi
  fi
  if ! printf 'IMAGE_TAG=%s\nIMAGE_REFERENCE=%s\n' "$tag" "$ref" >> "$tmp"; then
    rm -f "$tmp"
    return 1
  fi
  mv -f "$tmp" "$ROOT_DIR/.env"
}

health_check() {
  local mode="${1:-strict}" i response code body home
  for i in $(seq 1 30); do
    if response="$(curl -sS --max-time 5 -w $'\n%{http_code}' "$HEALTH_URL" 2>/dev/null)"; then
      code="${response##*$'\n'}"
      body="${response%$'\n'*}"
      if [ "$code" = 200 ] && python3 -c 'import json,sys; sys.exit(json.load(sys.stdin).get("status") != "ok")' <<<"$body" 2>/dev/null; then
        log "健康检查通过：$body"
        return 0
      fi
      # 只有明确缺失旧端点才允许首页探测。
      if [ "$mode" = compat ] && [ "$code" = 404 ] &&
        home="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:3001/" 2>/dev/null)" &&
        [ "$home" = 200 ]; then
        log "健康检查通过（旧镜像回退到 /）"
        return 0
      fi
    fi
    sleep 2
  done
  docker compose logs --tail 50 "$SERVICE" >&2 || true
  return 1
}

prepare_release() {
  local tag="$1" commit="$2" dir
  dir="${STATE_DIR}/releases/${commit}"
  mkdir -p "$dir" || return 1
  # git archive 只导出已提交内容，不会带入服务器上的 config.json、data/ 或手改文件。
  git archive "$commit" | tar -xf - -C "$dir" || return 1
  if [ ! -f "${dir}/${COMPOSE_FILENAME}" ]; then
    warn "tag ${tag} 不包含 ${COMPOSE_FILENAME}"
    return 1
  fi
  printf '%s\n' "${dir}/${COMPOSE_FILENAME}"
}

compose_with() {
  local compose_file="$1" tag_and_digest="$2" ref="$3"
  shift 3
  local args=(--project-directory "$ROOT_DIR")
  if [ -f "$ROOT_DIR/.env" ]; then
    args+=(--env-file "$ROOT_DIR/.env")
  fi
  # 旧 compose 只识别 IMAGE_TAG；新 compose 优先使用不含可变 tag 的 IMAGE_REFERENCE。
  IMAGE_TAG="$tag_and_digest" IMAGE_REFERENCE="$ref" \
    docker compose "${args[@]}" -f "$compose_file" "$@"
}

die() {
  trap - ERR INT TERM
  printf '[deploy] ERROR: %s\n' "$1" >&2
  if [ "$DEPLOY_STARTED" = "1" ]; then
    warn "状态可能已迁移；保留 $RECOVERY_DIR，禁止自动回滚。请按 docs/deploy.md 验证配套恢复。"
    compose_with "$TARGET_COMPOSE" "$TAG_AND_DIGEST" "$IMAGE_REF" stop "$SERVICE" \
      || warn "停止失败，请立即隔离写入并核实容器状态"
  fi
  exit 1
}

on_error() {
  local exit_code="$1" line="$2"
  trap - ERR
  die "部署脚本在第 ${line} 行失败（exit ${exit_code}）"
}
trap 'on_error $? $LINENO' ERR

# ─── 参数解析 ───
while [ $# -gt 0 ]; do
  case "$1" in
    --tag)
      [ $# -ge 2 ] || die "--tag 需要参数"
      [ -z "$TAG" ] && [ -n "$2" ] || die "--tag 重复或为空"
      TAG="$2"
      shift 2
      ;;
    --digest)
      [ $# -ge 2 ] || die "--digest 需要参数"
      [ -z "$DIGEST" ] && [ -n "$2" ] || die "--digest 重复或为空"
      DIGEST="$2"
      shift 2
      ;;
    --rollback)
      ROLLBACK_MODE=1
      shift
      ;;
    --paired-restore-verified)
      RESTORE_VERIFIED=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "未知参数：$1"
      ;;
  esac
done

# ─── 预检 ───
ROOT_DIR="$PWD"
[ -f "$COMPOSE_FILENAME" ] || die "请在 ~/fin-trace 下运行（缺少 $COMPOSE_FILENAME）"
[ -f config.json ] || die "缺少 config.json；请先在服务器创建后再部署"
[ -d data ] || die "缺少 data/ 目录；请先创建并确保属主为 uid 1000"
mkdir -p "$STATE_DIR"
# 手工和更新器调用都在读取版本记录前取得同一锁，直至进程退出。
exec 9<"$STATE_DIR"
flock -n 9 || die "无法取得 FinTrace 部署锁"
check_hold
[ ! -e "$RECOVERY_DIR" ] && [ ! -L "$RECOVERY_DIR" ] || die "检测到未完成切换，请先按 docs/deploy.md 验证配套恢复"
previous="$(read_record IMAGE_TAG)" || die "IMAGE_TAG 记录异常"
previous_ref="$(read_record IMAGE_REFERENCE)" || die "IMAGE_REFERENCE 记录异常"
TAG="${TAG:-$previous}"
valid_tag "$TAG" || die "镜像 tag 必须形如 vX.Y.Z"
valid_digest "$DIGEST" || die "必须提供已核验的 --digest sha256:..."
IMAGE_REF="${IMAGE_REPO}@${DIGEST}"
TAG_AND_DIGEST="${TAG}@${DIGEST}"
if [ -z "$previous$previous_ref" ]; then
  [ ! -e "$STATE_DIR/releases" ] || die "存在历史部署但缺少版本记录"
  check_bootstrap
else
  valid_tag "$previous" && [[ "$previous_ref" == "$IMAGE_REPO@"* ]] &&
    valid_digest "${previous_ref#*@}" || die "无法确认当前版本与 digest"
fi
if [ "$ROLLBACK_MODE" = "1" ]; then
  [ "$RESTORE_VERIFIED" = "1" ] || die "回滚须冻结更新并确认已验证配套恢复"
  [ "$previous" = "$TAG" ] && [ "$previous_ref" = "$IMAGE_REF" ] || die "已恢复 .env 与回滚目标不匹配"
else
  [ "$RESTORE_VERIFIED" = "0" ] || die "恢复确认仅用于 --rollback"
  if [ -n "$previous" ]; then
    if [ "$previous" = "$TAG" ] && [ "$previous_ref" != "$IMAGE_REF" ]; then
      die "同一版本禁止更换 digest"
    fi
    [ "$(printf '%s\n' "$previous" "$TAG" | sort -V | head -n 1)" = "$previous" ] || die "降级请按配套恢复流程回滚"
  fi
fi
command -v docker >/dev/null 2>&1 || die "未找到 docker"
docker compose version >/dev/null 2>&1 || die "未找到 docker compose v2"
command -v python3 >/dev/null 2>&1 || die "未找到 python3"
command -v curl >/dev/null 2>&1 || die "未找到 curl"
command -v tar >/dev/null 2>&1 || die "未找到 tar"

# 健康检查必须直连本机，不能走服务器代理
export no_proxy="localhost,127.0.0.1${no_proxy:+,$no_proxy}"
export NO_PROXY="$no_proxy"

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  git status --short >&2
  die "git 工作区不干净；请先提交或撤销本地修改（部署禁止在服务器手改配置）"
fi

log "同步 main（ff-only，仅用于部署脚本；目标配置取 tag 快照）"
git fetch --tags --force origin
git pull --ff-only origin main

tag_commit="$(git rev-parse "refs/tags/${TAG}^{commit}" 2>/dev/null || true)"
[ -n "$tag_commit" ] || die "找不到 tag ${TAG}（已执行 git fetch --tags）"
git merge-base --is-ancestor "$tag_commit" HEAD \
  || die "tag ${TAG} 不在 main 上；发布 tag 必须打在 main 提交上"

if [ -n "$previous" ] && [ "$previous" != "$TAG" ]; then
  previous_commit="$(git rev-parse --verify "refs/tags/${previous}^{commit}")" || die "无法确认原版本提交"
  verify_labels "$previous_ref" "$previous" "$previous_commit"
fi
log "拉取已扫描镜像 ${IMAGE_REF}"
with_retry "docker pull ${IMAGE_REF}" docker pull "$IMAGE_REF"
verify_labels "$IMAGE_REF" "$TAG" "$tag_commit"
check_hold
TARGET_COMPOSE="$(prepare_release "$TAG" "$tag_commit")" \
  || die "无法生成 tag ${TAG} 的部署配置快照"

compose_with "$TARGET_COMPOSE" "$TAG_AND_DIGEST" "$IMAGE_REF" config --quiet
with_retry "compose pull ${TAG_AND_DIGEST}" compose_with "$TARGET_COMPOSE" "$TAG_AND_DIGEST" "$IMAGE_REF" pull "$SERVICE"
expected_image="$(docker image inspect "$IMAGE_REF" --format '{{.Id}}')"

[ -n "$expected_image" ] || die "镜像 ID 为空"
check_hold
record_tag="$(read_record IMAGE_TAG)" || die "预检后版本记录异常"
record_ref="$(read_record IMAGE_REFERENCE)" || die "预检后镜像记录异常"
[ "$record_tag" = "$previous" ] && [ "$record_ref" = "$previous_ref" ] || die "预检后版本记录已变化，请核验现场"
if [ -z "$previous" ]; then check_bootstrap; fi

# 进程意外退出时标记也会保留。旧配置只供核对，不自动覆盖现场。
mkdir -m 700 "$RECOVERY_DIR" || die "无法取得切换标记"
check_hold
if [ -f .env ]; then
  cp -p .env "$RECOVERY_DIR/env.before"
fi
write_env "$TAG" "$IMAGE_REF"

# 即使 up 返回失败，也可能已经启动过迁移。
trap 'die "部署中断"' INT TERM
check_hold
DEPLOY_STARTED=1
log "启动服务（等待 healthy）"
compose_with "$TARGET_COMPOSE" "$TAG_AND_DIGEST" "$IMAGE_REF" \
  up -d --remove-orphans --wait --wait-timeout 180 "$SERVICE"

if [ "$ROLLBACK_MODE" = "1" ]; then
  health_check compat || die "健康检查失败：${HEALTH_URL}"
else
  health_check || die "健康检查失败：${HEALTH_URL}"
fi

running_image="$(docker inspect "$SERVICE" --format '{{.Image}}')"
[ "$running_image" = "$expected_image" ] \
  || die "运行镜像 (${running_image}) 与拉取镜像 (${expected_image}) 不一致"

# 健康与镜像 ID 均已确认；清除切换标记。
DEPLOY_STARTED=0
trap - INT TERM
rm -f "$RECOVERY_DIR/env.before"
rmdir "$RECOVERY_DIR"
log "部署成功：${IMAGE_REF}"
log "镜像 ID：${expected_image}"
log "Compose 配置：${TARGET_COMPOSE}"
docker image prune -f >/dev/null 2>&1 || true
compose_with "$TARGET_COMPOSE" "$TAG_AND_DIGEST" "$IMAGE_REF" ps
