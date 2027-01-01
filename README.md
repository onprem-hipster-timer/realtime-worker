# realtime-worker

타이머 실시간 전달에서 소켓을 backend 밖에서 서빙하는 메시지 서버입니다(`REALTIME_BACKEND=cloudflare`). Cloudflare Worker가 연결을 인증하고, 사용자마다 하나인 Durable Object(`UserHub`, Hibernation)가 소켓을 들고 있다가 backend가 보낸 메시지를 전달합니다.

- 명령·접근 판정·상태는 backend(Python)가 결정합니다. 이 Worker는 인증과 전달, 정해진 시각에 backend를 부르는 일만 합니다.
- **`REALTIME_BACKEND=inprocess`(기본)에서는 소켓 전달에 필요 없습니다.** backend가 프로세스 안의 WebSocket(`/v1/ws/timers`)으로 같은 계약을 제공합니다.
- 알림 깨우기는 선택입니다. 요청이 없을 때 꺼지는 backend를 대신해 Durable Object `Waker`가 다음 알림 시각을 기억하고, 그때 backend의 dispatch를 부릅니다.
- 소유 범위: 이 Worker의 스크립트·route·변수·시크릿은 이 저장소의 배포 워크플로가 wrangler로 올립니다. Terraform(`infra`)은 그 워크플로가 쓰는 Cloudflare 토큰과 backend env를 관리합니다.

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

- 인증: `Authorization: Bearer <JWT>`. 인증 서버가 backend의 클라이언트에 client credentials로 발급한 토큰입니다. wake도 같은 토큰으로 인증합니다.
- 검증: 서명 키, `JWT_ALGORITHMS`, `iss`는 WebSocket 연결과 같고 `exp`가 필수입니다. 토큰이 없거나 Bearer 형식이 아니거나 서명, 발급자, 만료가 맞지 않으면 `401 {"error"}`.
- `aud`에 `BACKEND_JWT_AUDIENCE`가 없거나 `sub`가 `BACKEND_JWT_SUBJECTS`에 없으면 `403 {"error"}`. 회원의 액세스 토큰은 `aud`가 달라 `403`입니다.
- `BACKEND_JWT_AUDIENCE`나 `BACKEND_JWT_SUBJECTS`가 없으면 토큰과 상관없이 `404`입니다.
- 본문: `{"users": ["<sub uuid>", …], "message": {…봉투…}}`. `users`는 1~40명.
- 응답: 형식 오류 `400 {"error"}`, 41명 이상 `413 {"error"}`, 정상 `202 {"accepted": <명수>}`.
- `202`는 접수만 뜻합니다. 전달은 응답 뒤 `waitUntil`로 사용자별 `UserHub.deliver()`가 하고, `message`를 JSON 그대로 보냅니다. 놓친 메시지는 클라이언트가 (재)연결 직후 REST로 다시 맞춥니다.

### 3. 알림 깨우기 — `POST /realtime/wake` (backend → Worker)

- 인증은 push와 같습니다.
- 본문: `{"due_at": "<UTC ISO 8601>"}`. 늦어도 이 시각에는 dispatch를 불러 달라는 뜻입니다. 시간대 표시가 없으면 UTC로 읽고, 지난 시각은 지금으로 봅니다.

| 응답 | 경우 |
| --- | --- |
| `204` | 접수. 잡아 둔 시각보다 이를 때만 시각이 바뀐다 |
| `400 {"error"}` | 본문이 JSON이 아니거나 `due_at`을 읽을 수 없다 |
| `401 {"error"}` | 토큰이 없거나 Bearer 형식이 아니거나 서명, 발급자, 만료가 맞지 않는다 |
| `403 {"error"}` | `aud`나 `sub`가 맞지 않는다 |
| `404` | 깨우기 설정이 하나라도 없다 |

### 4. dispatch — `POST <DISPATCH_URL>` (Worker → backend)

- 본문 없이 `Authorization: Bearer <JWT>`로 부릅니다. 토큰은 `<JWT_ISSUER>.well-known/openid-configuration`의 `token_endpoint`에서 client credentials(`client_secret_post`, `audience`는 `DISPATCH_AUDIENCE`)로 받고, 만료 30초 전까지 메모리에 두고 다시 씁니다. dispatch가 `401`로 답하면 버리고 다음 시도에서 새로 받습니다.
- backend의 응답: 2xx와 `{"sent": 1, "skipped": 0, "failed": 0, "next_due_at": "<UTC ISO 8601 또는 null>"}`. `next_due_at`이 있으면 wake와 같은 규칙으로 다음 시각을 잡습니다.
- `Waker`는 전체에 하나이고 시각 하나만 압니다. 무엇을 누구에게 보낼지는 backend가 정하므로 취소는 알리지 않아도 됩니다. 보낼 것이 없는 dispatch는 세기만 0입니다.
- discovery와 토큰 요청은 5초, dispatch는 60초 안에 끝나야 하고, 세 요청 모두 리다이렉트를 따라가지 않습니다.
- 토큰을 받지 못하거나, 기한이 지나거나, 응답이 2xx가 아니거나(3xx 포함), 형식이 다르면 알람이 실패합니다. 런타임이 2초부터 간격을 늘려 최대 6번 다시 부릅니다. 실패한 dispatch 도중에 wake가 새 시각을 잡으면 재시도 대신 그 시각에 부릅니다.
- 크론이 5분마다 잡힌 시각과 상관없이 dispatch를 부릅니다. 놓친 wake와 재시도를 다 쓴 알람을 메웁니다.
- 같은 알림 시각에 dispatch가 두 번 이상 올 수 있습니다.

### 5. 설정

| 이름 | 종류 | 설명 |
| --- | --- | --- |
| `JWKS_URL` | var | 인증 서버의 `<issuer>.well-known/jwks.json` |
| `JWT_ISSUER` | var | 인증 서버의 issuer(공개 주소 뒤에 `/`를 붙인 값) |
| `JWT_AUDIENCE` | var | 액세스 토큰의 `aud` |
| `JWT_ALGORITHMS` | var | 받는 서명 알고리즘(쉼표 구분). `RS256`, `ES256`, `ML-DSA-44`, `ML-DSA-65`, `ML-DSA-87` 중에서 고르고, 없으면 `RS256,ES256` |
| `BACKEND_JWT_AUDIENCE` | var | push와 wake 토큰의 `aud`. `JWT_AUDIENCE`, `DISPATCH_AUDIENCE`와 다른 값 |
| `BACKEND_JWT_SUBJECTS` | var | push와 wake를 부를 수 있는 클라이언트의 `sub`(쉼표 구분) |
| `DISPATCH_URL` | var, 깨우기 | backend의 dispatch 주소 |
| `DISPATCH_AUDIENCE` | var, 깨우기 | dispatch 토큰을 요청할 `audience` |
| `DISPATCH_CLIENT_ID` | var, 깨우기 | dispatch 토큰을 받는 이 Worker의 클라이언트 id |
| `DISPATCH_CLIENT_SECRET` | secret, 깨우기 | 그 클라이언트의 비밀 값 |
| route | 배포 명령 | `<api_host>/realtime/*`. 같은 호스트의 custom domain보다 route가 우선하므로 이 경로만 이 Worker로 온다 |

push는 `BACKEND_JWT_*` 두 개가 있으면 켜진다. 깨우기는 `BACKEND_JWT_*`와 `DISPATCH_*` 여섯 개가 모두 있어야 켜진다. 하나라도 없으면 `/realtime/wake`는 `404`이고 알람과 크론은 아무것도 하지 않는다.

`wrangler.jsonc`에는 코드 구조(DO 바인딩, `exports`, 크론, 로그 저장, compatibility date와 flag)만 있다. 호스트에 따라 달라지는 값은 저장소에 두지 않는다.

`JWT_ALGORITHMS`에 모르는 이름이 있거나 목록이 비어 있으면 모든 연결을 `1008`로 닫고 push와 wake는 `401`로 답하며 `jwt_algorithms_invalid` 로그를 남긴다.

ML-DSA 검증은 [양자내성](#양자내성)에 있다.

## 양자내성

- 연결 토큰의 서명은 `JWT_ALGORITHMS`에 `ML-DSA-44`, `ML-DSA-65`, `ML-DSA-87`을 넣으면 ML-DSA로도 검증합니다.
- JWKS의 ML-DSA 키는 `kty`가 `AKP`이고 `alg`가 있어야 쓰입니다. 한 JWKS에 RSA, EC 키와 함께 있어도 됩니다.
- ML-DSA-44로 서명한 토큰은 약 3.8 KB, ML-DSA-65는 약 5 KB이며 `Sec-WebSocket-Protocol` 헤더에 실립니다.
- 서명을 RS256에서 ML-DSA로 바꿀 때는 `JWT_ALGORITHMS`에 둘을 함께 넣고(`RS256,ML-DSA-44`), 인증 서버가 ML-DSA로 서명하게 한 뒤, RS256 토큰이 모두 만료되면 `RS256`을 뺍니다.
- `JWT_ALGORITHMS`에 남긴 고전 알고리즘으로 서명한 토큰은 계속 받습니다.
- push와 wake의 토큰도 같은 `JWT_ALGORITHMS`로 검증합니다. 목록에 ML-DSA가 있으면 ML-DSA로 서명한 토큰을 받습니다.
- dispatch 토큰의 서명 알고리즘은 발급하는 인증 서버가 정합니다. 이 Worker는 받은 토큰을 그대로 싣고, 검증은 backend가 합니다.
- 이 Worker가 밖으로 보내는 요청(JWKS, discovery, 토큰, dispatch)의 TLS 키 교환은 이 코드가 아니라 Cloudflare와 받는 서버가 정합니다. Cloudflare는 TLS 1.3에서 X25519MLKEM768을 지원하고, 어떤 그룹을 제안할지는 [존의 키 교환 설정](https://developers.cloudflare.com/ssl/origin-configuration/automatic-key-exchange/)을 따릅니다.
- Workers 런타임의 ML-DSA는 `wrangler.jsonc`의 compatibility flag `webcrypto_modern_algorithms`로 켭니다. 이 flag 항목은 런타임이 ML-DSA를 기본으로 켜면 `wrangler.jsonc`에서 빠집니다.

## 로컬 실행

```bash
npm ci
npx wrangler types          # worker-configuration.d.ts 생성 (커밋하지 않음)
npx wrangler dev --var JWKS_URL:https://auth.example.com/.well-known/jwks.json \
  --var JWT_ISSUER:https://auth.example.com/ --var JWT_AUDIENCE:<aud> \
  --var BACKEND_JWT_AUDIENCE:<push와 wake 토큰의 aud> --var BACKEND_JWT_SUBJECTS:<backend 클라이언트 id>
```

검사: `npm run check` (typecheck → vitest).

## 배포

`main`에 push되면 `.github/workflows/deploy.yml`이 `npm run check` 뒤 `wrangler deploy`로 올립니다. 호스트마다 다른 값은 저장소에 없고 배포 환경이 줍니다.

| 저장소 변수 | 값 |
| --- | --- |
| `API_HOST` | api 호스트(예: `api.example.com`). route `API_HOST/realtime/*`와 `JWT_AUDIENCE`가 여기서 나온다 |
| `AUTH_HOST` | 인증 서버 호스트(예: `auth.example.com`). `JWKS_URL`·`JWT_ISSUER`가 여기서 나온다 |
| `JWT_ALGORITHMS` | 선택. 있으면 같은 이름의 Worker 변수로 넘긴다(예: `RS256,ML-DSA-44`). 없으면 Worker 기본값을 쓴다 |
| `BACKEND_JWT_AUDIENCE`, `BACKEND_JWT_SUBJECTS` | 같은 이름의 Worker 변수로 넘긴다. 없어도 배포되지만 push와 wake가 `404`다 |
| `DISPATCH_URL`, `DISPATCH_AUDIENCE`, `DISPATCH_CLIENT_ID` | 선택. 있으면 같은 이름의 Worker 변수로 넘긴다. 알림 깨우기를 쓸 때 모두 넣는다 |
| `CLOUDFLARE_ACCOUNT_ID` | Worker를 올릴 Cloudflare 계정 |
| `GCP_PROJECT_ID`, `GCP_DEPLOY_WIF_PROVIDER`, `GCP_DEPLOYER_SA` | Secret Manager에서 비밀 값을 받기 위한 Workload Identity Federation(infra README "CI 배포") |

비밀 값은 GitHub에 저장하지 않습니다. 워크플로가 WIF로 로그인해 Secret Manager에서 받습니다.

- `realtime-deploy-token`: Cloudflare API 토큰. Workers Scripts 쓰기·Account Settings 읽기(계정), Zone 읽기·Workers Routes 쓰기(존)만 있으면 됩니다. 대시보드에서 만들어 넣습니다.
- `realtime-dispatch-client-secret`: `DISPATCH_CLIENT_ID`가 있을 때만 읽습니다. 인증 서버에 등록한 dispatch 클라이언트의 비밀 값이고, 배포 뒤 `DISPATCH_CLIENT_SECRET`으로 넣습니다.

GCP를 쓰지 않는 배포는 워크플로의 시크릿을 읽는 단계("Read deploy secrets", "Read dispatch client secret")만 자기 시크릿 저장소(또는 GitHub 시크릿)로 바꿉니다. 뒤 단계는 환경 변수 `CLOUDFLARE_API_TOKEN`과 `DISPATCH_CLIENT_SECRET`만 봅니다.

인증 서버에는 `client_credentials`만 쓰는 클라이언트를 등록합니다.

- backend의 클라이언트(push와 wake): `BACKEND_JWT_AUDIENCE`만 요청할 수 있게 하고, 그 id를 `BACKEND_JWT_SUBJECTS`에 넣습니다.
- 이 Worker의 클라이언트(알림 깨우기를 쓸 때): `DISPATCH_AUDIENCE`만 요청할 수 있게 하고, 인증 방식은 `client_secret_post`로 둡니다.

깨우기가 멈춰도 backend에는 오류가 남지 않습니다. 알람과 크론이 돌았는지는 Workers 로그(`wrangler.jsonc`의 `observability`)에서 봅니다. 성공한 dispatch는 `waker_dispatched`와 보낸 수를 남기고, 실패한 알람은 예외로 남습니다.

JWKS 키 회전: jose는 JWKS를 isolate마다 10분 캐시하고, 모르는 `kid`를 만나면 다시 받습니다. 다만 마지막으로 받은 지 30초 안이면 다시 받지 않고 `1008`로 닫습니다(클라이언트는 1008에서 재연결을 멈춥니다). 그래서 새 키는 서명에 쓰기 **전에** JWKS에 게시해 두고, 옛 키는 그 키로 서명한 토큰이 만료될 때까지 남겨 둡니다.

### `PUSH_SECRET`을 쓰던 배포의 업그레이드

push는 `PUSH_SECRET`을 받지 않습니다. 이 버전의 Worker와 토큰을 싣는 backend를 함께 올립니다. 둘 중 하나만 올라간 동안의 push는 거절되고, 그동안 놓친 메시지는 클라이언트가 다음 (재)연결 때 REST로 맞춥니다.

1. 인증 서버에 backend의 클라이언트를 등록합니다.
2. 저장소 변수 `BACKEND_JWT_AUDIENCE`와 `BACKEND_JWT_SUBJECTS`를 넣고 배포합니다.
3. 배포는 이미 올라간 시크릿을 지우지 않으므로 `npx wrangler secret delete PUSH_SECRET`으로 지우고, 시크릿 저장소의 `realtime-push-secret`도 지웁니다.

## 의존성

- 런타임 의존성은 `jose`(JWT 검증), `hono`(라우터), `zod`(요청 본문과 깨우기 응답) 세 개다. 버전은 exact pin이고 설치는 `npm ci`만 쓴다.
- zod는 `import * as z from "zod"`로 가져온다. `import { z } from "zod"`는 로케일 전체가 번들에 들어간다.
- `npm ci`는 `node-domexception@1.0.0`의 폐기 경고를 한 줄 낸다. wrangler가 쓰는 Cloudflare SDK(`cloudflare` 5.x → `formdata-node` 4.x)가 가져오는 패키지라 이 저장소에서는 없앨 수 없고, wrangler가 이 SDK를 올리면 사라진다.
