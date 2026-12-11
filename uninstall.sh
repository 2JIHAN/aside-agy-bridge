#!/usr/bin/env bash
set -euo pipefail

LABEL="local.aside.agy-bridge"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
UID_NUM="$(id -u)"

launchctl bootout "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1 || launchctl unload "$PLIST" >/dev/null 2>&1 || true
rm -f "$PLIST"

echo "제거 완료: ${LABEL} 백그라운드 서비스를 중지하고 등록을 삭제했습니다."
echo "Aside 설정 > Models > Providers에서 Agy Cli 항목도 필요시 삭제해 주세요."
