import { expect, test } from "bun:test";
import { createSessionManager, parseProcesses, snapshot, type WtxSession } from "./terminal-sessions";

const at = Date.now();
const shell: WtxSession = {
  key: "s_123", cwd: "/workspace", clients: 0, startedAt: at - 90_000,
  lastActivity: at - 75_000, exited: false, cmd: ["/bin/zsh"],
};
const line = "20 10 20 20 ttys001 Ss+ 01:30 0.0 200 /bin/zsh";
const inspect = (text = line) => ({
  ...parseProcesses(text, at), server: 10, folders: new Map([[20, shell.cwd], [21, shell.cwd]]),
});
const status = (changes: Partial<WtxSession> = {}, rows = line) =>
  snapshot([{ ...shell, ...changes }], inspect(rows), at).sessions[0].status;

test("only a detached, sleeping foreground shell with no job is considered idle", () => {
  expect(status()).toBe("idle");
  expect(status({ clients: 1 })).toBe("quiet");
  expect(status({ lastActivity: at - 59999 })).toBe("recent");
  expect(status({ cmd: ["zsh", "-c", "private argument"] })).toBe("quiet");
  expect(status({}, line.replace("0.0", "4.0"))).toBe("quiet");
  expect(status({}, line.replace("Ss+", "R"))).toBe("quiet");
  expect(status({}, line.replace("20 20", "20 90"))).toBe("quiet");
  expect(status({}, line + "\n22 20 22 20 ?? S 00:05 0.0 80 sleep")).toBe("quiet");
  expect(status({}, line + "\n22 1 22 20 ttys001 S 00:05 0.0 80 sleep")).toBe("quiet");
  expect(snapshot([{ ...shell, exited: true }], inspect(), at).sessions).toHaveLength(0);
});

test("ambiguous, missing or mismatched processes never qualify for cleanup", () => {
  expect(status({ cwd: "/other" })).toBe("unknown");
  expect(status({ startedAt: at - 120000 })).toBe("unknown");
  expect(status({}, line + "\n" + line.replace(/^20/, "21"))).toBe("unknown");
  const two = snapshot([shell, { ...shell, key: "new" }], inspect(), at);
  expect(two.sessions.every(s => !s.processes.length && s.status === "unknown")).toBe(true);
  expect(snapshot([shell], undefined, at).sessions[0].status).toBe("unknown");
});

test("multi-day sessions include nested processes but never unrelated commands or shell arguments", () => {
  const ps = inspect(line.replace("01:30", "01-00:01:30") +
    "\n22 20 22 22 ttys001 S+ 00:50 0.1 440 /bin/runner" +
    "\n23 22 23 23 ttys007 R+ 00:03 23.1 1010 /opt/child" +
    "\n24 1 24 24 ttys006 Ss+ 00:05 0.0 80 unrelated");
  const result = snapshot([{ ...shell, startedAt: shell.startedAt - 86400_000, cmd: ["zsh", "private"] }], ps, at);
  expect(result.sessions[0].processes.map(p => p.command)).toEqual(["zsh", "runner", "child"]);
  expect(JSON.stringify(result)).not.toContain("private");
  expect(result.sessions[0].processes[2].rssKiB).toBe(1010);
});

test("WTx proxy deduplicates probes and rechecks identity, output and clients before ending one shell", async () => {
  let current = shell, deletes = 0, probes = 0;
  const fake = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch(req) {
      if (req.method === "GET") return Response.json(deletes ? [] : [current]);
      if (req.method === "DELETE" && new URL(req.url).pathname === "/sessions/s_123") {
        deletes++;
        return new Response("ok");
      }
      return new Response("bad", { status: 400 });
    },
  });
  try {
    const handler = createSessionManager(fake.port!, async () => { probes++; return inspect(); });
    const api = "http://localhost/api/terminals";
    const get = (suffix = "") => handler(new Request(api + suffix));
    const proof = { key: shell.key, pid: 20, startedAt: shell.startedAt, lastOutput: shell.lastActivity };
    const post = (data = proof, site = "same-origin", action = "end-idle-shell") => handler(new Request(api, {
      method: "POST", body: JSON.stringify(data),
      headers: { "Content-Type": "application/json", "Sec-Fetch-Site": site, "X-Webcode-Action": action },
    }));
    expect((await get("?summary")).status).toBe(200);
    expect(probes).toBe(0);
    const results = await Promise.all([get(), get(), get()]);
    expect(probes).toBe(1);
    expect(results[0].headers.get("cache-control")).toContain("no-store");
    expect((await results[0].json()).sessions[0].status).toBe("idle");
    expect((await post(proof, "cross-site")).status).toBe(403);
    expect((await post(proof, "same-origin", "")).status).toBe(403);
    expect((await post({ ...proof, key: ".." })).status).toBe(400);
    expect((await post({ ...proof, pid: 45 })).status).toBe(409);
    expect((await post({ ...proof, startedAt: shell.startedAt + 1 })).status).toBe(409);
    current = { ...shell, clients: 1 };
    expect((await post()).status).toBe(409);
    current = { ...shell, lastActivity: shell.lastActivity + 1 };
    expect((await post()).status).toBe(409);
    expect(deletes).toBe(0);
    const kill = (data = proof) => post(data, "same-origin", "kill-terminal");
    expect((await kill()).status).toBe(409);
    current = { ...shell, clients: 1 };
    expect((await kill({ ...proof, startedAt: shell.startedAt + 1 })).status).toBe(409);
    expect(deletes).toBe(0);
    expect((await kill()).status).toBe(200);
    expect(deletes).toBe(1);
    deletes = 0;
    current = shell;
    expect((await post()).status).toBe(200);
    expect(deletes).toBe(1);
    expect((await (await get()).json()).sessions).toHaveLength(0);
  } finally {
    fake.stop(true);
  }
});
