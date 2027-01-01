import { generateKeyPair } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import {
  addSigningKey,
  backendToken,
  connect,
  postFromBackend,
  serveJwks,
  signToken,
  type SigningKey,
} from "./helpers";

let key: SigningKey;
let es384Key: SigningKey;

beforeAll(async () => {
  serveJwks();
  key = await addSigningKey("k1");
  es384Key = await addSigningKey("es384", "ES384");
});

const message = { id: crypto.randomUUID(), type: "timer.updated", payload: { action: "pause" } };

async function bearer(claims: Parameters<typeof signToken>[1] = {}, signer = key) {
  return `Bearer ${await backendToken(signer, claims)}`;
}

function push(authorization: string | undefined, body?: unknown, vars?: Partial<Env>) {
  const valid = { users: [crypto.randomUUID()], message };
  return postFromBackend("/realtime/push", authorization, body ?? valid, vars);
}

describe("POST /realtime/push", () => {
  it.each([
    ["Authorization 없음", async () => undefined],
    ["Bearer가 아님", async () => (await bearer()).replace("Bearer", "Basic")],
    ["JWT 형식이 아님", async () => "Bearer not-a-jwt"],
    ["만료", () => bearer({ exp: Math.floor(Date.now() / 1000) - 60 })],
    ["iss 불일치", () => bearer({ iss: "https://other.test/" })],
    ["JWKS에 없는 키로 서명", async () => {
      const { privateKey } = await generateKeyPair("ES256");
      return bearer({}, { ...key, privateKey });
    }],
    ["JWKS에 있지만 받지 않는 알고리즘", () => bearer({}, es384Key)],
  ])("토큰이 맞지 않으면(%s) 401", async (_, authorization) => {
    const res = await push(await authorization());
    expect(res.status).toBe(401);
    expect(await res.json()).toHaveProperty("error");
  });

  it.each([
    ["허용하지 않은 sub", { sub: crypto.randomUUID() }],
    ["dispatch용 aud", { aud: "test-dispatch" }],
  ])("서명은 맞지만 대상이나 주체가 다르면(%s) 403", async (_, claims) => {
    const res = await push(await bearer(claims));
    expect(res.status).toBe(403);
    expect(await res.json()).toHaveProperty("error");
  });

  it("소켓에 연결되는 회원 액세스 토큰으로 부르면 403이고 아무것도 전달하지 않는다", async () => {
    const sub = crypto.randomUUID();
    const memberToken = await signToken(key, { sub });
    const client = await connect(`authorization.bearer.${memberToken}`);
    expect(JSON.parse(await client.next()).type).toBe("connected");

    const refused = await push(`Bearer ${memberToken}`, { users: [sub], message: { n: 1 } });
    expect(refused.status).toBe(403);

    // 다음에 도착하는 메시지가 두 번째 것이면 첫 번째는 전달되지 않았다.
    await push(await bearer(), { users: [sub], message: { n: 2 } });
    expect(JSON.parse(await client.next())).toEqual({ n: 2 });
  });

  it.each(["BACKEND_JWT_AUDIENCE", "BACKEND_JWT_SUBJECTS"])(
    "%s가 없으면 토큰이 맞아도 404",
    async (name) => {
      expect((await push(await bearer(), undefined, { [name]: undefined })).status).toBe(404);
    },
  );

  it("알림 깨우기 설정이 없어도 202", async () => {
    const vars = { DISPATCH_URL: undefined, DISPATCH_CLIENT_SECRET: undefined };
    expect((await push(await bearer(), undefined, vars)).status).toBe(202);
  });

  it("사용자가 40명을 넘으면 413", async () => {
    const users = Array.from({ length: 41 }, () => crypto.randomUUID());
    const res = await push(await bearer(), { users, message });
    expect(res.status).toBe(413);
    expect(await res.json()).toHaveProperty("error");
  });

  it.each([
    ["JSON이 아님", "{"],
    ["message 없음", { users: [crypto.randomUUID()] }],
    ["users 비어 있음", { users: [], message }],
    ["uuid가 아닌 사용자", { users: ["not-a-uuid"], message }],
    ["message가 객체가 아님", { users: [crypto.randomUUID()], message: "hi" }],
  ])("%s → 400", async (_, body) => {
    const res = await push(await bearer(), body);
    expect(res.status).toBe(400);
    expect(await res.json()).toHaveProperty("error");
  });

  it("202를 돌려주고 구독 중인 소켓에 message를 그대로 보낸다", async () => {
    const sub = crypto.randomUUID();
    const client = await connect(`authorization.bearer.${await signToken(key, { sub })}`);
    expect(JSON.parse(await client.next()).type).toBe("connected");

    const res = await push(await bearer(), { users: [sub, crypto.randomUUID()], message });

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ accepted: 2 });
    expect(JSON.parse(await client.next())).toEqual(message);
  });
});
