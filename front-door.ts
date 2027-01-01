/**
 * The stable front door (the port portless / tailscale point at).
 *
 *  - `<base>_vscode/*` -> code-server, `<base>_wtx/*` -> wtx (HTTP + WebSocket)
 *  - built assets and the canonical repository shell are served natively
 *  - everything else (SPA routes, /api/*, status socket) goes to the backend:
 *    the live Vite dev server when `.dev-server.json` names one (and the
 *    request has no `?prod=1`), otherwise the internal `vite preview`.
 *
 * Dev start/stop never touches this process, so the services behind it
 * (portless, tailscale serve, wtx, code-server) stay up.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { hasPreviousSession } from "./terminal-sessions";
import { checkoutIdentity, envSeedSource, type ProvisionResult, type RepoSpec } from "./provision";

export const DEV_FILE = ".dev-server.json";

// Leave redirects, legacy URL handling and API routes to the gateway.
export function isShellPath(pathname: string, base: string): boolean {
  return pathname === base || pathname === "/" || pathname === base + "_dev/" ||
    pathname === base + "_dev" || pathname.startsWith(base + "gh/");
}

type Upstream = { url: URL; protocols: string[] };

// Cache only a successful live client's folder, never Git state, errors, or
// progress. A replaced checkout must join any clone/setup in the gateway.
export class CheckoutCache {
  private entries = new Map<string, { folder: string; spec: RepoSpec; identity: string; expires: number }>();

  remember(key: string, result: ProvisionResult, identity: string, now = Date.now()) {
    if (!result.ok || !result.existed || result.git || !identity) return;
    this.entries.delete(key);
    if (this.entries.size >= 128) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, { folder: result.folder, spec: result.spec, identity, expires: now + 60_000 });
  }

  get(key: string, now = Date.now()) {
    const entry = this.entries.get(key);
    if (!entry) return;
    const { folder, spec, expires, identity } = entry;
    if (now >= expires || checkoutIdentity(folder) !== identity || envSeedSource(spec, folder)) {
      this.entries.delete(key);
      return;
    }
    return folder;
  }
}

// Only the gateway can populate the working directory. Encode before inserting
// it into HTML, and never let a browser or proxy reuse a personalized response.
export function withCheckout(shell: Response, folder: string): Response {
  shell.headers.set("Cache-Control", "private, no-store");
  return new HTMLRewriter().on("#term", {
    element(node) {
      node.setAttribute("data-checkout", encodeURIComponent(folder));
    },
  }).transform(shell);
}

/** Only Vite's content-hashed assets can safely outlive the current build. */
export function staticResponse(file: string, acceptEncoding: string | null): Response {
  const source = Bun.file(file);
  if (path.basename(path.dirname(file)) !== "assets" || !/-[\w-]{8}\.(js|css)$/.test(file)) {
    return new Response(source, file.endsWith(".html") ? { headers: { "Cache-Control": "no-cache" } } : undefined);
  }
  const headers = new Headers({
    "Cache-Control": "private, max-age=31536000, immutable",
    "Content-Type": source.type,
    Vary: "Accept-Encoding",
  });
  const gzip = acceptEncoding?.split(",").some(value => value.trim().toLowerCase() === "gzip");
  if (gzip && existsSync(file + ".gz")) {
    headers.set("Content-Encoding", "gzip");
    return new Response(Bun.file(file + ".gz"), { headers });
  }
  return new Response(source, { headers });
}

export function startFrontDoor(opts: {
  root: string;
  port: number;
  base: string; // "/" or "/prefix/"
  vscodePort: number;
  wtxPort: number;
  previousWtxPort?: number;
  previewPort: number;
}) {
  const { root, base } = opts;
  const dist = path.join(root, SERVICE_DIST);
  const devFile = path.join(root, DEV_FILE);
  const checkouts = new CheckoutCache();

  // On macOS even a shallow root watch can receive events for the whole tree.
  // Poll just the marker, keeping all marker I/O off the request path.
  let devPort: number | null = null;
  let devStamp: string | undefined;
  const pollDev = () => {
    try {
      const file = statSync(devFile, { throwIfNoEntry: false });
      const stamp = file && `${file.ino}:${file.mtimeMs}:${file.ctimeMs}:${file.size}`;
      if (stamp === devStamp) return;
      if (!file) {
        devStamp = undefined;
        devPort = null;
        return;
      }
      const { port, pid } = JSON.parse(readFileSync(devFile, "utf8"));
      devStamp = stamp;
      try {
        process.kill(pid, 0);
        devPort = Number(port) || null;
      } catch {
        devPort = null; // stale file: that dev process is gone
      }
    } catch {
      devStamp = undefined; // retry a partial write on the next tick
      devPort = null;
    }
  };
  pollDev();

  const local = (port: number, u: URL) => new URL(u.pathname + u.search, `http://127.0.0.1:${port}`);

  const route = (u: URL, useDev: boolean): number => {
    if (u.pathname.startsWith(`${base}_vscode/`)) return opts.vscodePort;
    if (u.pathname.startsWith(`${base}_wtx/`)) return opts.wtxPort;
    return useDev && devPort ? devPort : opts.previewPort;
  };

  const staticFile = (u: URL, req: Request): Response | null => {
    const shell = (req.method === "GET" || req.method === "HEAD") && isShellPath(u.pathname, base);
    let rel = shell ? "/index.html" : decodeURIComponent(u.pathname);
    if (base !== "/" && rel.startsWith(base)) rel = rel.slice(base.length - 1);
    const file = path.join(dist, rel);
    if (!file.startsWith(dist + path.sep) || !existsSync(file) || !statSync(file).isFile()) return null;
    return staticResponse(file, req.headers.get("accept-encoding"));
  };

  const server = Bun.serve<Upstream>({
    hostname: "127.0.0.1",
    port: opts.port,
    idleTimeout: 0, // SSE / long-lived sockets
    async fetch(req, srv) {
      const u = new URL(req.url);
      const useDev = !u.searchParams.has("prod");
      let port = route(u, useDev);
      if (opts.previousWtxPort && u.pathname.startsWith(`${base}_wtx/`) &&
          req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        try {
          if (await hasPreviousSession(opts.previousWtxPort, u)) port = opts.previousWtxPort;
        } catch {
          return new Response("Could not verify existing terminal sessions", { status: 503 });
        }
      }
      const target = local(port, u);

      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const protocols = (req.headers.get("sec-websocket-protocol") ?? "")
          .split(",").map((s) => s.trim()).filter(Boolean);
        const ok = srv.upgrade(req, {
          data: { url: new URL(target.href.replace(/^http/, "ws")), protocols },
          headers: protocols[0] ? { "Sec-WebSocket-Protocol": protocols[0] } : undefined,
        });
        return ok ? undefined : new Response("upgrade failed", { status: 400 });
      }

      if (port === opts.previewPort) {
        const hit = staticFile(u, req);
        if (hit && req.method === "GET" && u.pathname.startsWith(base + "gh/")) {
          const folder = checkouts.get(u.pathname.slice((base + "gh/").length));
          if (folder) return withCheckout(hit, folder);
        }
        if (hit) return hit;
      }
      const send = async (t: URL) => {
        const res = await fetch(t, {
          method: req.method,
          headers: req.headers,
          body: req.body,
          redirect: "manual",
          // @ts-expect-error bun/undici streaming request bodies
          duplex: "half",
        });
        // Bun's fetch() decompresses the body automatically; forwarding the
        // upstream content-encoding/content-length/transfer-encoding headers
        // causes reverse proxies (e.g. Tailscale Serve) to abort the stream.
        const headers = new Headers(res.headers);
        headers.delete("content-encoding");
        headers.delete("content-length");
        headers.delete("transfer-encoding");
        const identity = headers.get("x-webcode-ready");
        headers.delete("x-webcode-ready");
        if (port === opts.previewPort && req.method === "GET" && res.ok && identity &&
            u.pathname.startsWith(base + "api/repo/")) {
          const line = await res.text();
          const { result } = JSON.parse(line);
          checkouts.remember(u.pathname.slice((base + "api/repo/").length), result, identity);
          return new Response(line, { headers });
        }
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
      };
      try {
        return await send(target);
      } catch (e) {
        // Dev server died without cleaning up: drop the override, serve prod.
        if (port === devPort) {
          devPort = null;
          return send(local(opts.previewPort, u)).catch(() => new Response("bad gateway", { status: 502 }));
        }
        return new Response(`bad gateway: ${(e as Error).message}`, { status: 502 });
      }
    },
    websocket: {
      open(ws) {
        const { url, protocols } = ws.data;
        const up = new WebSocket(url, protocols);
        up.binaryType = "arraybuffer";
        const queue: (string | ArrayBuffer)[] = [];
        (ws.data as any).up = up;
        (ws.data as any).queue = queue;
        up.onopen = () => queue.splice(0).forEach((m) => up.send(m));
        up.onmessage = (e) => ws.send(e.data as string | ArrayBuffer);
        up.onclose = () => ws.close();
        up.onerror = () => ws.close();
      },
      message(ws, msg) {
        const { up, queue } = ws.data as any;
        const m = typeof msg === "string" ? msg : (msg.buffer.slice(msg.byteOffset, msg.byteOffset + msg.byteLength) as ArrayBuffer);
        if (up.readyState === WebSocket.OPEN) up.send(m);
        else queue.push(m);
      },
      close(ws) {
        (ws.data as any).up?.close();
      },
    },
  });
  const timer = setInterval(pollDev, 2_000);
  timer.unref();
  return {
    port: server.port,
    stop(closeActiveConnections?: boolean) {
      clearInterval(timer);
      return server.stop(closeActiveConnections);
    },
  };
}

// Keep local Vite builds from replacing the mounted service bundle.
export const SERVICE_DIST = "service-dist";
