import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFrontDoor } from "./front-door";
import { createSessionManager } from "./terminal-sessions";

test("rolling upgrades preserve existing sessions and direct new terminals to the new server", async () => {
  const cwd = "/tmp/worktree";
  const key = "s_" + createHash("sha256").update(cwd).digest("hex").slice(0, 12);
  const root = mkdtempSync(join(tmpdir(), "terminal-upgrade-"));
  let available = true, exited = false;
  const backend = (previous: boolean) => Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, server) {
      if (server.upgrade(req)) return;
      if (previous && !available) return new Response(null, { status: 503 });
      return Response.json([{
        key: previous ? key : "new", exited: previous && exited,
        cwd: "/changed-after-cd", clients: 1, startedAt: 123, lastActivity: 456,
      }]);
    },
    websocket: {
      open(socket) { socket.send(previous ? "previous" : "current"); },
      message() {},
    },
  });
  const old = backend(true), current = backend(false);
  const door = startFrontDoor({
    root, port: 0, base: "/app/", vscodePort: 0, previewPort: 0,
    wtxPort: current.port!, previousWtxPort: old.port!,
  });
  const connect = (query: string) => new Promise<string>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${door.port}/app/_wtx/?${query}`);
    ws.onmessage = event => { resolve(event.data); ws.close(); };
    ws.onerror = () => reject(new Error("unavailable"));
    ws.onclose = () => reject(new Error("closed"));
  });
  const manager = createSessionManager(current.port!, undefined, old.port!);
  const summary = () => manager(new Request("http://localhost/api/terminals?summary"));
  try {
    expect(await connect("cwd=" + cwd)).toBe("previous");
    expect(await connect("session=" + key)).toBe("previous");
    expect(await connect("cwd=/different")).toBe("current");
    expect(await connect("session=new")).toBe("current");
    expect((await (await summary()).json()).sessions.map((s: { key: string }) => s.key)).toEqual([key, "new"]);
    available = false;
    expect((await summary()).status).toBe(502);
    await expect(connect("cwd=" + cwd)).rejects.toThrow();
    available = true;
    exited = true;
    expect(await connect("cwd=" + cwd)).toBe("current");
  } finally {
    await Promise.all([door.stop(true), old.stop(true), current.stop(true)]);
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);
