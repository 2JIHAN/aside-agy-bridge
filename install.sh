#!/usr/bin/env bash
set -euo pipefail

BRIDGE_DIR="$(cd "$(dirname "$0")" && pwd)"
LABEL="local.aside.agy-bridge"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
LOG_FILE="$HOME/Library/Logs/aside-agy-bridge.log"
DEFAULT_PORT="${PORT:-8317}"
CMD="${1:-install}"

find_bin() {
  local name="$1"; shift
  if command -v "$name" >/dev/null 2>&1; then
    command -v "$name"
    return 0
  fi
  for p in "$@"; do
    if [ -x "$p" ]; then
      echo "$p"
      return 0
    fi
  done
  return 1
}

NODE_BIN="$(find_bin node /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.aside/runtime/bin/node" || true)"
if [ -z "$NODE_BIN" ]; then
  echo "오류: Node.js를 찾을 수 없습니다. Homebrew 등으로 Node.js를 먼저 설치해 주세요." >&2
  exit 1
fi

AGY_BIN="${AGY_BIN:-$(find_bin agy "$HOME/.local/bin/agy" /opt/homebrew/bin/agy /usr/local/bin/agy || true)}"
if [ -z "$AGY_BIN" ] || [ ! -x "$AGY_BIN" ]; then
  echo "오류: agy CLI가 설치되어 있지 않습니다." >&2
  echo "Antigravity CLI를 먼저 설치한 뒤 다시 실행해 주세요. (이미 설치했다면 AGY_BIN=/경로/agy ./install.sh 로 지정할 수 있습니다.)" >&2
  exit 1
fi

echo "agy 확인됨: $AGY_BIN"
check_agy_login() {
  "$AGY_BIN" usage >/dev/null 2>&1 || "$AGY_BIN" models >/dev/null 2>&1
}

if ! check_agy_login; then
  echo "agy CLI에 로그인되어 있지 않거나 인증이 만료되었습니다." >&2
  if [ -t 0 ] || [ -e /dev/tty ]; then
    printf "지금 'agy login'을 실행해 로그인할까요? [Y/n] "
    read -r ans </dev/tty || ans="n"
    case "${ans:-Y}" in
      [Yy]*|"") "$AGY_BIN" login </dev/tty ;; 
      *) echo "로그인 후 다시 './install.sh'를 실행해 주세요." >&2; exit 1 ;; 
    esac
    if ! check_agy_login; then
      echo "오류: 로그인 확인에 실패했습니다. 'agy login' 완료 후 다시 실행해 주세요." >&2
      exit 1
    fi
  else
    echo "오류: 터미널에서 'agy login'을 먼저 실행한 뒤 다시 설치해 주세요." >&2
    exit 1
  fi
fi
echo "agy 로그인 확인됨" "($("$AGY_BIN" --version 2>/dev/null || echo unknown))"

UID_NUM="$(id -u)"
case "$CMD" in
  status)
    echo ""
    if launchctl print "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1; then
      CUR_PORT="$(plutil -extract EnvironmentVariables.PORT raw "$PLIST" 2>/dev/null || echo 8317)"
      echo "- 서비스 상태: 실행 중 (${LABEL}, 포트 ${CUR_PORT})"
      if curl -fsS "http://127.0.0.1:${CUR_PORT}/v1/models" >/dev/null 2>&1; then
        echo "- API 응답: 정상 (http://127.0.0.1:${CUR_PORT}/v1/models)"
      else
        echo "- API 응답: 응답 없음"
      fi
    else
      echo "- 서비스 상태: 중지됨"
    fi
    for mfile in "$HOME"/.aside/u/*/models.json; do
      [ -f "$mfile" ] || continue
      "$NODE_BIN" -e '
      const fs = require("node:fs");
      const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const p = d?.providers?.["agy-cli"];
      if (p) console.log(`- 연결된 계정: ${process.argv[1]} (${p.baseUrl}, 모델 ${p.models?.length || 0}개)`);
      ' "$mfile" || true
    done
    exit 0
    ;;
  sync)
    "$NODE_BIN" "$BRIDGE_DIR/select-accounts.mjs" --sync --agy "$AGY_BIN"
    launchctl kickstart -k "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1 || true
    echo "모델 목록 동기화 완료"
    exit 0
    ;;
  update)
    if [ -d "$BRIDGE_DIR/.git" ]; then
      git -C "$BRIDGE_DIR" pull --ff-only
    fi
    exec "$0" install
    ;;
  install) ;;
  *)
    echo "사용법: $0 [install|status|sync|update]" >&2
    exit 1
    ;;
esac

SEL_FILE="$(mktemp)"
MODELS_FILE="$(mktemp)"
trap 'rm -f "$SEL_FILE" "$MODELS_FILE"' EXIT
"$NODE_BIN" "$BRIDGE_DIR/select-accounts.mjs" --agy "$AGY_BIN" --out "$SEL_FILE" --models-out "$MODELS_FILE"
SELECTED_PROFILES="$(cat "$SEL_FILE")"
SELECTED_MODELS="$(cat "$MODELS_FILE")"

# 기존 서비스가 있으면 잠시 내려서 기본 포트(8317) 점유 여부를 정확히 확인합니다.
launchctl bootout "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1 || launchctl unload "$PLIST" >/dev/null 2>&1 || true

PICKED_PORT="$("${NODE_BIN}" -e '
const net = require("node:net");
const want = Number(process.argv[1]);
function tryPort(p) {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.once("error", reject);
    s.listen(p, "127.0.0.1", () => { const port = s.address().port; s.close(() => resolve(port)); });
  });
}
(async () => {
  try { console.log(await tryPort(want)); }
  catch { console.log(await tryPort(0)); }
})();
' "$DEFAULT_PORT")"

mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${BRIDGE_DIR}/server.mjs</string>
  </array>
  <key>WorkingDirectory</key><string>${BRIDGE_DIR}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PORT</key><string>${PICKED_PORT}</string>
    <key>AGY_BIN</key><string>${AGY_BIN}</string>
    <key>PATH</key><string>$(dirname "$AGY_BIN"):$(dirname "$NODE_BIN"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${LOG_FILE}</string>
  <key>StandardErrorPath</key><string>${LOG_FILE}</string>
</dict>
</plist>
EOF

launchctl bootstrap "gui/${UID_NUM}" "$PLIST" >/dev/null 2>&1 || launchctl load -w "$PLIST"

for _ in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS "http://127.0.0.1:${PICKED_PORT}/v1/models" >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

echo ""
echo "설치 완료!"
echo "- 서버 주소: http://127.0.0.1:${PICKED_PORT}/v1"
echo "- 사용 바이너리: node=${NODE_BIN}, agy=${AGY_BIN}"
echo "- 로그 파일: ${LOG_FILE}"

if [ -n "$SELECTED_PROFILES" ]; then
  echo "- Aside 계정 연결:"
  "$NODE_BIN" "$BRIDGE_DIR/select-accounts.mjs" --apply --port "$PICKED_PORT" --profiles "$SELECTED_PROFILES" --models "$SELECTED_MODELS" --agy "$AGY_BIN"
else
  echo ""
  echo "선택된 Aside 계정이 없어 모델 설정은 건너뛰었습니다."
  echo "나중에 설정 > Models > Providers > Add custom provider에서 아래 주소를 등록할 수 있습니다."
  echo "  baseUrl: http://127.0.0.1:${PICKED_PORT}/v1"
fi
