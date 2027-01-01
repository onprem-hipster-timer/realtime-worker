import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Waker } from "../src/waker";
import { DISPATCHED, serveWake } from "./helpers";

const HOUR = 3600 * 1000;

let served: ReturnType<typeof serveWake>;
let waker: DurableObjectStub<Waker>;

beforeEach(() => {
  served = serveWake();
  waker = env.WAKER.getByName(crypto.randomUUID());
});

afterEach(() => {
  vi.useRealTimers();
});

function alarmOf(stub: DurableObjectStub<Waker>) {
  return runInDurableObject(stub, (_, state) => state.storage.getAlarm());
}

// dispatch 응답은 Waker 안에서 만들어지므로 그 안에서는 stub을 새로 얻어야 한다.
function wakeDuringDispatch(at: number) {
  return env.WAKER.get(waker.id).wake(at);
}

// 알람을 한 번 잡고 바로 실행한다.
async function dispatch() {
  await waker.wake(Date.now() + HOUR);
  return runDurableObjectAlarm(waker);
}

describe("Waker.wake", () => {
  const soon = Date.now() + HOUR;
  const later = soon + HOUR;

  it("알람이 없으면 받은 시각으로 잡는다", async () => {
    await waker.wake(soon);
    expect(await alarmOf(waker)).toBe(soon);
  });

  it.each([
    ["이른 시각이 나중에 와도", [later, soon]],
    ["이른 시각이 먼저 와도", [soon, later]],
    ["같은 시각이 두 번 와도", [soon, soon]],
  ])("%s 알람은 이른 시각 하나다", async (_, times) => {
    for (const at of times) await waker.wake(at);
    expect(await alarmOf(waker)).toBe(soon);
  });

  it.each([
    ["지난 시각", () => Date.now() - HOUR],
    ["1970년 이전 시각", () => -1],
  ])("%s을 받으면 잡아 둔 알람을 기다리지 않고 바로 dispatch를 부른다", async (_, at) => {
    await waker.wake(soon);
    await waker.wake(at());
    await vi.waitFor(() => expect(served.dispatches).toHaveLength(1));
  });
});

describe("Waker.alarm", () => {
  it("발급받은 토큰을 Bearer로 실어 dispatch 주소에 POST한다", async () => {
    await dispatch();

    expect(served.dispatches).toHaveLength(1);
    expect(served.dispatches[0].method).toBe("POST");
    expect(served.dispatches[0].headers.get("Authorization")).toBe("Bearer token-1");
  });

  it("next_due_at이 null이면 알람을 남기지 않는다", async () => {
    await dispatch();
    expect(await alarmOf(waker)).toBeNull();
  });

  it.each(["2099-01-02T03:04:05", "2099-01-02T03:04:05Z", "2099-01-02T03:04:05.000000+00:00"])(
    "next_due_at이 %s이면 그 UTC 시각으로 알람을 잡는다",
    async (next_due_at) => {
      served.dispatch = () => Response.json({ ...DISPATCHED, next_due_at });
      await dispatch();
      expect(await alarmOf(waker)).toBe(Date.UTC(2099, 0, 2, 3, 4, 5));
    },
  );

  it.each([
    ["이르면 wake 시각", -HOUR],
    ["늦으면 next_due_at", HOUR],
  ])("dispatch 중에 온 wake가 next_due_at보다 %s으로 알람이 남는다", async (_, offset) => {
    const next = Date.UTC(2099, 0, 1);
    served.dispatch = async () => {
      await wakeDuringDispatch(next + offset);
      return Response.json({ ...DISPATCHED, next_due_at: new Date(next).toISOString() });
    };
    await dispatch();
    expect(await alarmOf(waker)).toBe(Math.min(next, next + offset));
  });

  it.each([401, 404, 500, 503])("dispatch가 %i로 답하면 알람이 실패한다", async (status) => {
    served.dispatch = () => new Response(null, { status });
    await expect(dispatch()).rejects.toThrow(`dispatch ${status}`);
  });

  it.each([
    ["JSON이 아님", "ok"],
    ["next_due_at 없음", JSON.stringify({ sent: 0, skipped: 0, failed: 0 })],
    ["next_due_at이 시각이 아님", JSON.stringify({ ...DISPATCHED, next_due_at: "soon" })],
  ])("dispatch 응답이 잘못되면(%s) 알람이 실패한다", async (_, body) => {
    served.dispatch = () => new Response(body);
    await expect(dispatch()).rejects.toThrow();
  });

  it("dispatch가 실패해도 그동안 온 wake의 알람은 남고 다음 실행은 성공한다", async () => {
    const at = Date.now() + HOUR;
    served.dispatch = async () => {
      await wakeDuringDispatch(at);
      return new Response(null, { status: 503 });
    };
    await expect(dispatch()).rejects.toThrow("dispatch 503");
    expect(await alarmOf(waker)).toBe(at);

    served.dispatch = () => Response.json(DISPATCHED);
    expect(await runDurableObjectAlarm(waker)).toBe(true);
    expect(served.dispatches).toHaveLength(2);
  });

  it.each([
    "BACKEND_JWT_AUDIENCE",
    "BACKEND_JWT_SUBJECTS",
    "DISPATCH_URL",
    "DISPATCH_AUDIENCE",
    "DISPATCH_CLIENT_ID",
    "DISPATCH_CLIENT_SECRET",
  ])("%s가 없으면 아무 요청도 보내지 않는다", async (name) => {
    await runInDurableObject(waker, (_, state) =>
      new Waker(state, { ...env, [name]: undefined }).alarm(),
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("Waker가 보내는 요청", () => {
  const requests = ["discovery", "token", "dispatch"] as const;

  it.each(requests)("%s가 3xx로 답하면 Location으로 가지 않고 알람이 실패한다", async (name) => {
    const location = "https://moved.test/";
    served[name] = () => new Response(null, { status: 307, headers: { Location: location } });

    await expect(dispatch()).rejects.toThrow("307");
    expect(vi.mocked(fetch).mock.calls.map(([input]) => input)).not.toContain(location);
  });

  it.each(requests)("%s의 응답이 기한 안에 오지 않으면 알람이 실패한다", async (name) => {
    let expire = () => {};
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      expire = () => controller.abort(new DOMException("timed out", "TimeoutError"));
      return controller.signal;
    });
    // 답하지 않고, 마지막에 건 기한이 지나면 그 signal로 끝난다.
    served[name] = () => {
      const signal = vi.mocked(fetch).mock.lastCall?.[1]?.signal;
      return new Promise((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason));
        expire();
      });
    };

    await expect(dispatch()).rejects.toThrow("timed out");
    timeout.mockRestore();
  });
});

describe("dispatch 토큰", () => {
  it("client_credentials와 클라이언트 정보, audience를 폼으로 보내 받는다", async () => {
    await dispatch();
    expect(served.tokenRequests.map((form) => Object.fromEntries(form))).toEqual([
      {
        grant_type: "client_credentials",
        client_id: "worker-dispatch",
        client_secret: "test-dispatch-secret",
        audience: "test-dispatch",
      },
    ]);
  });

  it("만료 30초 전까지 다시 쓰고 그때부터는 새로 받는다", async () => {
    const start = Date.now();
    vi.setSystemTime(start);
    await dispatch();
    vi.setSystemTime(start + 570_000 - 1);
    await dispatch();
    expect(served.tokenRequests).toHaveLength(1);

    vi.setSystemTime(start + 570_000);
    await dispatch();
    expect(served.tokenRequests).toHaveLength(2);
    expect(served.dispatches.map((r) => r.headers.get("Authorization"))).toEqual([
      "Bearer token-1",
      "Bearer token-1",
      "Bearer token-2",
    ]);
  });

  it("dispatch가 401로 답하면 다음 실행에서 새로 받는다", async () => {
    served.dispatch = () => new Response(null, { status: 401 });
    await expect(dispatch()).rejects.toThrow("dispatch 401");

    served.dispatch = () => Response.json(DISPATCHED);
    await dispatch();
    expect(served.dispatches[1].headers.get("Authorization")).toBe("Bearer token-2");
  });

  it.each([
    ["오류 상태", () => Response.json({ error: "invalid_client" }, { status: 401 })],
    ["access_token 없음", () => Response.json({ expires_in: 600 })],
  ])("토큰을 받지 못하면(%s) dispatch 없이 실패하고 다음 실행에서 다시 받는다", async (_, token) => {
    const ok = served.token;
    served.token = token;
    await expect(dispatch()).rejects.toThrow();
    expect(served.dispatches).toHaveLength(0);

    served.token = ok;
    await dispatch();
    expect(served.dispatches).toHaveLength(1);
  });
});
