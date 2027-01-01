import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey, type JWK } from "jose";
import { expect, vi } from "vitest";
import worker from "../src/index";

export type SigningKey = { kid: string; alg: string; privateKey: CryptoKey };

// 테스트가 JWKS_URL로 서빙하는 키 목록. 앞에 넣을수록 새 키(회전).
export const jwks: { keys: JWK[] } = { keys: [] };

export async function addSigningKey(kid: string, alg = "ES256"): Promise<SigningKey> {
  const { publicKey, privateKey } = await generateKeyPair(alg);
  jwks.keys.unshift({ ...(await exportJWK(publicKey)), kid, alg, use: "sig" });
  return { kid, alg, privateKey };
}

// Worker·DO는 테스트와 같은 isolate에서 돌므로 전역 fetch를 바꾸면 jose의 JWKS 요청도 여기로 온다.
export function serveJwks() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== env.JWKS_URL) throw new Error(`unexpected fetch: ${url}`);
    return Response.json(jwks);
  });
}

export const DISPATCHED = { sent: 1, skipped: 0, failed: 0, next_due_at: null as string | null };

// 발급자(JWKS, discovery, 토큰)와 backend dispatch를 함께 흉내 낸다. 응답은 테스트가 바꾼다.
export function serveWake() {
  const served = {
    tokenRequests: [] as URLSearchParams[],
    dispatches: [] as Request[],
    discovery: (): Response | Promise<Response> =>
      Response.json({ token_endpoint: "https://auth.test/token-from-discovery" }),
    token: (): Response | Promise<Response> =>
      Response.json({ access_token: `token-${served.tokenRequests.length}`, expires_in: 600 }),
    dispatch: (): Response | Promise<Response> => Response.json(DISPATCHED),
  };
  const respond = async (request: Request): Promise<Response> => {
    switch (request.url) {
      case env.JWKS_URL:
        return Response.json(jwks);
      case "https://auth.test/.well-known/openid-configuration":
        return served.discovery();
      case "https://auth.test/token-from-discovery":
        expect(request.method).toBe("POST");
        served.tokenRequests.push(new URLSearchParams(await request.text()));
        return served.token();
      case env.DISPATCH_URL:
        served.dispatches.push(request);
        return served.dispatch();
      default:
        throw new Error(`unexpected fetch: ${request.url}`);
    }
  };
  // 실제 fetch처럼 redirect가 "follow"(기본값)면 Location으로 다시 요청한다.
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const response = await respond(request);
    const location = response.headers.get("Location");
    return location && request.redirect === "follow" ? fetch(location) : response;
  });
  return served;
}

export function signToken(
  key: SigningKey,
  claims: { sub?: string; iss?: string; aud?: string; exp?: number | string } = {},
) {
  const jwt = new SignJWT({})
    .setProtectedHeader({ alg: key.alg, kid: key.kid })
    .setIssuedAt()
    .setIssuer(claims.iss ?? env.JWT_ISSUER)
    .setAudience(claims.aud ?? env.JWT_AUDIENCE)
    .setExpirationTime(claims.exp ?? "10m");
  if (claims.sub) jwt.setSubject(claims.sub);
  return jwt.sign(key.privateKey);
}

export type Client = {
  res: Response;
  ws: WebSocket;
  next(): Promise<string>;
  closed: Promise<CloseEvent>;
};

// vars를 주면 그 값을 덮어쓴 env로 Worker를 직접 부른다(JWT_ALGORITHMS 등).
export async function connect(
  protocol?: string,
  path = "/realtime/ws",
  vars?: Partial<Env>,
): Promise<Client> {
  const headers: Record<string, string> = { Upgrade: "websocket" };
  if (protocol) headers["Sec-WebSocket-Protocol"] = protocol;
  const url = `https://api.test${path}`;
  const res = vars
    ? await worker.fetch(new Request(url, { headers }), { ...env, ...vars }, createExecutionContext())
    : await exports.default.fetch(url, { headers });
  const ws = res.webSocket;
  if (!ws) throw new Error(`no websocket (status ${res.status})`);

  const queue: string[] = [];
  const waiters: ((m: string) => void)[] = [];
  ws.addEventListener("message", (e) => {
    const data = e.data as string;
    const waiter = waiters.shift();
    if (waiter) waiter(data);
    else queue.push(data);
  });
  const closed = new Promise<CloseEvent>((resolve) => ws.addEventListener("close", resolve));
  ws.accept();
  return {
    res,
    ws,
    next: () =>
      queue.length > 0
        ? Promise.resolve(queue.shift()!)
        : new Promise<string>((resolve) => waiters.push(resolve)),
    closed,
  };
}

// vitest.config.ts의 BACKEND_JWT_AUDIENCE, BACKEND_JWT_SUBJECTS에 맞는 토큰.
export function backendToken(key: SigningKey, claims: Parameters<typeof signToken>[1] = {}) {
  return signToken(key, { aud: "test-from-backend", sub: "backend", ...claims });
}

// backend가 Worker를 부르는 요청. vars를 주면 그 값을 덮어쓴 env로 부른다.
export function postFromBackend(
  path: string,
  authorization: string | undefined,
  body: unknown,
  vars: Partial<Env> = {},
) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (authorization !== undefined) headers.Authorization = authorization;
  const request = new Request(`https://api.test${path}`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return worker.fetch(request, { ...env, ...vars }, createExecutionContext());
}
