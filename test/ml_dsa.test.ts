import { env } from "cloudflare:workers";
import { SignJWT, base64url, exportJWK, generateKeyPair } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  addSigningKey,
  connect,
  jwks,
  serveJwks,
  signToken,
  type SigningKey,
} from "./helpers";

const ML_DSA = { JWT_ALGORITHMS: "ML-DSA-65" };
const ML_DSA_AND_RSA = { JWT_ALGORITHMS: "RS256, ML-DSA-65" };
const ALL = { JWT_ALGORITHMS: "RS256,ES256,ML-DSA-44,ML-DSA-65,ML-DSA-87" };

let mldsa: SigningKey;
let rsa: SigningKey;
let sameKidOther: SigningKey;
let withAlg: SigningKey;
let withoutAlg: SigningKey;

beforeAll(async () => {
  serveJwks();
  rsa = await addSigningKey("rs1", "RS256");
  mldsa = await addSigningKey("pq1", "ML-DSA-65");

  // JWKS에 없는 키로 같은 kid를 쓴다.
  const other = await generateKeyPair("ML-DSA-65");
  sameKidOther = { kid: "pq1", alg: "ML-DSA-65", privateKey: other.privateKey };

  // 같은 공개 키를 alg가 있는 항목과 없는 항목으로 게시한다.
  const pair = await generateKeyPair("ML-DSA-65");
  const { alg: _, ...jwk } = await exportJWK(pair.publicKey);
  jwks.keys.push({ ...jwk, kid: "pq-alg", alg: "ML-DSA-65", use: "sig" });
  jwks.keys.push({ ...jwk, kid: "pq-no-alg", use: "sig" });
  withAlg = { kid: "pq-alg", alg: "ML-DSA-65", privateKey: pair.privateKey };
  withoutAlg = { kid: "pq-no-alg", alg: "ML-DSA-65", privateKey: pair.privateKey };
});

function bearer(token: string) {
  return `authorization.bearer.${token}`;
}

function token(signer: SigningKey, claims: Parameters<typeof signToken>[1] = {}) {
  return signToken(signer, { sub: crypto.randomUUID(), ...claims });
}

async function expectConnected(protocol: string, vars?: Partial<Env>) {
  const { res, next } = await connect(protocol, undefined, vars);
  expect(res.status).toBe(101);
  expect(JSON.parse(await next()).type).toBe("connected");
}

async function expectRejected(protocol: string, vars?: Partial<Env>) {
  const { res, closed } = await connect(protocol, undefined, vars);
  expect(res.status).toBe(101);
  expect(res.headers.get("Sec-WebSocket-Protocol")).toBe(protocol);
  expect((await closed).code).toBe(1008);
}

// 서명 부분은 그대로 두고 헤더나 본문 JSON만 바꾼다.
function rewrite(jwt: string, part: 0 | 1, change: (json: Record<string, unknown>) => void) {
  const parts = jwt.split(".");
  const json = JSON.parse(new TextDecoder().decode(base64url.decode(parts[part])));
  change(json);
  parts[part] = base64url.encode(JSON.stringify(json));
  return parts.join(".");
}

describe("JWT_ALGORITHMS", () => {
  it("목록에 ML-DSA-65가 있으면 ML-DSA-65 토큰으로 연결된다", async () => {
    await expectConnected(bearer(await token(mldsa)), ML_DSA);
  });

  it("값이 없으면 ML-DSA-65 토큰은 1008로 닫는다", async () => {
    await expectRejected(bearer(await token(mldsa)));
  });

  it("목록에 ML-DSA-65가 없으면 ML-DSA-65 토큰은 1008로 닫는다", async () => {
    await expectRejected(bearer(await token(mldsa)), { JWT_ALGORITHMS: "RS256,ES256,ML-DSA-44" });
  });

  it("값이 없으면 RS256 토큰으로 연결된다", async () => {
    await expectConnected(bearer(await token(rsa)));
  });

  it("목록이 ML-DSA-65뿐이면 RS256 토큰은 1008로 닫는다", async () => {
    const protocol = bearer(await token(rsa));
    await expectConnected(protocol);
    await expectRejected(protocol, ML_DSA);
  });

  it("RSA 키와 AKP 키가 함께 있는 JWKS로 두 토큰 모두 연결된다", async () => {
    await expectConnected(bearer(await token(rsa)), ML_DSA_AND_RSA);
    await expectConnected(bearer(await token(mldsa)), ML_DSA_AND_RSA);
  });

  it.each([
    ["모르는 이름이 섞임", "RS256,ML-DSA-65,HS256"],
    ["대소문자가 다름", "ml-dsa-65"],
    ["빈 문자열", ""],
    ["쉼표와 공백뿐", " , "],
  ])("%s → 서명이 맞아도 1008로 닫고 로그를 남긴다", async (_, value) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expectRejected(bearer(await token(mldsa)), { JWT_ALGORITHMS: value });
    await expectRejected(bearer(await token(rsa)), { JWT_ALGORITHMS: value });
    expect(log).toHaveBeenCalledWith("jwt_algorithms_invalid", JSON.stringify(value));
    log.mockRestore();
  });
});

describe("ML-DSA-65 토큰", () => {
  it("서명 바이트를 하나 바꾸면 1008로 닫는다", async () => {
    const jwt = await token(mldsa);
    const [h, p, s] = jwt.split(".");
    const sig = base64url.decode(s);
    sig[100] ^= 0x01;

    await expectConnected(bearer(jwt), ML_DSA);
    await expectRejected(bearer([h, p, base64url.encode(sig)].join(".")), ML_DSA);
  });

  it("본문의 sub를 바꾸면 1008로 닫는다", async () => {
    const jwt = await token(mldsa);
    const changed = rewrite(jwt, 1, (c) => (c.sub = crypto.randomUUID()));

    await expectConnected(bearer(jwt), ML_DSA);
    await expectRejected(bearer(changed), ML_DSA);
  });

  it("JWKS에 없는 키로 같은 kid를 달아 서명하면 1008로 닫는다", async () => {
    await expectRejected(bearer(await token(sameKidOther)), ML_DSA);
  });

  it.each(["ML-DSA-44", "RS256"])("헤더 alg를 %s로 바꾸면 1008로 닫는다", async (alg) => {
    const jwt = await token(mldsa);
    const changed = rewrite(jwt, 0, (h) => (h.alg = alg));

    await expectConnected(bearer(jwt), ALL);
    await expectRejected(bearer(changed), ALL);
  });

  it("alg가 없는 AKP 키는 검증에 쓰지 않는다", async () => {
    await expectConnected(bearer(await token(withAlg)), ML_DSA);
    await expectRejected(bearer(await token(withoutAlg)), ML_DSA);
  });

  it.each([
    ["iss 불일치", { iss: "https://other.test/" }],
    ["aud 불일치", { aud: "https://other.test" }],
    ["만료", { exp: Math.floor(Date.now() / 1000) - 60 }],
    ["sub 없음", { sub: undefined }],
  ])("%s → 1008로 닫는다", async (_, claims) => {
    await expectRejected(bearer(await token(mldsa, claims)), ML_DSA);
  });

  it("4.9KB 안팎 토큰으로 DO까지 연결되고 101이 서브프로토콜을 그대로 돌려준다", async () => {
    // 인증 서버가 내는 액세스 토큰과 비슷한 헤더·클레임.
    const jwt = await new SignJWT({
      client_id: crypto.randomUUID(),
      ext: {},
      jti: crypto.randomUUID(),
      nbf: Math.floor(Date.now() / 1000),
      scp: ["openid", "offline_access"],
    })
      .setProtectedHeader({ alg: "ML-DSA-65", kid: mldsa.kid, typ: "JWT" })
      .setSubject(crypto.randomUUID())
      .setIssuer(env.JWT_ISSUER)
      .setAudience(env.JWT_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(mldsa.privateKey);
    const protocol = bearer(jwt);

    const { res, next } = await connect(`chat, ${protocol}`, undefined, ML_DSA);

    expect(jwt.length).toBeGreaterThan(4700);
    expect(res.status).toBe(101);
    expect(res.headers.get("Sec-WebSocket-Protocol")).toBe(protocol);
    expect(JSON.parse(await next()).type).toBe("connected");
  });
});
