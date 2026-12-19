#!/usr/bin/env bash
# 构建带「上游代理」能力的 corplink-web 镜像。
# 代码在 corplink-web 仓库的 feat/upstream-socks5 分支（基于上游 2159cf4，未合入 main），
# 需要有该私有仓库的读权限（GitHub SSH 密钥即可）。
#
# 用法：./build-image.sh [镜像 tag]
#   CORPLINK_SRC=<已有的 corplink-web clone>  复用本地仓库（会 fetch 该分支，在临时 worktree 里构建）
#   CORPLINK_REF=<分支或提交>                默认 feat/upstream-socks5
#   BASE_IMAGE=<镜像>                        运行时基础镜像，默认取正在跑的 corplink-web 容器的镜像
#
# 不依赖 docker buildx：在宿主机用 Go 编译（需 Go ≥ 1.23），再把二进制叠到基础镜像上。
# 上游 Dockerfile 需要 buildx，开发机上常常没有。
set -euo pipefail

readonly REPO="${CORPLINK_REPO:-git@github.com:nwverse/corplink-web.git}"
readonly REF="${CORPLINK_REF:-feat/upstream-socks5}"
readonly TAG="${1:-corplink-web:upstream-socks-$(date +%Y%m%d-%H%M)}"
DOCKER="docker"
docker info >/dev/null 2>&1 || DOCKER="sudo -n docker"

command -v go >/dev/null || { echo "需要 Go ≥ 1.23" >&2; exit 1; }

BASE_IMAGE="${BASE_IMAGE:-$($DOCKER inspect -f '{{.Config.Image}}' corplink-web 2>/dev/null || true)}"
[[ -n "$BASE_IMAGE" ]] || { echo "找不到基础镜像：请设置 BASE_IMAGE（任意一个 corplink-web 镜像）" >&2; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

if [[ -n "${CORPLINK_SRC:-}" ]]; then
  git -C "$CORPLINK_SRC" fetch -q "$REPO" "$REF"
  git -C "$CORPLINK_SRC" worktree add -q --detach "$work/src" FETCH_HEAD
  trap 'git -C "$CORPLINK_SRC" worktree remove --force "$work/src"; rm -rf "$work"' EXIT
else
  git clone -q --depth 1 --branch "$REF" "$REPO" "$work/src"
fi
echo "source: $REF @ $(git -C "$work/src" rev-parse --short HEAD)"

(cd "$work/src/libwg/wireguard-go" && go test ./conn -count=1)
(cd "$work/src/web" && go test ./internal/corplink -count=1 \
  && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -o "$work/image/corplink-web" ./cmd/corplink-web)

cat >"$work/image/Dockerfile" <<EOF
FROM $BASE_IMAGE
COPY corplink-web /usr/local/bin/corplink-web
EOF
DOCKER_BUILDKIT=0 $DOCKER build -q -t "$TAG" "$work/image" >/dev/null
echo "built $TAG (base $BASE_IMAGE)"
