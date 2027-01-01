import { DurableObject } from "cloudflare:workers";
import * as z from "zod";
import { backendConfigured } from "./auth";

// 토큰을 만료되기 이만큼 전까지만 다시 쓴다.
const TOKEN_EXPIRY_MARGIN_MS = 30 * 1000;
// discovery와 토큰 요청의 기한.
const TOKEN_TIMEOUT_MS = 5 * 1000;
// 꺼져 있던 backend가 켜지고 밀린 알림까지 보내는 시간을 기다린다.
const DISPATCH_TIMEOUT_MS = 60 * 1000;

// UTC ISO 8601을 epoch ms로 읽는다. 시간대 표시가 없으면 UTC다.
export const UtcTime = z.iso
  .datetime({ local: true, offset: true })
  .transform((s) => Date.parse(/(Z|[+-]\d\d:\d\d)$/.test(s) ? s : `${s}Z`));

const Discovery = z.object({ token_endpoint: z.url() });
const TokenResponse = z.object({ access_token: z.string().min(1), expires_in: z.number() });
const DispatchResult = z.object({
  sent: z.number(),
  skipped: z.number(),
  failed: z.number(),
  next_due_at: UtcTime.nullable(),
});

export function wakeConfigured(env: Env): env is Env & WakeEnv {
  return Boolean(
    backendConfigured(env) &&
      env.DISPATCH_URL &&
      env.DISPATCH_AUDIENCE &&
      env.DISPATCH_CLIENT_ID &&
      env.DISPATCH_CLIENT_SECRET,
  );
}

// 전체에 하나. backend의 dispatch를 다음에 부를 시각 하나를 알람으로 들고 있다.
export class Waker extends DurableObject<Env> {
  private token?: { value: string; reusableUntil: number };

  // 잡힌 알람이 없거나 그보다 이를 때만 알람을 바꾼다. 지난 시각은 지금으로 본다.
  async wake(at: number) {
    const due = Math.max(at, Date.now());
    const current = await this.ctx.storage.getAlarm();
    if (current === null || due < current) await this.ctx.storage.setAlarm(due);
  }

  // 안전망(크론)용. 잡힌 알람이 무엇이든 지금 부르고, 다음 시각은 dispatch 응답으로 다시 잡는다.
  async dispatchNow() {
    await this.ctx.storage.setAlarm(Date.now());
  }

  // 던지면 런타임이 간격을 늘려 가며 다시 부른다.
  async alarm() {
    const { env } = this;
    if (!wakeConfigured(env)) return;
    const res = await fetch(env.DISPATCH_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${await this.dispatchToken(env)}` },
      redirect: "manual", // 3xx도 실패다
      signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
    });
    if (res.status === 401) this.token = undefined;
    if (!res.ok) throw new Error(`dispatch ${res.status}`);
    const { next_due_at, ...counts } = DispatchResult.parse(await res.json());
    console.log("waker_dispatched", JSON.stringify(counts));
    // dispatch를 기다리는 동안 더 이른 시각이 들어왔을 수 있어 setAlarm을 바로 부르지 않는다.
    if (next_due_at !== null) await this.wake(next_due_at);
  }

  // discovery의 token_endpoint에서 client credentials로 받고, 만료 직전까지 다시 쓴다.
  private async dispatchToken(env: Env & WakeEnv): Promise<string> {
    const now = Date.now();
    if (this.token && now < this.token.reusableUntil) return this.token.value;

    const discovery = await fetch(`${env.JWT_ISSUER}.well-known/openid-configuration`, {
      redirect: "manual",
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
    if (!discovery.ok) throw new Error(`discovery ${discovery.status}`);
    const { token_endpoint } = Discovery.parse(await discovery.json());

    const res = await fetch(token_endpoint, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: env.DISPATCH_CLIENT_ID,
        client_secret: env.DISPATCH_CLIENT_SECRET,
        audience: env.DISPATCH_AUDIENCE,
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`token endpoint ${res.status}`);
    const { access_token, expires_in } = TokenResponse.parse(await res.json());
    this.token = {
      value: access_token,
      reusableUntil: now + expires_in * 1000 - TOKEN_EXPIRY_MARGIN_MS,
    };
    return access_token;
  }
}
