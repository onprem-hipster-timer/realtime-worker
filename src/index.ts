import { Hono, type MiddlewareHandler } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import * as z from "zod";
import { authenticate, backendAllowed, backendConfigured, bearerProtocol } from "./auth";
import { UtcTime, wakeConfigured } from "./waker";

export { UserHub } from "./user_hub";
export { Waker } from "./waker";

const PushBody = z.object({
  users: z.array(z.uuid()).min(1).max(40),
  message: z.record(z.string(), z.unknown()),
});

const WakeBody = z.object({ due_at: UtcTime });

type AppEnv = { Bindings: Env };

const app = new Hono<AppEnv>();

// backend가 부르는 경로의 인증. 설정이 없으면 404, 토큰이 맞지 않으면 401, aud나 sub가 다르면 403.
const backendAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!backendConfigured(c.env)) return c.notFound();
  let allowed: boolean;
  try {
    allowed = await backendAllowed(c.req.header("Authorization"), c.env);
  } catch {
    return c.json({ error: "unauthorized" }, 401);
  }
  if (!allowed) return c.json({ error: "forbidden" }, 403);
  await next();
};

app.get("/realtime/ws", async (c) => {
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    return c.text("Expected WebSocket upgrade", 426);
  }
  const requested = c.req.header("Sec-WebSocket-Protocol");

  let auth: { sub: string; protocol: string };
  try {
    auth = await authenticate(requested, c.env);
  } catch {
    // 핸드셰이크는 성공시키고 1008로 닫아야 브라우저가 닫힘 코드를 본다.
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    server.close(1008, "unauthorized");
    const protocol = bearerProtocol(requested);
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: protocol ? { "Sec-WebSocket-Protocol": protocol } : {},
    });
  }

  // `_pk` 등 쿼리는 DO로 넘기지 않는다. 101의 Sec-WebSocket-Protocol은 DO가 넣는다.
  const url = new URL(c.req.url);
  url.search = "";
  const headers = new Headers({ "X-Realtime-Protocol": auth.protocol });
  for (const [name, value] of c.req.raw.headers) {
    if (name === "upgrade" || name === "connection" || name.startsWith("sec-websocket-")) {
      headers.set(name, value);
    }
  }
  return c.env.USER_HUB.getByName(auth.sub).fetch(new Request(url, { headers }));
});

app.post(
  "/realtime/push",
  (c, next) => bearerAuth<AppEnv>({ token: c.env.PUSH_SECRET })(c, next),
  async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid json" }, 400);
    }
    const parsed = PushBody.safeParse(body);
    if (!parsed.success) {
      const tooMany = parsed.error.issues.some(
        (i) => i.code === "too_big" && i.path.length === 1 && i.path[0] === "users",
      );
      return tooMany
        ? c.json({ error: "too many users" }, 413)
        : c.json({ error: "invalid body" }, 400);
    }
    const { users, message } = parsed.data;
    c.executionCtx.waitUntil(
      Promise.allSettled(users.map((u) => c.env.USER_HUB.getByName(u).deliver(message))),
    );
    return c.json({ accepted: users.length }, 202);
  },
);

app.post(
  "/realtime/wake",
  async (c, next) => (wakeConfigured(c.env) ? next() : c.notFound()),
  backendAuth,
  async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid json" }, 400);
    }
    const parsed = WakeBody.safeParse(body);
    if (!parsed.success) return c.json({ error: "invalid body" }, 400);
    await c.env.WAKER.getByName("waker").wake(parsed.data.due_at);
    return c.body(null, 204);
  },
);

export default {
  fetch: app.fetch,
  async scheduled(_controller, env) {
    if (wakeConfigured(env)) await env.WAKER.getByName("waker").dispatchNow();
  },
} satisfies ExportedHandler<Env>;
