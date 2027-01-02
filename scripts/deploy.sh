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

current_tag() {
  [ -f .env ] || return 0
  sed -n 's/^IMAGE_TAG=//p' .env | tail -n 1 | tr -d '\r'
}

current_reference() {
  [ -f .env ] || return 0
  sed -n 's/^IMAGE_REFERENCE=//p' .env | tail -n 1 | tr -d '\r'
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
  local mode="${1:-strict}" i body
  for i in $(seq 1 30); do
    if body="$(curl -fsS --max-time 5 "$HEALTH_URL" 2>/dev/null)"; then
      if printf '%s' "$body" | grep -q '"status":"ok"'; then
        log "健康检查通过：$body"
        return 0
      fi
    fi
    # 回滚旧镜像时兼容没有 /api/health 的版本
    if [ "$mode" = "compat" ] && curl -fsS --max-time 5 -o /dev/null "http://127.0.0.1:3001/" 2>/dev/null; then
      log "健康检查通过（旧镜像回退到 /）"
      return 0
    fi
    sleep 2
  done
  docker compose logs --tail 50 "$SERVICE" >&2 || true
  return 1
}

prepare_release() {
  local tag="$1" commit dir
  commit="$(git rev-parse "${tag}^{commit}")"
  dir="${STATE_DIR}/releases/${commit}"
  mkdir -p "$dir"
  # git archive 只导出已提交内容，不会带入服务器上的 config.json、data/ 或手改文件。
  git archive "$commit" | tar -xf - -C "$dir"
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
      TAG="$2"
      shift 2
      ;;
    --digest)
      [ $# -ge 2 ] || die "--digest 需要参数"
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

if [ -z "$TAG" ]; then
  TAG="$(current_tag)"
fi
valid_tag "$TAG" || die "镜像 tag 必须形如 vX.Y.Z（收到：${TAG:-<empty>}）"
valid_digest "$DIGEST" || die "必须提供已核验的 --digest sha256:..."

# ─── 预检 ───
ROOT_DIR="$PWD"
[ -f "$COMPOSE_FILENAME" ] || die "请在 ~/fin-trace 下运行（缺少 $COMPOSE_FILENAME）"
[ -f config.json ] || die "缺少 config.json；请先在服务器创建后再部署"
[ -d data ] || die "缺少 data/ 目录；请先创建并确保属主为 uid 1000"
[ ! -e "$RECOVERY_DIR" ] || die "检测到未完成切换，请先按 docs/deploy.md 验证配套恢复"
IMAGE_REF="${IMAGE_REPO}@${DIGEST}"
TAG_AND_DIGEST="${TAG}@${DIGEST}"
previous="$(current_tag)"
previous_ref="$(current_reference)"
if [ "$ROLLBACK_MODE" = "1" ]; then
  [ "$RESTORE_VERIFIED" = "1" ] && [ -f .deploy-hold ] || die "回滚须冻结更新并确认已验证配套恢复"
  [ "$previous" = "$TAG" ] && [ "$previous_ref" = "$IMAGE_REF" ] || die "已恢复 .env 与回滚目标不匹配"
else
  [ "$RESTORE_VERIFIED" = "0" ] || die "恢复确认仅用于 --rollback"
  if [ -n "$previous" ]; then
    valid_tag "$previous" || die "无法确认当前版本"
    if [ "$previous" = "$TAG" ] && [ -n "$previous_ref" ] && [ "$previous_ref" != "$IMAGE_REF" ]; then
      die "同一版本禁止更换 digest"
    fi
    [ "$(printf '%s\n' "$previous" "$TAG" | sort -V | head -n 1)" = "$previous" ] || die "降级请按配套恢复流程回滚"
  fi
fi
command -v docker >/dev/null 2>&1 || die "未找到 docker"
docker compose version >/dev/null 2>&1 || die "未找到 docker compose v2"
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

tag_commit="$(git rev-parse "${TAG}^{commit}" 2>/dev/null || true)"
[ -n "$tag_commit" ] || die "找不到 tag ${TAG}（已执行 git fetch --tags）"
git merge-base --is-ancestor "$tag_commit" HEAD \
  || die "tag ${TAG} 不在 main 上；发布 tag 必须打在 main 提交上"

TARGET_COMPOSE="$(prepare_release "$TAG")" \
  || die "无法生成 tag ${TAG} 的部署配置快照"

log "拉取已扫描镜像 ${IMAGE_REF}"
with_retry "docker pull ${IMAGE_REF}" docker pull "$IMAGE_REF"
compose_with "$TARGET_COMPOSE" "$TAG_AND_DIGEST" "$IMAGE_REF" config --quiet
with_retry "compose pull ${TAG_AND_DIGEST}" compose_with "$TARGET_COMPOSE" "$TAG_AND_DIGEST" "$IMAGE_REF" pull "$SERVICE"
expected_image="$(docker image inspect "$IMAGE_REF" --format '{{.Id}}')"

# mkdir 互斥；进程意外退出时标记也会保留。旧配置只供核对，不自动覆盖现场。
mkdir -p "$STATE_DIR"
mkdir -m 700 "$RECOVERY_DIR" || die "无法取得切换标记"
[ "$(current_tag)" = "$previous" ] && [ "$(current_reference)" = "$previous_ref" ] || die "预检后版本记录已变化，请核验现场"
if [ "$ROLLBACK_MODE" = "1" ]; then
  [ -f .deploy-hold ] || die "更新冻结已解除，停止回滚"
fi
if [ -f .env ]; then
  cp -p .env "$RECOVERY_DIR/env.before"
fi
write_env "$TAG" "$IMAGE_REF"

# 即使 up 返回失败，也可能已经启动过迁移。
trap 'die "部署中断"' INT TERM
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
