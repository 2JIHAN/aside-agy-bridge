# aside-agy-bridge

로컬에 OpenAI 호환 API 서버를 띄워 Aside에서 `agy` CLI(Antigravity 구독) 모델을 사용할 수 있게 해 주는 브리지입니다.

## 사전 준비

- macOS
- Node.js 18 이상
- `agy` CLI 설치 및 Antigravity 계정 로그인 완료
- Aside 브라우저

## 설치

```bash
chmod +x install.sh uninstall.sh
./install.sh
```

설치 스크립트는 다음 작업을 순서대로 수행합니다.

| 단계 | 동작 |
| :--- | :--- |
| 1. 환경 확인 | `node`와 `agy` 설치 여부 및 `agy` 로그인 상태(`agy usage`/`models`)를 확인합니다. |
| 2. 계정·모델 선택 | 터미널 체크박스 UI에서 연결할 Aside 계정(`u/0`, `u/1` 등)과 등록할 `agy` 모델(`orchestrator` 제외)을 다중 선택합니다. |
| 3. 포트 결정 | 기본 포트(`8317`)가 비어 있으면 사용하고, 이미 사용 중이면 빈 포트를 찾아 고정합니다. |
| 4. 상시 실행·연결 | `LaunchAgent`를 등록·시작하고, 선택한 계정의 `models.json`에 `agy-cli`를 반영합니다. |

원하는 포트, 계정, 모델을 비대화형으로 지정하려면 `PORT=8400 ASIDE_PROFILES=0,1 ASIDE_MODELS=gemini-4-neon,gemini-4-hydrogen ./install.sh`처럼 실행할 수 있습니다.

## 동작 구조

- `server.mjs`: Aside의 `/v1/chat/completions` 요청을 `agy --input-format stream-json --output-format stream-json` 입출력으로 변환합니다. 첨부 이미지(`work/imgs/`)는 24시간이 지나면 자동 삭제됩니다.
- `gate.mjs`: `agy`의 `PreToolUse` 훅으로 동작하며, 첨부 이미지 읽기와 이미지 생성을 제외한 자체 도구를 차단해 파일·터미널·네트워크 작업을 Aside 권한 체계 안에 둡니다.

## 상태 확인·동기화·업데이트

```bash
./install.sh status   # 서비스, 포트, agy 버전·로그인, 연결된 계정 확인
./install.sh sync     # 최신 agy models 기준으로 연결된 계정의 models.json 동기화
./install.sh update   # 최신 코드 pull 후 재설치
```

## 제거

```bash
./uninstall.sh
```

## 로그 위치

- 브리지 서버 로그: `~/Library/Logs/aside-agy-bridge.log`
- 자체 도구 차단 로그: `./gate.log`
