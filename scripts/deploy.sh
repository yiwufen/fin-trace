#!/usr/bin/env bash
# fin-trace 生产部署脚本（在服务器上以 deployer 身份运行，cwd 必须是 ~/fin-trace）
#
# 用法：
#   bash scripts/deploy.sh --tag vX.Y.Z            # 正常发布（失败自动回滚到上一版）
#   bash scripts/deploy.sh --tag vX.Y.Z --rollback # 人工回滚到指定版本（不再自动回滚）
#
# 设计约束：
#   - build once, deploy many：服务器只 pull 镜像，不构建
#   - git 工作区必须干净（未提交修改会阻塞 git pull；脚本预检直接失败）
#   - tag 必须是 vX.Y.Z 且打在 main 提交上
#   - 部署成功判定：compose up --wait + /api/health + 运行镜像 ID 与拉取镜像 ID 一致
#   - 任一步失败自动回滚到部署前的 IMAGE_TAG（仅当旧 tag 也是 vX.Y.Z）

set -Eeuo pipefail

IMAGE_REPO="ghcr.io/yiwufen/fin-trace"
SERVICE="fin-trace"
COMPOSE_FILE="docker-compose.yml"
HEALTH_URL="http://127.0.0.1:3001/api/health"
STATE_DIR=".deploy"
PREV_STATE_FILE="$STATE_DIR/previous-image-tag"

TAG=""
ROLLBACK_MODE=0
PREV_TAG=""
DEPLOY_STARTED=0

log()  { printf '[deploy] %s\n' "$*"; }
warn() { printf '[deploy] WARN: %s\n' "$*" >&2; }

usage() {
  cat <<'USAGE'
Usage: bash scripts/deploy.sh --tag vX.Y.Z [--rollback]

  --tag vX.Y.Z    要部署的镜像 tag（必须已存在于 GHCR）
  --rollback      人工回滚模式：失败时不再自动回滚
USAGE
}

valid_tag() {
  [[ "$1" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
}

current_tag() {
  [ -f .env ] || return 0
  sed -n 's/^IMAGE_TAG=//p' .env | tail -n 1 | tr -d '\r'
}

write_tag() {
  local tag="$1" tmp
  tmp="$(mktemp)"
  if [ -f .env ]; then
    awk '!/^IMAGE_TAG=/' .env > "$tmp" || true
  fi
  printf 'IMAGE_TAG=%s\n' "$tag" >> "$tmp"
  mv "$tmp" .env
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

rollback_to() {
  local tag="$1"
  trap - ERR
  warn "回滚到 ${IMAGE_REPO}:${tag}"
  write_tag "$tag" || return 1
  docker compose pull "$SERVICE" || warn "回滚镜像 pull 失败，尝试使用本地镜像"
  docker compose up -d --remove-orphans --wait --wait-timeout 180 "$SERVICE" || return 1
  health_check compat || { warn "回滚后健康检查仍失败"; return 1; }
  warn "回滚完成：${tag}"
}

die() {
  local msg="$1"
  printf '[deploy] ERROR: %s\n' "$msg" >&2
  if [ "$DEPLOY_STARTED" = "1" ] && [ "$ROLLBACK_MODE" = "0" ] \
     && valid_tag "${PREV_TAG:-}" && [ "$PREV_TAG" != "$TAG" ]; then
    rollback_to "$PREV_TAG" \
      || printf '[deploy] ERROR: 自动回滚到 %s 失败，请人工介入\n' "$PREV_TAG" >&2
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
    --rollback)
      ROLLBACK_MODE=1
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

# ─── 预检 ───
[ -f "$COMPOSE_FILE" ] || die "请在 ~/fin-trace 下运行（缺少 $COMPOSE_FILE）"
[ -f config.json ] || die "缺少 config.json；请先在服务器创建后再部署"
[ -d data ] || die "缺少 data/ 目录；请先创建并确保属主为 uid 1000"
command -v docker >/dev/null 2>&1 || die "未找到 docker"
docker compose version >/dev/null 2>&1 || die "未找到 docker compose v2"
command -v curl >/dev/null 2>&1 || die "未找到 curl"

# 健康检查必须直连本机，不能走服务器代理
export no_proxy="localhost,127.0.0.1${no_proxy:+,$no_proxy}"
export NO_PROXY="$no_proxy"

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  git status --short >&2
  die "git 工作区不干净；请先提交或撤销本地修改（部署禁止在服务器手改配置）"
fi

log "同步 main（ff-only）"
git fetch --tags --force origin
git pull --ff-only origin main

tag_commit="$(git rev-parse "${TAG}^{commit}" 2>/dev/null || true)"
[ -n "$tag_commit" ] || die "找不到 tag ${TAG}（已执行 git fetch --tags）"
git merge-base --is-ancestor "$tag_commit" HEAD \
  || die "tag ${TAG} 不在 main 上；发布 tag 必须打在 main 提交上"

# ─── 部署 ───
if [ "$ROLLBACK_MODE" = "1" ]; then
  PREV_TAG=""
  log "人工回滚模式：目标 ${IMAGE_REPO}:${TAG}"
else
  PREV_TAG="$(current_tag)"
  if valid_tag "$PREV_TAG" && [ "$PREV_TAG" != "$TAG" ]; then
    mkdir -p "$STATE_DIR"
    printf '%s\n' "$PREV_TAG" > "$PREV_STATE_FILE"
  fi
  log "当前版本：${PREV_TAG:-<none>}；目标版本：${TAG}"
fi

write_tag "$TAG"
IMAGE_TAG="$TAG" docker compose config --quiet

DEPLOY_STARTED=1
log "拉取镜像 ${IMAGE_REPO}:${TAG}"
docker compose pull "$SERVICE"
expected_image="$(docker image inspect "${IMAGE_REPO}:${TAG}" --format '{{.Id}}')"

log "启动服务（等待 healthy）"
docker compose up -d --remove-orphans --wait --wait-timeout 180 "$SERVICE"

health_check || die "健康检查失败：${HEALTH_URL}"

running_image="$(docker inspect "$SERVICE" --format '{{.Image}}')"
[ "$running_image" = "$expected_image" ] \
  || die "运行镜像 (${running_image}) 与拉取镜像 (${expected_image}) 不一致"

docker image prune -f >/dev/null 2>&1 || true

log "部署成功：${IMAGE_REPO}:${TAG}"
log "镜像 ID：${expected_image}"
docker compose ps
