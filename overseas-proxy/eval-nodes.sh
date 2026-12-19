#!/usr/bin/env bash
# 节点评测：起一个临时容器（复制 SG 容器的数据卷，不碰正在用的），依次连给定节点，
# 每个节点测 15 次 gstatic 204、下载 1MB，探活 ≥12/15 的再用真实 agy 冒烟一次。
#
# 用法：./eval-nodes.sh <镜像 tag> SG-M1 SG-3 JP-1 IND-2 ...
# 结果逐行输出到 stdout；临时容器和数据卷结束时删除。
set -uo pipefail

readonly IMAGE=${1:?用法: $0 <镜像 tag> <节点名>...}; shift
readonly SRC_VOLUME="${ANTIGRAVITY_SG_CONTAINER:-corplink-web-sg}-data"
readonly UPSTREAM=${UPSTREAM_CONTAINER:-corplink-web}
readonly NET=${UPSTREAM_NETWORK:-corplink-upstream}
readonly TEST=corplink-web-nodetest PANEL_PORT=6153 PROXY_PORT=23458
readonly PROXY_ENV="${XDG_CONFIG_HOME:-$HOME/.config}/antigravity-sg/proxy.env"
D="docker"
docker info >/dev/null 2>&1 || D="sudo -n docker"
PANEL=http://127.0.0.1:$PANEL_PORT

cleanup() { $D rm -f "$TEST" >/dev/null 2>&1; $D volume rm "$TEST-data" >/dev/null 2>&1; }
trap cleanup EXIT
cleanup
$D volume create "$TEST-data" >/dev/null
$D run --rm -v "$SRC_VOLUME:/src:ro" -v "$TEST-data:/dst" --entrypoint cp "$IMAGE" -a /src/. /dst/
$D run -d --name "$TEST" --network "$NET" -p "127.0.0.1:$PANEL_PORT:6151" -p "127.0.0.1:$PROXY_PORT:23456" \
  -v "$TEST-data:/etc/corplink" -e CORPLINK_UPSTREAM_SOCKS5="$UPSTREAM:23456" \
  "$IMAGE" --listen 0.0.0.0:6151 /etc/corplink/config.json >/dev/null
sleep 3

cfg=$($D run --rm -v "$TEST-data:/c:ro" --entrypoint cat "$IMAGE" /c/config.json)
pc() { curl -s --noproxy '*' "$@"; }
cookie=$(jq -nc --arg u "$(jq -r .admin_username <<<"$cfg")" --arg p "$(jq -r .admin_password <<<"$cfg")" \
  '{username:$u,password:$p}' | pc -m 8 -i -H 'Content-Type: application/json' --data-binary @- "$PANEL/api/admin/login" \
  | awk 'BEGIN{IGNORECASE=1}/^set-cookie:/{sub(/^[^:]+:[[:space:]]*/,"");sub(/;.*/,"");print;exit}')
servers=$(pc -m 90 -H "Cookie: $cookie" "$PANEL/api/servers")
sg_url=$(grep -oP 'HTTPS_PROXY=\K.*' "$PROXY_ENV" | head -1)
px=${sg_url/:${ANTIGRAVITY_SG_PROXY_PORT:-23457}/:$PROXY_PORT}
E=(env -u http_proxy -u https_proxy -u all_proxy -u no_proxy -u NO_PROXY HTTPS_PROXY="$px" HTTP_PROXY="$px" ALL_PROXY="$px")

for name in "$@"; do
  id=$(jq -r --arg n "$name" '.[] | select(.name==$n) | .id' <<<"$servers" | head -1)
  [[ -n "$id" ]] || { echo "$name: 节点表里没有"; continue; }
  pc -m 20 -X POST -H "Cookie: $cookie" "$PANEL/api/disconnect" >/dev/null; sleep 2
  jq -nc --argjson id "$id" '{vpn_server_id:$id,vpn_select_strategy:"auto"}' \
    | pc -m 10 -X PUT -H "Cookie: $cookie" -H 'Content-Type: application/json' --data-binary @- "$PANEL/api/config" >/dev/null
  pc -m 60 -X POST -H "Cookie: $cookie" -H 'Content-Type: application/json' --data '{"otp":""}' "$PANEL/api/connect" >/dev/null
  st=""
  for _ in $(seq 1 30); do
    st=$(pc -m 8 -H "Cookie: $cookie" "$PANEL/api/state" | jq -r .state); [[ "$st" == connected ]] && break; sleep 1
  done
  [[ "$st" == connected ]] || { echo "$name(id=$id): 连接失败 state=$st"; continue; }
  sleep 5
  lat=$(for _ in $(seq 1 15); do "${E[@]}" curl -s -o /dev/null -m 8 -w '%{http_code} %{time_total}\n' https://www.gstatic.com/generate_204; sleep 1; done)
  ok=$(grep -c '^204' <<<"$lat")
  stats=$(awk '$1==204{print $2*1000}' <<<"$lat" | sort -n | awk '{a[NR]=$1;s+=$1} END{if(NR) printf "min=%.0f p50=%.0f p90=%.0f max=%.0f mean=%.0fms", a[1],a[int(NR*.5)+1],a[int(NR*.9)],a[NR],s/NR}')
  dl=$("${E[@]}" curl -s -o /dev/null -m 30 -w '%{speed_download}' 'https://speed.cloudflare.com/__down?bytes=1000000')
  agy=skip
  if [[ "$ok" -ge 12 ]]; then
    out=$(cd /tmp && "${E[@]}" timeout 120 agy --model "${ANTIGRAVITY_SG_DEEP_MODEL:-gemini-3.8-flash-low}" --effort low \
      --disable-slash-commands -p 'reply exactly: OK' --print-timeout 90s 2>&1 | tail -3)
    grep -qx OK <<<"$out" && agy=OK || agy="FAIL: $(tr '\n' ' ' <<<"$out" | cut -c1-120)"
  fi
  echo "$name(id=$id): ok=$ok/15 $stats dl=${dl%.*}B/s agy=$agy"
done
