# realtime-worker

타이머 실시간 전달에서 소켓을 backend 밖에서 서빙하는 메시지 서버입니다(`REALTIME_BACKEND=cloudflare`). Cloudflare Worker가 연결을 인증하고, 사용자마다 하나인 Durable Object(`UserHub`, Hibernation)가 소켓을 들고 있다가 backend가 보낸 메시지를 전달합니다.

- 명령·접근 판정·상태는 backend(Python)가 결정합니다. 이 Worker는 인증과 전달만 합니다.
- **`REALTIME_BACKEND=inprocess`(기본)에서는 필요 없습니다.** backend가 프로세스 안의 WebSocket(`/v1/ws/timers`)으로 같은 계약을 제공합니다.
- 소유 범위: 이 Worker의 스크립트·route·변수·시크릿은 이 저장소의 배포 워크플로가 wrangler로 올립니다. Terraform(`infra`)은 그 워크플로가 쓰는 Cloudflare 토큰, backend와 공유하는 `realtime-push-secret`, backend env를 관리합니다.

## 계약

### 1. WebSocket 연결 — `GET /realtime/ws`

- 인증: `Sec-WebSocket-Protocol: authorization.bearer.<액세스 토큰>`. 다른 서브프로토콜과 함께 보내도 됩니다.
- 액세스 토큰은 [인증 서버](https://onprem-hipster-timer.github.io/auth/integrate/server/)가 발급한 JWT입니다.
- 검증: `JWKS_URL`의 키로 `JWT_ALGORITHMS`에 있는 알고리즘(기본 `RS256`, `ES256`), `iss = JWT_ISSUER`, `aud = JWT_AUDIENCE`, `sub`·`exp` 필수. JWT는 연결할 때만 검증합니다.
- 성공: `101`, `Sec-WebSocket-Protocol`에 요청한 `authorization.bearer.<jwt>` 항목을 한 번 그대로 돌려줍니다. 첫 메시지는 `connected`입니다.
  ```json
  {"id": "<uuid>", "type": "connected", "from_user": null, "timestamp": "<ISO 8601>", "payload": {}}
  ```
- 실패: 핸드셰이크는 `101`로 받고 곧바로 `1008 unauthorized`로 닫습니다(브라우저가 닫힘 코드를 볼 수 있게).
- 클라이언트 → 서버는 문자열 `ping`뿐이고 서버는 `pong`으로 답합니다. 그 외 메시지는 무시합니다.
- 소켓 수명은 24시간입니다. 지난 소켓은 다음 전달 때 `4000 reconnect`로 닫으므로 클라이언트는 바로 다시 연결합니다.
- 쿼리 문자열(`?_pk=` 등)은 Durable Object로 넘기지 않습니다. `Upgrade: websocket`이 없으면 `426`, 그 외 경로는 `404`입니다.

### 2. push — `POST /realtime/push` (backend → Worker)

- `Authorization: Bearer <PUSH_SECRET>` (hono `bearerAuth`, 상수 시간 비교). 없거나 틀리면 `401`, Bearer 형식이 아니면 `400`.
- 본문: `{"users": ["<sub uuid>", …], "message": {…봉투…}}`. `users`는 1~40명.
- 응답: 형식 오류 `400 {"error"}`, 41명 이상 `413 {"error"}`, 정상 `202 {"accepted": <명수>}`.
- `202`는 접수만 뜻합니다. 전달은 응답 뒤 `waitUntil`로 사용자별 `UserHub.deliver()`가 하고, `message`를 JSON 그대로 보냅니다. 놓친 메시지는 클라이언트가 (재)연결 직후 REST로 다시 맞춥니다.

### 3. 설정

| 이름 | 종류 | 설명 |
| --- | --- | --- |
| `JWKS_URL` | var | 인증 서버의 `<issuer>.well-known/jwks.json` |
| `JWT_ISSUER` | var | 인증 서버의 issuer(공개 주소 뒤에 `/`를 붙인 값) |
| `JWT_AUDIENCE` | var | 액세스 토큰의 `aud` |
| `JWT_ALGORITHMS` | var | 받는 서명 알고리즘(쉼표 구분). `RS256`, `ES256`, `ML-DSA-44`, `ML-DSA-65`, `ML-DSA-87` 중에서 고르고, 없으면 `RS256,ES256` |
| `PUSH_SECRET` | secret | backend `REALTIME_PUSH_SECRET`과 같은 값 |
| route | 배포 명령 | `<api_host>/realtime/*`. 같은 호스트의 custom domain보다 route가 우선하므로 이 경로만 이 Worker로 온다 |

`wrangler.jsonc`에는 코드 구조(DO 바인딩, `exports`, compatibility date와 flag)만 있다. 호스트에 따라 달라지는 값은 저장소에 두지 않는다.

`JWT_ALGORITHMS`에 모르는 이름이 있거나 목록이 비어 있으면 모든 연결을 `1008`로 닫고 `jwt_algorithms_invalid` 로그를 남긴다.

ML-DSA 검증은 [양자내성](#양자내성)에 있다.

## 양자내성

- 연결 토큰의 서명은 `JWT_ALGORITHMS`에 `ML-DSA-44`, `ML-DSA-65`, `ML-DSA-87`을 넣으면 ML-DSA로도 검증합니다.
- JWKS의 ML-DSA 키는 `kty`가 `AKP`이고 `alg`가 있어야 쓰입니다. 한 JWKS에 RSA, EC 키와 함께 있어도 됩니다.
- ML-DSA-44로 서명한 토큰은 약 3.8 KB, ML-DSA-65는 약 5 KB이며 `Sec-WebSocket-Protocol` 헤더에 실립니다.
- 서명을 RS256에서 ML-DSA로 바꿀 때는 `JWT_ALGORITHMS`에 둘을 함께 넣고(`RS256,ML-DSA-44`), 인증 서버가 ML-DSA로 서명하게 한 뒤, RS256 토큰이 모두 만료되면 `RS256`을 뺍니다.
- `JWT_ALGORITHMS`에 남긴 고전 알고리즘으로 서명한 토큰은 계속 받습니다.
- Workers 런타임의 ML-DSA는 `wrangler.jsonc`의 compatibility flag `webcrypto_modern_algorithms`로 켭니다. 이 flag 항목은 런타임이 ML-DSA를 기본으로 켜면 `wrangler.jsonc`에서 빠집니다.

## 로컬 실행

```bash
npm ci
npx wrangler types          # worker-configuration.d.ts 생성 (커밋하지 않음)
echo 'PUSH_SECRET=dev-secret' > .dev.vars
npx wrangler dev --var JWKS_URL:https://auth.example.com/.well-known/jwks.json \
  --var JWT_ISSUER:https://auth.example.com/ --var JWT_AUDIENCE:<aud>
```

검사: `npm run check` (typecheck → vitest).

## 배포

`main`에 push되면 `.github/workflows/deploy.yml`이 `npm run check` 뒤 `wrangler deploy`로 올립니다. 호스트마다 다른 값은 저장소에 없고 배포 환경이 줍니다.

| 저장소 변수 | 값 |
| --- | --- |
| `API_HOST` | api 호스트(예: `api.example.com`). route `API_HOST/realtime/*`와 `JWT_AUDIENCE`가 여기서 나온다 |
| `AUTH_HOST` | 인증 서버 호스트(예: `auth.example.com`). `JWKS_URL`·`JWT_ISSUER`가 여기서 나온다 |
| `JWT_ALGORITHMS` | 선택. 있으면 같은 이름의 Worker 변수로 넘긴다(예: `RS256,ML-DSA-44`). 없으면 Worker 기본값을 쓴다 |
| `CLOUDFLARE_ACCOUNT_ID` | Worker를 올릴 Cloudflare 계정 |
| `GCP_PROJECT_ID`, `GCP_DEPLOY_WIF_PROVIDER`, `GCP_DEPLOYER_SA` | Secret Manager에서 비밀 값을 받기 위한 Workload Identity Federation(infra README "CI 배포") |

비밀 값 두 개는 GitHub에 저장하지 않습니다. 워크플로가 WIF로 로그인해 Secret Manager에서 받습니다.

- `realtime-deploy-token`: Cloudflare API 토큰. Workers Scripts 쓰기·Account Settings 읽기(계정), Zone 읽기·Workers Routes 쓰기(존)만 있으면 됩니다. 대시보드에서 만들어 넣습니다.
- `realtime-push-secret`: backend의 `REALTIME_PUSH_SECRET`과 같은 값. 배포 뒤 `wrangler secret put PUSH_SECRET`으로 넣습니다. 없으면 모든 push가 `401`입니다.

GCP를 쓰지 않는 배포는 워크플로의 "Read deploy secrets" 단계만 자기 시크릿 저장소(또는 GitHub 시크릿)로 바꿉니다. 뒤 단계는 환경 변수 `CLOUDFLARE_API_TOKEN`과 `PUSH_SECRET`만 봅니다.

JWKS 키 회전: jose는 JWKS를 isolate마다 10분 캐시하고, 모르는 `kid`를 만나면 다시 받습니다. 다만 마지막으로 받은 지 30초 안이면 다시 받지 않고 `1008`로 닫습니다(클라이언트는 1008에서 재연결을 멈춥니다). 그래서 새 키는 서명에 쓰기 **전에** JWKS에 게시해 두고, 옛 키는 그 키로 서명한 토큰이 만료될 때까지 남겨 둡니다.

## 의존성

- 런타임 의존성은 `jose`(JWT 검증), `hono`(라우터, `hono/bearer-auth`), `zod`(push 본문) 세 개다. 버전은 exact pin이고 설치는 `npm ci`만 쓴다.
- zod는 `import * as z from "zod"`로 가져온다. `import { z } from "zod"`는 로케일 전체가 번들에 들어간다.
- `npm ci`는 `node-domexception@1.0.0`의 폐기 경고를 한 줄 낸다. wrangler가 쓰는 Cloudflare SDK(`cloudflare` 5.x → `formdata-node` 4.x)가 가져오는 패키지라 이 저장소에서는 없앨 수 없고, wrangler가 이 SDK를 올리면 사라진다.
