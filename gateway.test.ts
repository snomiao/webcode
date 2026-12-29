import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { createGateway } from "./gateway";
import * as provision from "./provision";

const rel = "owner/repo/tree/main";
const sub = JSON.stringify({ type: "sub", rel });
const unsub = JSON.stringify({ type: "unsub", rel });
const status: provision.GitStatus = {
  branch: "main", head: "abc", ahead: 0, behind: 0, dirty: false, hasUpstream: false,
};

afterEach(() => mock.restore());

function setup() {
  const lookup = Promise.withResolvers<provision.GitStatus | null>();
  const read = spyOn(provision, "statusOf").mockReturnValue(lookup.promise);
  const stop = mock(async () => {});
  const watch = spyOn(provision, "watchStatus").mockResolvedValue(stop);
  const gateway = createGateway("/");
  const send = mock((_data: string) => {});
  const socket = gateway.watchSocket({ send, readyState: 1 });
  const delayWatch = () => {
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<typeof stop>();
    watch.mockImplementationOnce(() => {
      started.resolve();
      return late.promise;
    });
    return { started: started.promise, finish: late.resolve };
  };
  const stream = (signal: AbortSignal) =>
    gateway.fetch(new Request(`http://localhost/api/watch/${rel}`, { signal }));
  return { socket, send, lookup, read, watch, stop, delayWatch, stream };
}

for (const action of ["close", "unsub"]) {
  test(`socket ${action} during status lookup prevents a late subscription`, async () => {
    const { socket, send, lookup, read, watch } = setup();
    const pending = socket.message(sub);
    expect(read).toHaveBeenCalledTimes(1);
    await (action === "close" ? socket.close() : socket.message(unsub));
    lookup.resolve(status);
    await pending;
    expect(watch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
}

test("duplicate subs during lookup share one snapshot and one cleanup", async () => {
  const { socket, send, lookup, read, watch, stop } = setup();
  const pending = [socket.message(sub), socket.message(sub)];
  lookup.resolve(status);
  await Promise.all(pending);
  await socket.close();
  expect(read).toHaveBeenCalledTimes(1);
  expect(watch).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
  expect(stop).toHaveBeenCalledTimes(1);
});

test("socket close disposes a pending registration exactly once", async () => {
  const { socket, lookup, delayWatch, stop } = setup();
  const late = delayWatch();
  lookup.resolve(null);
  const pending = socket.message(sub);
  await late.started;
  await socket.close();
  late.finish(stop);
  await pending;
  expect(stop).toHaveBeenCalledTimes(1);
  await socket.close();
  expect(stop).toHaveBeenCalledTimes(1);
});

test("a failed registration releases its slot for a retry", async () => {
  const { socket, lookup, watch, stop } = setup();
  lookup.resolve(null);
  watch.mockRejectedValueOnce(new Error("unavailable"));
  await socket.message(sub);
  await socket.message(sub);
  await socket.close();
  expect(watch).toHaveBeenCalledTimes(2);
  expect(stop).toHaveBeenCalledTimes(1);
});

test("a late registration cannot replace a newer sub for the same path", async () => {
  const { socket, send, lookup, watch, stop, delayWatch } = setup();
  const late = delayWatch();
  const oldStop = mock(async () => {});
  lookup.resolve(null);
  const pending = socket.message(sub);
  await late.started;
  await socket.message(unsub);
  await socket.message(sub);
  watch.mock.calls[0][1]({ activity: true });
  late.finish(oldStop);
  await pending;
  expect(oldStop).toHaveBeenCalledTimes(1);
  expect(stop).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  watch.mock.calls[1][1]({ activity: true });
  expect(send).toHaveBeenCalledTimes(1);
  await socket.close();
  expect(stop).toHaveBeenCalledTimes(1);
});

for (const phase of ["lookup", "registration"]) {
  test(`SSE abort during ${phase} leaves no watcher or heartbeat`, async () => {
    const { stream, watch, lookup, stop, delayWatch } = setup();
    const ac = new AbortController();
    const late = delayWatch();
    const intervals = spyOn(globalThis, "setInterval");
    const response = await stream(ac.signal);
    expect(response?.status).toBe(200);
    if (phase === "registration") {
      lookup.resolve(status);
      await late.started;
    }
    ac.abort();
    lookup.resolve(status);
    late.finish(stop);
    // Let the stream's asynchronous start finish, including the late stop.
    await new Promise<void>(resolve => setImmediate(resolve));
    await response!.body!.cancel();
    for (const timer of intervals.mock.results) if (timer.type === "return") clearInterval(timer.value);
    expect(intervals).not.toHaveBeenCalled();
    expect(watch).toHaveBeenCalledTimes(phase === "lookup" ? 0 : 1);
    expect(stop).toHaveBeenCalledTimes(phase === "lookup" ? 0 : 1);
  });
}

test("an already aborted SSE request never starts a lookup", async () => {
  const { stream, read } = setup();
  const response = await stream(AbortSignal.abort());
  expect(read).not.toHaveBeenCalled();
  expect((await response!.body!.getReader().read()).done).toBe(true);
});

test("aborting a live SSE stream ends reads and clears the heartbeat and watcher", async () => {
  const { stream, lookup, stop } = setup();
  const ac = new AbortController();
  const intervals = spyOn(globalThis, "setInterval");
  const cleared = spyOn(globalThis, "clearInterval");
  lookup.resolve(status);
  const response = await stream(ac.signal);
  const reader = response!.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain(JSON.stringify(status));
  await new Promise<void>(resolve => setImmediate(resolve));
  const ended = mock(() => {});
  void reader.closed.then(ended);
  ac.abort();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(intervals).toHaveBeenCalledTimes(1);
  expect(cleared).toHaveBeenCalledWith(intervals.mock.results[0].value);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(ended).toHaveBeenCalledTimes(1);
});
