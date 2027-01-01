import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename } from "node:path";
import { promisify } from "node:util";

/** WTx calls the time of its last PTY output lastActivity. Input can be silent. */
export interface WtxSession {
  key: string;
  cwd: string;
  cmd: string[];
  clients: number;
  startedAt: number;
  lastActivity: number;
  exited: boolean;
}

export interface TerminalProcess {
  pid: number;
  ppid: number;
  tty: string;
  foreground: boolean;
  state: string;
  command: string;
  cpu: number;
  rssKiB: number;
}

export interface TerminalSession {
  key: string;
  cwd: string;
  clients: number;
  startedAt: number;
  lastOutput: number;
  status: "recent" | "idle" | "quiet" | "unknown";
  processes: TerminalProcess[];
}

export interface SessionSnapshot {
  at: number;
  sessions: TerminalSession[];
}

const exec = promisify(execFile);
const read = async (file: string, args: string[]) =>
  (await exec(file, args, { timeout: 6000, maxBuffer: 4 * 1024 * 1024, env: { LC_ALL: "C" } })).stdout;

// ps etime is [[days-]hours:]minutes:seconds. Keep the start time as
// independent evidence: several shells may have the same cwd after a cd.
function elapsed(value: string) {
  const [clock, days] = value.split("-").reverse();
  return (Number(days || 0) * 86400 + clock.split(":").reduce((s, n) => s * 60 + Number(n), 0)) * 1000;
}

/** Only executable names leave the server. Never read argv, prompts or the scrollback. */
export function parseProcesses(output: string, at: number) {
  const children = new Map<number, TerminalProcess[]>();
  const started = new Map<number, number>();
  const ttyUsers = new Map<string, number>();
  for (const line of output.trim().split("\n")) {
    const [id, parent, group, fg, tty, state, age, cpu, rss, ...name] = line.trim().split(/\s+/);
    if (!name.length || !/^\d+$/.test(id)) continue;
    const pid = Number(id), ppid = Number(parent);
    const row: TerminalProcess = {
      pid, ppid, tty, foreground: group === fg && Number(fg) > 0, state,
      command: basename(name.join(" ")), cpu: Number(cpu), rssKiB: Number(rss),
    };
    started.set(pid, at - elapsed(age));
    ttyUsers.set(tty, (ttyUsers.get(tty) ?? 0) + 1);
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid)!.push(row);
  }
  return { children, started, ttyUsers };
}

type Inspection = ReturnType<typeof parseProcesses> & { server: number; folders: Map<number, string> };

// Older WTx builds have no pid in /sessions. Batch the lookups and fail
// closed when a process disappeared, changed directory or cannot be read.
async function inspect(port: number): Promise<Inspection | undefined> {
  if (process.platform !== "darwin") return;
  const [listeners, output] = await Promise.all([
    read("/usr/sbin/lsof", ["-nP", "-iTCP:" + port, "-sTCP:LISTEN", "-t"]),
    read("/bin/ps", ["-Aww", "-o", "pid=,ppid=,pgid=,tpgid=,tty=,state=,etime=,%cpu=,rss=,comm="]),
  ]);
  const server = Number(listeners.trim());
  const ps = parseProcesses(output, Date.now());
  const roots = ps.children.get(server)?.filter(p => p.tty !== "??");
  if (!roots?.length) return;
  const cwd = await read("/usr/sbin/lsof", [
    "-nP", "-w", "-a", "-d", "cwd", "-p", roots.map(p => p.pid).join(","), "-Fpn",
  ]);
  const folders = new Map<number, string>();
  let pid = 0;
  for (const line of cwd.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    if (line.startsWith("n")) folders.set(pid, line.slice(1));
  }
  return { ...ps, server, folders };
}

export function snapshot(list: WtxSession[], ps?: Inspection, at = Date.now()): SessionSnapshot {
  const sessions = list.filter(s => !s.exited);
  const roots = ps?.children.get(ps.server) ?? [];
  const matches = (s: WtxSession, p: TerminalProcess) =>
    ps?.folders.get(p.pid) === s.cwd && Math.abs(ps.started.get(p.pid)! - s.startedAt) < 5000;

  return { at, sessions: sessions.map(s => {
    const candidates = roots.filter(p => matches(s, p));
    const root = candidates.length === 1 && sessions.filter(other => matches(other, candidates[0])).length === 1
      ? candidates[0] : undefined;
    const processes = root ? [root] : [];
    for (const p of processes) processes.push(...(ps?.children.get(p.pid) ?? []));

    const idle = root && !s.clients && processes.length === 1 &&
      ps?.ttyUsers.get(root.tty) === 1 && root.foreground && /^[SI]/.test(root.state) &&
      root.cpu === 0 && s.cmd.length === 1 && basename(s.cmd[0]) === root.command &&
      /^(zsh|bash|sh|fish|ksh|dash)$/.test(root.command);
    const recent = at - s.lastActivity < 60_000;
    const home = homedir();
    return {
      key: s.key, cwd: s.cwd.startsWith(home + "/") ? "~" + s.cwd.slice(home.length) : s.cwd,
      clients: s.clients, startedAt: s.startedAt, lastOutput: s.lastActivity, processes,
      status: recent ? "recent" : idle ? "idle" : root ? "quiet" : "unknown",
    };
  }) };
}

const sessionsUrl = (port: number) => `http://127.0.0.1:${port}/sessions`;
const request = (target: string, method = "GET") =>
  fetch(target, { method, redirect: "error", signal: AbortSignal.timeout(3000) });

async function list(port: number): Promise<WtxSession[]> {
  const res = await request(sessionsUrl(port));
  if (!res.ok) throw new Error("WTx unavailable");
  return res.json();
}

// Match the server's key, not the shell's current directory (which can
// change after cd). Never create a duplicate if the old lookup fails.
export async function hasPreviousSession(port: number, url: URL) {
  const cwd = url.searchParams.get("cwd")?.replace(/\\/g, "/");
  const key = url.searchParams.get("session") ||
    (cwd && "s_" + createHash("sha256").update(cwd).digest("hex").slice(0, 12));
  return !!key && (await list(port)).some(s => s.key === key && !s.exited);
}

export function createSessionManager(port: number, probe = inspect, previous?: number) {
  const ports = previous && previous !== port ? [previous, port] : [port];
  // No background scan. Concurrent views share one in-flight sample.
  let pending: Promise<SessionSnapshot> | undefined;
  let cached: SessionSnapshot | undefined;
  const sample = async (summary = false) => {
    const batches = await Promise.all(ports.map(async server => {
      const [sessions, ps] = await Promise.all([list(server), summary ? undefined : probe(server).catch(() => undefined)]);
      return snapshot(sessions, ps);
    }));
    const sessions = new Map<string, TerminalSession>();
    for (const batch of batches) for (const row of batch.sessions) {
      if (!sessions.has(row.key)) sessions.set(row.key, row);
    }
    return { at: Date.now(), sessions: [...sessions.values()] };
  };
  const reply = (status: number, body: unknown) => Response.json(body, {
    status, headers: { "Cache-Control": "private, no-store", "Cross-Origin-Resource-Policy": "same-origin" },
  });

  return async (req: Request) => {
    const site = req.headers.get("sec-fetch-site");
    if (site && site !== "same-origin" && site !== "none") return reply(403, { error: "Same origin required" });
    try {
      if (req.method === "GET") {
        if (!cached || Date.now() - cached.at > 5000) {
          if (new URL(req.url).searchParams.has("summary")) return reply(200, await sample(true));
          pending ??= sample().finally(() => { pending = undefined; });
          cached = await pending;
        }
        return reply(200, cached);
      }
      if (req.method !== "POST") return reply(405, { error: "Method not allowed" });
      // Require an explicit same-origin browser action. No bulk termination.
      const action = req.headers.get("x-webcode-action");
      const kill = action === "kill-terminal";
      if (site !== "same-origin" || (!kill && action !== "end-idle-shell") ||
          req.headers.get("content-type") !== "application/json") {
        return reply(403, { error: "Confirmation required" });
      }
      const body = await req.json().catch(() => null);
      if (typeof body?.key !== "string" || !/^[\w-]+$/.test(body.key) ||
          !Number.isSafeInteger(body.startedAt) || (!kill && ![body.pid, body.lastOutput].every(Number.isSafeInteger))) {
        return reply(400, { error: "Invalid session" });
      }
      // Inspect again, then read WTx last so a client that reconnected
      // during the slower ps/lsof queries is seen before deletion.
      const owner = previous && (await list(previous)).some(s => !s.exited && s.key === body.key) ? previous : port;
      if (kill) {
        const current = (await list(owner)).find(s => s.key === body.key);
        if (!current || current.exited || !current.clients || current.startedAt !== body.startedAt) {
          return reply(409, { error: "Terminal changed or disconnected. Check the session and try again." });
        }
      } else {
        const ps = await probe(owner);
        const fresh = snapshot(await list(owner), ps).sessions.find(s => s.key === body.key);
        if (fresh?.status !== "idle" || fresh.startedAt !== body.startedAt ||
            fresh.lastOutput !== body.lastOutput || fresh.processes[0].pid !== body.pid) {
          return reply(409, { error: "Session changed or is no longer idle. Refresh and check again." });
        }
      }
      const result = await request(sessionsUrl(owner) + "/" + body.key, "DELETE");
      if (!result.ok) throw new Error("WTx refused to end session");
      cached = undefined;
      return reply(200, { ok: true });
    } catch {
      return reply(502, { error: "Could not verify the terminal session with WTx." });
    }
  };
}
