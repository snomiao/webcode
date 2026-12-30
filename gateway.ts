/**
 * The shell's API gateway, written against the Fetch API so it runs both
 * inside `Bun.serve` (dev-server.ts) and inside Vite's preview server
 * (vite.config.ts, via a small Node adapter).
 *
 *   GET  <base>__config                     server home dir + ws root
 *   GET  <base>api/vscode/status            lazy VS Code lifecycle
 *   POST <base>api/vscode/start|stop
 *   GET  <base>api/system/stats             host CPU/RAM/swap/disk
 *   GET/POST <base>api/terminals            list sessions / end one idle shell
 *   *    <base>api/repo/<owner>/<repo>/tree/<branch>   provision (see below)
 *   GET  <base>api/watch/<spec>             SSE git status (POST ?refresh)
 *   WS   <base>api/watch-ws                 multiplexed git status socket
 *
 * Unprefixed requests are mapped onto the base (see `normalizeUrl`), and
 * legacy repo URLs get a 308 (repo-route.ts).
 */

import os from "node:os";
import path from "node:path";
import {
  checkoutIdentity,
  createBranch,
  createRepo,
  parseSpec,
  provision,
  refreshStatus,
  statusOf,
  watchStatus,
} from "./provision";
import { legacyRepoRedirect } from "./repo-route";
import { getSystemStats } from "./system-stats";
import { createSessionManager } from "./terminal-sessions";
import { getVscodeStatus, startVscodeServer, stopVscodeServer } from "./vscode-server";

/** The minimum a WebSocket needs for the watch socket (Bun's and `ws`'s both fit). */
export type WatchSocket = { send(data: string): void; readonly readyState: number };

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

export function createGateway(base: string) {
  const bare = base.slice(0, -1);
  const terminals = createSessionManager(Number(process.env.TERMINAL_WS_PORT || 3004),
    undefined, Number(process.env.WEBCODE_PREVIOUS_WTX_PORT) || undefined);

  /** The base exists for the Tailscale mount; locally the app answers at the root too. */
  const normalizeUrl = (url: URL): URL => {
    if (base === "/") return url;
    const p = url.pathname;
    if (p === bare || p.startsWith(base)) return url;
    const out = new URL(url);
    out.pathname = bare + p;
    return out;
  };

  /** Legacy-URL redirect, applied before anything else (GET/HEAD only). */
  const redirect = (req: Request): Response | null => {
    if (req.method !== "GET" && req.method !== "HEAD") return null;
    const u = new URL(req.url);
    const to = legacyRepoRedirect(u.pathname + u.search, base);
    return to ? new Response(null, { status: 308, headers: { Location: to } }) : null;
  };

  /** Returns a Response for gateway routes, or null to fall through to the app. */
  async function fetch(req: Request): Promise<Response | null> {
    const hop = redirect(req);
    if (hop) return hop;
    const url = normalizeUrl(new URL(req.url));
    const p = url.pathname;

    if (p === `${base}__config`) {
      // `wsRoot` is joined server-side so the client never mixes separators
      // on Windows. Matches the base used by provision.ts (folderFor).
      return json(200, { home: os.homedir(), wsRoot: path.join(os.homedir(), "ws") });
    }

    if (p.startsWith(`${base}api/vscode/`)) {
      const noStore = { "Cache-Control": "no-store" };
      try {
        const action = p.slice(`${base}api/vscode/`.length).replace(/^\/+/, "");
        if (action === "status" && req.method === "GET") return json(200, await getVscodeStatus(), noStore);
        if (action === "start" && req.method === "POST") {
          const r = await startVscodeServer();
          return json(r.ok ? 200 : 502, r, noStore);
        }
        if (action === "stop" && req.method === "POST") {
          const r = await stopVscodeServer();
          return json(r.ok ? 200 : 500, r, noStore);
        }
        return json(404, { ok: false, error: "expected GET /api/vscode/status or POST /api/vscode/start|stop" }, noStore);
      } catch (e) {
        return json(500, { ok: false, error: String(e) }, noStore);
      }
    }

    if (p === `${base}api/terminals`) return terminals(req);

    if (p === `${base}api/system/stats`) {
      const noStore = { "Cache-Control": "no-store" };
      if (req.method !== "GET") return json(405, { error: "method not allowed" }, noStore);
      try {
        return json(200, await getSystemStats(), noStore);
      } catch (e) {
        return json(500, { error: String(e) }, noStore);
      }
    }

    // GET  /api/repo/<spec>              -> provision (`?stream=1` streams NDJSON progress)
    // POST /api/repo/<spec>?create=1     -> create the branch locally off the default branch
    // POST /api/repo/<spec>?createRepo=1 -> `gh repo create --private` + fresh local repo
    // POST /api/repo/<spec>?recover=1    -> back up a populated folder with no .git, then provision
    if (p.startsWith(`${base}api/repo/`)) {
      try {
        const spec = parseSpec(decodeURIComponent(p.slice(`${base}api/repo/`.length)));
        if (!spec) return json(400, { ok: false, error: "expected /api/repo/<owner>/<repo>/tree/<branch>" });
        const q = url.searchParams;
        const isPost = req.method === "POST";
        const isCreate = isPost && q.get("create") === "1";
        const isCreateRepo = isPost && q.get("createRepo") === "1";
        const recover = isPost && q.get("recover") === "1";
        if (!isCreate && !isCreateRepo && q.get("stream") === "1") {
          // NDJSON progress lines, then one {type:"result"}. Pings keep
          // proxies from dropping the connection during a quiet install.
          const enc = new TextEncoder();
          const live = !isPost && q.get("status") === "live";
          // Decide whether this is a single cacheable result before sending
          // headers. A clone's very first progress line still streams immediately.
          let firstLine!: (identity?: string) => void;
          const first = new Promise<string | undefined>(resolve => { firstLine = resolve; });
          let cancelled = false;
          const body = new ReadableStream<Uint8Array>({
            async start(ctrl) {
              const line = (o: object, identity?: string) => {
                firstLine(identity);
                if (!cancelled) ctrl.enqueue(enc.encode(`${JSON.stringify(o)}\n`));
              };
              const ping = setInterval(() => line({ type: "ping" }), 15_000);
              try {
                const result = await provision(spec, recover, (pr) => line({ type: "progress", ...pr }), live ? "live" : "inline");
                const identity = live && result.ok && result.existed && !result.git ? checkoutIdentity(result.folder) : undefined;
                line({ type: "result", result }, identity);
              } catch (e) {
                line({ type: "result", result: { ok: false, error: String(e) } });
              } finally {
                clearInterval(ping);
                if (!cancelled) ctrl.close();
              }
            },
            cancel() { cancelled = true; },
          });
          const identity = live ? await first : undefined;
          return new Response(body, {
            headers: {
              ...(identity ? { "X-Webcode-Ready": identity } : {}),
              "Content-Type": "application/x-ndjson",
              "Cache-Control": "no-cache",
              "X-Accel-Buffering": "no",
            },
          });
        }
        const result = isCreateRepo
          ? await createRepo(spec)
          : isCreate
            ? await createBranch(spec)
            : await provision(spec, recover);
        return json(result.ok ? 200 : 502, result);
      } catch (e) {
        return json(500, { ok: false, error: String(e) });
      }
    }

    // GET /api/watch/<spec>: SSE git status on every change, plus an initial
    // snapshot and heartbeats. POST ?refresh forces a re-check.
    if (p.startsWith(`${base}api/watch/`)) {
      const spec = parseSpec(decodeURIComponent(p.slice(`${base}api/watch/`.length)));
      if (!spec) return new Response("expected /api/watch/<owner>/<repo>/tree/<branch>", { status: 400 });
      if (req.method === "POST" && url.searchParams.has("refresh")) {
        refreshStatus(spec);
        return new Response(null, { status: 204 });
      }
      const enc = new TextEncoder();
      let stop: (() => Promise<void>) | null = null;
      let hb: ReturnType<typeof setInterval> | undefined;
      let closed = false;
      let onAbort: () => void;
      const teardown = () => {
        if (closed) return;
        closed = true;
        req.signal.removeEventListener("abort", onAbort);
        clearInterval(hb);
        void stop?.();
      };
      const body = new ReadableStream<Uint8Array>({
        async start(ctrl) {
          const write = (s: string) => {
            if (!closed) ctrl.enqueue(enc.encode(s));
          };
          const send = (status: unknown) => write(`data: ${JSON.stringify(status)}\n\n`);
          onAbort = () => {
            teardown();
            ctrl.close();
          };
          if (req.signal.aborted) return onAbort();
          req.signal.addEventListener("abort", onAbort);
          const initial = await statusOf(spec);
          if (closed) return;
          if (initial) send(initial);
          try {
            stop = await watchStatus(spec, (ev) => { if (ev.status) send(ev.status); });
          } catch {
            // worktree not provisioned / watcher unavailable: snapshot only.
          }
          if (closed) {
            await stop?.();
            return;
          }
          hb = setInterval(() => write(": ping\n\n"), 25_000);
        },
        cancel: teardown,
      });
      return new Response(body, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    }

    return null;
  }

  /** True when this upgrade request is the git-status socket. */
  const isWatchSocket = (url: URL) => normalizeUrl(url).pathname === `${base}api/watch-ws`;

  /**
   * One handler per watch-socket connection: {type:'sub'|'unsub', rel} in,
   * {rel, status} out. Watchers are deduped server-side per worktree
   * (provision.watchStatus), so many tabs cost one watcher per repo.
   */
  function watchSocket(ws: WatchSocket) {
    const OPEN = 1;
    type Subscription = { stop?: () => Promise<void> };
    const subs = new Map<string, Subscription>();
    let closed = false;
    return {
      async message(data: string) {
        if (closed) return;
        let m: { type?: string; rel?: string };
        try {
          m = JSON.parse(data);
        } catch {
          return;
        }
        const rel = String(m.rel ?? "");
        const spec = parseSpec(rel);
        if (!spec) return;
        if (m.type === "sub") {
          if (subs.has(rel)) return;
          // Reserve before awaiting. Unsub + resub gives the same path a new owner.
          const sub: Subscription = {};
          subs.set(rel, sub);
          const current = () => subs.get(rel) === sub;
          const send = (msg: object) => {
            if (current() && ws.readyState === OPEN) ws.send(JSON.stringify({ rel, ...msg }));
          };
          try {
            const initial = await statusOf(spec);
            if (!current()) return;
            if (initial) send({ activity: false, status: initial });
            const stop = await watchStatus(spec, send);
            if (current()) sub.stop = stop;
            else await stop();
          } catch {
            // not provisioned / watcher unavailable: snapshot only.
            if (current()) subs.delete(rel);
          }
        } else if (m.type === "unsub") {
          const sub = subs.get(rel);
          subs.delete(rel);
          await sub?.stop?.();
        }
      },
      async close() {
        closed = true;
        const active = [...subs.values()];
        subs.clear();
        await Promise.all(active.map(sub => sub.stop?.()));
      },
    };
  }

  return { fetch, normalizeUrl, isWatchSocket, watchSocket, close: () => void stopVscodeServer() };
}
