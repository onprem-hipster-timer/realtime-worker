// 배포 환경이 넣는 값(deploy.yml의 --var와 wrangler secret put). wrangler.jsonc에 없으므로
// `wrangler types`가 만들지 않는다. 전역 Env(hono Bindings)와 cloudflare:workers의 env 양쪽에 붙인다.
interface DeployEnv extends Partial<WakeEnv> {
  JWKS_URL: string;
  JWT_ISSUER: string;
  JWT_AUDIENCE: string;
  JWT_ALGORITHMS?: string;
  PUSH_SECRET: string;
}

// backend가 부르는 요청의 토큰 검증 설정.
interface BackendEnv {
  BACKEND_JWT_AUDIENCE: string;
  BACKEND_JWT_SUBJECTS: string;
}

// 알림 깨우기(Waker) 설정. 하나라도 없으면 깨우기를 쓰지 않는다.
interface WakeEnv extends BackendEnv {
  DISPATCH_URL: string;
  DISPATCH_AUDIENCE: string;
  DISPATCH_CLIENT_ID: string;
  DISPATCH_CLIENT_SECRET: string;
}

interface Env extends DeployEnv {}

declare namespace Cloudflare {
  interface Env extends DeployEnv {}
}
