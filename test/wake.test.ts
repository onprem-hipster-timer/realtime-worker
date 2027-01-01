import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SignJWT, generateKeyPair } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { addSigningKey, serveWake, signToken, type SigningKey } from "./helpers";

const AUD = "test-from-backend";
const SUB = "backend";
const DUE = "2099-01-02T03:04:05Z";

let served: ReturnType<typeof serveWake>;
let key: SigningKey;
let es384Key: SigningKey;
let mldsaKey: SigningKey;

beforeAll(async () => {
  key = await addSigningKey("k1");
  es384Key = await addSigningKey("es384", "ES384");
  mldsaKey = await addSigningKey("pq1", "ML-DSA-65");
});

beforeEach(async () => {
  served = serveWake();
  await runInDurableObject(env.WAKER.getByName("waker"), (_, state) => state.storage.deleteAlarm());
});

function alarm() {
  return runInDurableObject(env.WAKER.getByName("waker"), (_, state) => state.storage.getAlarm());
}

function token(claims: Parameters<typeof signToken>[1] = {}, signer = key) {
  return signToken(signer, { aud: AUD, sub: SUB, ...claims });
}

async function wake(
  authorization: string | undefined,
  body: unknown = { due_at: DUE },
  vars: Partial<Env> = {},
) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (authorization !== undefined) headers.Authorization = authorization;
  const request = new Request("https://api.test/realtime/wake", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return worker.fetch(request, { ...env, ...vars }, createExecutionContext());
}

describe("POST /realtime/wake", () => {
  it.each(["2099-01-02T03:04:05Z", "2099-01-02T03:04:05", "2099-01-02T03:04:05.000000+00:00"])(
    "due_at이 %s이면 204로 답하고 그 UTC 시각으로 알람을 잡는다",
    async (due_at) => {
      const res = await wake(`Bearer ${await token()}`, { due_at });
      expect(res.status).toBe(204);
      expect(await alarm()).toBe(Date.UTC(2099, 0, 2, 3, 4, 5));
    },
  );

  it("due_at이 지난 시각이면 204로 답하고 바로 dispatch를 부른다", async () => {
    const res = await wake(`Bearer ${await token()}`, { due_at: "2020-01-01T00:00:00Z" });
    expect(res.status).toBe(204);
    await vi.waitFor(() => expect(served.dispatches).toHaveLength(1));
  });

  it("BACKEND_JWT_SUBJECTS에 쉼표로 적은 다른 sub도 받는다", async () => {
    expect((await wake(`Bearer ${await token({ sub: "other-backend" })}`)).status).toBe(204);
  });

  it.each([
    ["Authorization 없음", async () => undefined],
    ["Bearer가 아님", async () => `Basic ${await token()}`],
    ["토큰이 비어 있음", async () => "Bearer "],
    ["JWT 형식이 아님", async () => "Bearer not-a-jwt"],
    ["만료", async () => `Bearer ${await token({ exp: Math.floor(Date.now() / 1000) - 60 })}`],
    ["iss 불일치", async () => `Bearer ${await token({ iss: "https://other.test/" })}`],
    ["JWKS에 없는 키로 서명", async () => {
      const { privateKey } = await generateKeyPair("ES256");
      return `Bearer ${await token({}, { ...key, privateKey })}`;
    }],
    ["JWKS에 있지만 받지 않는 알고리즘", async () => `Bearer ${await token({}, es384Key)}`],
    ["exp 없음", async () => {
      const jwt = await new SignJWT({})
        .setProtectedHeader({ alg: key.alg, kid: key.kid })
        .setIssuer(env.JWT_ISSUER)
        .setAudience(AUD)
        .setSubject(SUB)
        .sign(key.privateKey);
      return `Bearer ${jwt}`;
    }],
  ])("토큰이 맞지 않으면(%s) 401이고 알람을 잡지 않는다", async (_, authorization) => {
    expect((await wake(await authorization())).status).toBe(401);
    expect(await alarm()).toBeNull();
  });

  it("JWT_ALGORITHMS에 없는 알고리즘으로 서명한 토큰이면 401", async () => {
    const authorization = `Bearer ${await token()}`;
    const res = await wake(authorization, undefined, { JWT_ALGORITHMS: "RS256" });
    expect(res.status).toBe(401);
  });

  it.each([
    ["목록에 ML-DSA-65가 있으면 204", "RS256,ML-DSA-65", 204],
    ["목록에 다른 ML-DSA만 있으면 401", "RS256,ML-DSA-44", 401],
    ["값이 없으면 401", undefined, 401],
  ])("ML-DSA-65로 서명한 토큰은 JWT_ALGORITHMS의 %s", async (_, algorithms, status) => {
    const authorization = `Bearer ${await token({}, mldsaKey)}`;
    const res = await wake(authorization, undefined, { JWT_ALGORITHMS: algorithms });
    expect(res.status).toBe(status);
  });

  it.each([
    ["회원 액세스 토큰의 aud", { aud: "https://api.test" }],
    ["dispatch용 aud", { aud: "test-dispatch" }],
    ["허용하지 않은 sub", { sub: crypto.randomUUID() }],
    ["sub 없음", { sub: undefined }],
  ])("서명은 맞지만 대상이나 주체가 다르면(%s) 403이고 알람을 잡지 않는다", async (_, claims) => {
    expect((await wake(`Bearer ${await token(claims)}`)).status).toBe(403);
    expect(await alarm()).toBeNull();
  });

  it.each([
    ["JSON이 아님", "{"],
    ["due_at 없음", {}],
    ["due_at이 null", { due_at: null }],
    ["숫자", { due_at: 4070919845 }],
    ["시각이 아닌 문자열", { due_at: "tomorrow" }],
    ["날짜만 있음", { due_at: "2099-01-02" }],
    ["없는 날짜", { due_at: "2099-02-30T00:00:00Z" }],
  ])("본문이 잘못되면(%s) 400이고 알람을 잡지 않는다", async (_, body) => {
    const res = await wake(`Bearer ${await token()}`, body);
    expect(res.status).toBe(400);
    expect(await res.json()).toHaveProperty("error");
    expect(await alarm()).toBeNull();
  });

  it.each(["BACKEND_JWT_AUDIENCE", "BACKEND_JWT_SUBJECTS", "DISPATCH_URL", "DISPATCH_CLIENT_SECRET"])(
    "%s가 없으면 토큰이 맞아도 404",
    async (name) => {
      const res = await wake(`Bearer ${await token()}`, undefined, { [name]: undefined });
      expect(res.status).toBe(404);
    },
  );
});
