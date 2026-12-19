#!/usr/bin/env bash
# 部署（或升级）海外代理容器 corplink-web-sg：经 CN 隧道容器 corplink-web 中转连海外飞连节点。
#
# 用法：./deploy-sg-container.sh <镜像 tag>
# 前提：
#   - 已有一个登录好的 CN 隧道容器（默认名 corplink-web），它的 SOCKS 不开认证、开着 UDP
#     （config.json 里 proxy_auth_enabled 不为 true，socks_udp_enabled 为 true）。
#   - 当前用户能 sudo -n docker（或直接能用 docker）。
# 首次部署会复制 CN 容器的数据卷（含登录态）作为 SG 容器的数据卷，并生成代理认证和
# ~/.config/antigravity-sg/proxy.env。再次运行只换镜像，旧容器改名保留以便回滚。
set -euo pipefail

readonly IMAGE=${1:?用法: $0 <镜像 tag>}
readonly UPSTREAM=${UPSTREAM_CONTAINER:-corplink-web}
readonly SG=${ANTIGRAVITY_SG_CONTAINER:-corplink-web-sg}
readonly NET=${UPSTREAM_NETWORK:-corplink-upstream}
readonly PANEL_PORT=${ANTIGRAVITY_SG_PANEL_PORT:-6152}
readonly PROXY_PORT=${ANTIGRAVITY_SG_PROXY_PORT:-23457}
readonly NODE_ID=${ANTIGRAVITY_SG_NODE_ID:-164}   # SG-M1
readonly VOLUME="${SG}-data"
readonly PROXY_ENV="${XDG_CONFIG_HOME:-$HOME/.config}/antigravity-sg/proxy.env"
D="docker"
docker info >/dev/null 2>&1 || D="sudo -n docker"

upstream_volume=$($D inspect -f '{{range .Mounts}}{{if eq .Destination "/etc/corplink"}}{{.Name}}{{end}}{{end}}' "$UPSTREAM")
[[ -n "$upstream_volume" ]] || { echo "$UPSTREAM 没有挂载 /etc/corplink 数据卷" >&2; exit 1; }
upcfg=$($D run --rm -v "$upstream_volume:/c:ro" --entrypoint cat "$IMAGE" /c/config.json)
if [[ "$(jq -r '.proxy_auth_enabled // false' <<<"$upcfg")" == "true" ]]; then
  echo "$UPSTREAM 开了代理认证；上游 SOCKS 目前只支持免认证，请在其面板关闭代理认证" >&2; exit 1
fi
[[ "$(jq -r '.socks_udp_enabled // false' <<<"$upcfg")" == "true" ]] \
  || echo "警告：$UPSTREAM 未开 socks_udp_enabled，UDP 节点（SG-M1 等）将无法经它中转" >&2

# 1. 自定义网络：容器间按名字互访。UDP 中继端口没映射到宿主机，必须容器直连。
$D network inspect "$NET" >/dev/null 2>&1 || $D network create "$NET" >/dev/null
$D inspect -f '{{json .NetworkSettings.Networks}}' "$UPSTREAM" | jq -e --arg n "$NET" 'has($n)' >/dev/null \
  || $D network connect "$NET" "$UPSTREAM"   # 热挂载，不重启 CN 容器

# 2. 首次：复制 CN 容器数据卷（同一设备身份，连不同节点可共存），开代理认证，指定节点。
if ! $D volume inspect "$VOLUME" >/dev/null 2>&1; then
  pass=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
  $D volume create "$VOLUME" >/dev/null
  $D run --rm -v "$upstream_volume:/src:ro" -v "$VOLUME:/dst" --entrypoint cp "$IMAGE" -a /src/. /dst/
  $D run --rm -i -v "$VOLUME:/dst" --entrypoint sh "$IMAGE" -c 'cat > /dst/config.json' \
    < <(jq --arg p "$pass" --argjson id "$NODE_ID" \
      '.proxy_auth_enabled=true | .proxy_username="antigravity" | .proxy_password=$p
       | .vpn_server_id=$id | .vpn_select_strategy="auto"' <<<"$upcfg")
  mkdir -p "$(dirname "$PROXY_ENV")"
  umask 077
  url="http://antigravity:$pass@127.0.0.1:$PROXY_PORT"
  printf 'export HTTP_PROXY=%s\nexport HTTPS_PROXY=%s\nexport ALL_PROXY=%s\nexport NO_PROXY=localhost,127.0.0.1,::1\n' \
    "$url" "$url" "$url" >"$PROXY_ENV"
  chmod 600 "$PROXY_ENV"
  echo "已创建数据卷 $VOLUME 和 $PROXY_ENV"
fi

# 3. 旧容器改名保留（停用自启），便于回滚。
if $D inspect "$SG" >/dev/null 2>&1; then
  prev="${SG}-prev-$(date +%Y%m%d-%H%M%S)"
  $D stop "$SG" >/dev/null
  $D rename "$SG" "$prev"
  $D update --restart=no "$prev" >/dev/null
  echo "旧容器已改名为 $prev（回滚：docker stop $SG && docker rm $SG && docker rename $prev $SG && docker start $SG）"
fi

$D run -d --name "$SG" --restart unless-stopped --network "$NET" \
  -p "127.0.0.1:$PANEL_PORT:6151" -p "127.0.0.1:$PROXY_PORT:23456" \
  -v "$VOLUME:/etc/corplink" \
  -e HTTP_PROXY= -e HTTPS_PROXY= -e ALL_PROXY= -e http_proxy= -e https_proxy= -e all_proxy= \
  -e CORPLINK_UPSTREAM_SOCKS5="$UPSTREAM:23456" \
  "$IMAGE" --listen 0.0.0.0:6151 /etc/corplink/config.json >/dev/null
echo "已启动 $SG（面板 127.0.0.1:$PANEL_PORT，代理 127.0.0.1:$PROXY_PORT，上游 $UPSTREAM:23456）"
echo "下一步：antigravity-sg --check（首次别用 --force-reconnect，它会故意避开当前节点）"
