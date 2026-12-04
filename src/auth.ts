import { createRemoteJWKSet, jwtVerify } from "jose";

const PREFIX = "authorization.bearer.";

// isolate마다 URL별로 하나. jose가 JWKS를 캐시하고(10분) 모르는 kid면 다시 받는다(30초 쿨다운).
const jwksByUrl = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function jwks(url: string) {
  let getter = jwksByUrl.get(url);
  if (!getter) {
    getter = createRemoteJWKSet(new URL(url));
    jwksByUrl.set(url, getter);
  }
  return getter;
}

const SUPPORTED_ALGORITHMS = ["RS256", "ES256", "ML-DSA-44", "ML-DSA-65", "ML-DSA-87"];
const DEFAULT_ALGORITHMS = ["RS256", "ES256"];

// JWT_ALGORITHMS(쉼표 구분)가 없으면 기본값. 모르는 이름이 있거나 비어 있으면 모든 토큰을 거절한다.
function acceptedAlgorithms(value: string | undefined): string[] {
  if (value === undefined) return DEFAULT_ALGORITHMS;
  const names = value
    .split(",")
    .map((a) => a.trim())
    .filter((a) => a !== "");
  if (names.length === 0 || names.some((a) => !SUPPORTED_ALGORITHMS.includes(a))) {
    console.error("jwt_algorithms_invalid", JSON.stringify(value));
    throw new Error("invalid JWT_ALGORITHMS");
  }
  return names;
}

// Sec-WebSocket-Protocol 목록에서 `authorization.bearer.<jwt>` 항목을 그대로 돌려준다.
export function bearerProtocol(header: string | null | undefined): string | undefined {
  return header
    ?.split(",")
    .map((p) => p.trim())
    .find((p) => p.startsWith(PREFIX));
}

export async function authenticate(
  header: string | null | undefined,
  env: Env,
): Promise<{ sub: string; protocol: string }> {
  const protocol = bearerProtocol(header);
  if (!protocol) throw new Error("missing bearer protocol");
  const algorithms = acceptedAlgorithms(env.JWT_ALGORITHMS);
  const { payload } = await jwtVerify(protocol.slice(PREFIX.length), jwks(env.JWKS_URL), {
    algorithms,
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    requiredClaims: ["sub", "exp"],
  });
  return { sub: payload.sub!, protocol };
}
