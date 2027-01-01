import { createScheduledController, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { DISPATCHED, serveWake } from "./helpers";

const HOUR = 3600 * 1000;
const waker = env.WAKER.getByName("waker");

let served: ReturnType<typeof serveWake>;

beforeEach(async () => {
  served = serveWake();
  await runInDurableObject(waker, (_, state) => state.storage.deleteAlarm());
});

function alarm() {
  return runInDurableObject(waker, (_, state) => state.storage.getAlarm());
}

describe("크론", () => {
  it("알람이 없어도 dispatch를 부르고 next_due_at으로 알람을 잡는다", async () => {
    const next = Date.UTC(2099, 0, 1);
    served.dispatch = () =>
      Response.json({ ...DISPATCHED, next_due_at: new Date(next).toISOString() });

    await worker.scheduled(createScheduledController(), env);

    await vi.waitFor(async () => expect(await alarm()).toBe(next));
    expect(served.dispatches).toHaveLength(1);
  });

  it("알람이 나중으로 잡혀 있어도 기다리지 않고 dispatch를 부른다", async () => {
    await waker.wake(Date.now() + HOUR);
    await worker.scheduled(createScheduledController(), env);
    await vi.waitFor(() => expect(served.dispatches).toHaveLength(1));
  });

  it.each(["DISPATCH_URL", "BACKEND_JWT_AUDIENCE"])("%s가 없으면 알람을 건드리지 않는다", async (name) => {
    const at = Date.now() + HOUR;
    await waker.wake(at);
    await worker.scheduled(createScheduledController(), { ...env, [name]: undefined });
    expect(await alarm()).toBe(at);
    expect(fetch).not.toHaveBeenCalled();
  });
});
