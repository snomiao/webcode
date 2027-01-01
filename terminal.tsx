/**
 * Web-terminal UI (`?ui=wtx`, and the left/default pane of `?ui=both`).
 * Mounts the wtx React xterm terminal, connected to the wtx PTY server
 * proxied at `/_wtx/`, opened in the same local worktree the gateway
 * provisioned.
 *
 * The shell owns repository status and the optional VS Code pane.
 * Re-rendering those props keeps the same WTx component and PTY connection.
 */

import { StatusPlugins } from "./status-plugins";
import { appPath } from "./app-base";

import "@xterm/xterm/css/xterm.css";
import { StrictMode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { WTx, type TerminalRenderer } from "./lib/wtx/lib/wtx-react/src";
import { attachWebgpu, type GpuState } from "./webgpu";
import { offerMouseRecovery, setRecoveredMouse, terminalKey, verifyCodex } from "./terminal-mouse";
import type { Terminal } from "@xterm/xterm";
import type { GitStatus } from "./provision-client";

interface VscodeStatusResponse {
  running: boolean;
  starting: boolean;
  managed: boolean;
  port: number;
}

interface SystemStatsResponse {
  cpu: number | null;
  ram: number | null;
  swap: number | null;
  disk: number | null;
}

interface SystemStatsSample extends SystemStatsResponse {
  t: number;
  vscodeRamMb?: number | null;
}

type ResourceKey = keyof SystemStatsResponse;

const RESOURCE_META: { key: ResourceKey; label: string; color: string }[] = [
  { key: "cpu", label: "CPU", color: "#f0a04b" },
  { key: "ram", label: "RAM", color: "#ff7b72" },
  { key: "swap", label: "Swap", color: "#d2a8ff" },
  { key: "disk", label: "Disk", color: "#ffd479" },
];

const HIGH_USAGE_THRESHOLD = 80;
// Keep up to 1 hour of 5s samples for the log-scaled "recent-ago" X axis.
const STATS_HISTORY_LIMIT = 720;
const MIN_LOG_SPAN_SEC = 60;

function ResourceSparkline({
  history,
  activeKeys,
}: {
  history: SystemStatsSample[];
  activeKeys: ResourceKey[];
}) {
  const width = 56;
  const height = 14;
  const padY = 1.5;
  const plotH = height - padY * 2;
  const yFor = (pct: number) => padY + plotH * (1 - Math.max(0, Math.min(100, pct)) / 100);
  const thresholdY = yFor(HIGH_USAGE_THRESHOLD);

  const now = history[history.length - 1]?.t ?? Date.now();
  const oldest = history[0]?.t ?? now;
  const maxAgeSec = Math.max(MIN_LOG_SPAN_SEC, (now - oldest) / 1000);
  const maxLog = Math.log1p(maxAgeSec);
  // Log-scaled recent-ago X axis: now (age=0) on the right, older compressed to the left.
  const xFor = (t: number) => {
    const ageSec = Math.max(0, (now - t) / 1000);
    return width * (1 - Math.log1p(ageSec) / maxLog);
  };

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      aria-hidden="true"
      style={{ display: "block", flexShrink: 0 }}
    >
      <line
        x1={0}
        y1={thresholdY}
        x2={width}
        y2={thresholdY}
        stroke="rgba(255, 212, 121, 0.35)"
        strokeWidth={0.75}
        strokeDasharray="2 2"
      />
      {activeKeys.map((key) => {
        const meta = RESOURCE_META.find((m) => m.key === key)!;
        const pts: string[] = [];
        for (const sample of history) {
          const val = sample[key];
          if (val == null) continue;
          pts.push(`${xFor(sample.t).toFixed(1)},${yFor(val).toFixed(1)}`);
        }
        if (pts.length === 0) return null;
        if (pts.length === 1) {
          const lastVal = history[history.length - 1][key]!;
          const y = yFor(lastVal);
          return (
            <line
              key={key}
              x1={0}
              y1={y}
              x2={width}
              y2={y}
              stroke={meta.color}
              strokeWidth={1.25}
            />
          );
        }
        return (
          <polyline
            key={key}
            fill="none"
            stroke={meta.color}
            strokeWidth={1.25}
            strokeLinecap="round"
            strokeLinejoin="round"
            points={pts.join(" ")}
          />
        );
      })}
    </svg>
  );
}

const RENDERER_KEY = "webcode:terminal-renderer";

type Renderer = TerminalRenderer | "webgpu";

function initialRenderer(): Renderer {
  const param = new URLSearchParams(location.search).get("renderer");
  if (param === "dom" || param === "webgl" || param === "webgpu") return param;
  try {
    const saved = localStorage.getItem(RENDERER_KEY);
    if (saved === "dom" || saved === "webgl" || saved === "webgpu") return saved;
  } catch {
    /* storage blocked */
  }
  return "dom";
}

/** VS Code mark, monochrome so it follows the button's color. */
function VscodeIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M17.6 1.3 9 9.2 4.1 5.5 2 6.5v11l2.1 1 4.9-3.7 8.6 7.9L22 20.9V3.1l-4.4-1.8ZM4.4 15.2V8.8L7.6 12l-3.2 3.2Zm13.2 1.6L12.6 12l5-4.8v9.6Z" />
    </svg>
  );
}

const STATUS_BTN_STYLE = {
  flexShrink: 0,
  height: 18,
  padding: "0 8px",
  font: "inherit",
  color: "inherit",
  background: "transparent",
  border: "1px solid rgba(128, 128, 128, 0.5)",
  borderRadius: 3,
  cursor: "pointer",
} as const;

export interface TerminalPanel {
  visible: boolean;
  starting: boolean;
  toggle: () => void;
  stopped: () => void;
}

type TerminalProps = {
  cwd: string;
  session?: string;
  rel: string;
  git?: GitStatus;
  panel?: TerminalPanel;
  onReady: () => void;
};

function TerminalApp({ cwd, session, rel, git, panel, onReady }: TerminalProps) {
  // Prioritize the PTY handshake over the status socket, plugins and host
  // probes. Keep status controls working when the PTY is offline or hidden.
  const [killState, setKillState] = useState<"idle" | "first" | "final" | "busy" | "ended">("idle");
  const [killError, setKillError] = useState("");
  const target = useRef<{ key: string; startedAt: number } | null>(null);
  const killTerminal = async () => {
    setKillState("busy");
    setKillError("");
    try {
      if (killState === "idle") {
        const key = session || await terminalKey(cwd.replaceAll("\\", "/"));
        const res = await fetch(appPath("api/terminals") + "?summary", { cache: "no-store" });
        if (!res.ok) throw new Error("Cannot check terminal session");
        const snapshot: import("./terminal-sessions").SessionSnapshot = await res.json();
        const current = snapshot.sessions.find(s => s.key === key);
        if (!current) throw new Error("Terminal session not found");
        target.current = { key, startedAt: current.startedAt };
        setKillState("first");
        return;
      }
      const res = await fetch(appPath("api/terminals"), {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Webcode-Action": "kill-terminal" },
        body: JSON.stringify(target.current),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Could not kill terminal");
      setKillState("ended");
    } catch (error) {
      setKillError(error instanceof Error ? error.message : "Could not kill terminal");
      setKillState("idle");
    }
  };

  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) {
      onReady();
      return;
    }
    const fallback = window.setTimeout(() => setReady(true), 1500);
    return () => window.clearTimeout(fallback);
  }, [ready, onReady]);

  useEffect(() => {
    if (!rel) return;
    // Catch edits below the shallow watch after commands and on return.
    const refresh = () => {
      void fetch(appPath("api/watch/" + rel + "?refresh"), { method: "POST" }).catch(() => {});
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Enter" && !event.repeat) refresh();
    };
    window.addEventListener("focus", refresh);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [rel]);
  const [vscodeRunning, setVscodeRunning] = useState(false);
  const [vscodeStarting, setVscodeStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [statsHistory, setStatsHistory] = useState<SystemStatsSample[]>([]);
  const [vscodeMenuOpen, setVscodeMenuOpen] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const [renderer, setRenderer] = useState<Renderer>(initialRenderer);
  const [nativeRenderer, setNativeRenderer] = useState<TerminalRenderer>("dom");
  const [gpu, setGpu] = useState<GpuState>("loading");
  const [term, setTerm] = useState<Terminal>();
  // Focus once on mount. A slow terminal must not take focus from another pane or control.
  useEffect(() => {
    if (term && document.activeElement === document.body) term.focus();
  }, [term]);
  const [mouseRecovery, setMouseRecovery] = useState<"available" | "enabled">();
  const mouseCheck = useRef<AbortController>();
  const mouseOptOut = "webcode:mouse-off:" + (session || cwd);
  useEffect(() => () => mouseCheck.current?.abort(), [cwd, session]);

  const recoverMouse = async (current: Terminal, info: { bytes: number; modesRestored: boolean }) => {
    mouseCheck.current?.abort();
    const check = mouseCheck.current = new AbortController();
    // The negotiated size and the first live redraw can follow replay-end.
    // Give xterm a frame to settle before reading the visible prompt.
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    if (check.signal.aborted) return;
    if (!offerMouseRecovery(current, info)) {
      setMouseRecovery(undefined);
      return;
    }
    setMouseRecovery("available");
    try {
      if (sessionStorage.getItem(mouseOptOut)) return;
      const key = session || await terminalKey(cwd);
      const verified = await verifyCodex(current, key, async () => {
        const response = await fetch(appPath("api/terminals"), {
          cache: "no-store", signal: AbortSignal.any([check.signal, AbortSignal.timeout(8000)]),
        });
        if (!response.ok) throw new Error("Session information unavailable");
        return response.json();
      });
      if (verified && !check.signal.aborted) setRecoveredMouse(current, true, setMouseRecovery);
    } catch {
      // Missing inspection permissions, storage or network: keep the manual button.
    }
  };
  useEffect(() => {
    if (!term || !mouseRecovery) return;
    const subscription = term.onWriteParsed(() => {
      // The write callback can enable reporting in the same batch. Read
      // the latest state so an old subscription cannot hide the Undo button.
      const mode = term.modes.mouseTrackingMode;
      const normal = term.buffer.active.type === "normal";
      setMouseRecovery(state => normal && mode === (state === "enabled" ? "vt200" : "none")
        ? state : undefined);
    });
    return () => subscription.dispose();
  }, [term, mouseRecovery]);
  // WTx publishes its terminal after notifying us of the initial renderer.
  // Read it after mount and only accept the terminal belonging to this pane.
  const onRendererChange = useCallback((mode: TerminalRenderer) => {
    setNativeRenderer(mode);
    queueMicrotask(() => {
      const current = (window as Window & { __term?: Terminal }).__term;
      if (current?.element && host.current?.contains(current.element)) setTerm(current);
    });
  }, []);
  useLayoutEffect(() => {
    if (!ready || renderer !== "webgpu" || nativeRenderer !== "dom") return;
    if (term) return attachWebgpu(term, setGpu);
    setGpu("unavailable");
  }, [ready, renderer, nativeRenderer, term]);

  const activeRenderer = renderer === "webgpu" && gpu === "active" ? "webgpu" : nativeRenderer;
  const chooseRenderer = (next: Renderer) => {
    setRenderer(next);
    try {
      localStorage.setItem(RENDERER_KEY, next);
    } catch {
      /* storage blocked: the choice lasts for this page only */
    }
  };

  const refreshVscodeStatus = useCallback(async () => {
    try {
      const res = await fetch(appPath("api/vscode/status"), { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as VscodeStatusResponse;
      setVscodeRunning(Boolean(data.running));
      setVscodeStarting(Boolean(data.starting));
      if (!data.running) setStopError(null);
    } catch {
      /* ignore transient fetch errors */
    }
  }, []);

  const refreshSystemStats = useCallback(async () => {
    try {
      const res = await fetch(appPath("api/system/stats"), { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as SystemStatsResponse;
      setStatsHistory((prev) => [...prev.slice(-(STATS_HISTORY_LIMIT - 1)), { ...data, t: Date.now() }]);
    } catch {
      /* ignore transient fetch errors */
    }
  }, []);

  // Poll VS Code running status and host resource stats so the status bar
  // always warns if VS Code is running or if CPU/RAM/Swap/Disk exceeds 80%.
  useEffect(() => {
    if (!ready) return;
    void refreshSystemStats();
    const interval = window.setInterval(() => {
      if (!document.hidden) {
        void refreshVscodeStatus();
        void refreshSystemStats();
      }
    }, 5_000);
    const onVis = () => {
      if (!document.hidden) {
        void refreshVscodeStatus();
        void refreshSystemStats();
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [ready, refreshVscodeStatus, refreshSystemStats]);

  // Refresh once on mount and when a VS Code start attempt finishes.
  useEffect(() => {
    if (ready && !panel?.starting) void refreshVscodeStatus();
  }, [ready, panel?.starting, refreshVscodeStatus]);

  const handleStopVscode = async () => {
    if (stopping) return;
    setStopping(true);
    setStopError(null);
    try {
      const res = await fetch(appPath("api/vscode/stop"), { method: "POST" });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        running?: boolean;
        error?: string;
      };
      setVscodeRunning(Boolean(data.running));
      if (!data.running) {
        panel?.stopped();
      } else if (data.error) {
        setStopError(data.error);
      }
    } catch (e) {
      setStopError(e instanceof Error ? e.message : String(e));
    } finally {
      setStopping(false);
      void refreshVscodeStatus();
    }
  };

  const inSplitShell = !!panel;
  const panelVisible = panel?.visible;
  const handleTogglePanel = panel?.toggle;
  const busyStarting = panel?.starting || vscodeStarting;
  const latestStats = statsHistory[statsHistory.length - 1] ?? null;
  const highResources = latestStats
    ? RESOURCE_META.filter((m) => {
        const v = latestStats[m.key];
        return v !== null && v > HIGH_USAGE_THRESHOLD;
      })
    : [];
  const criticalResource = highResources.some((m) => (latestStats?.[m.key] ?? 0) >= 90);
  const statsTooltip = latestStats
    ? `${RESOURCE_META.map((m) => `${m.label}: ${latestStats[m.key] != null ? `${latestStats[m.key]}%` : "n/a"}`).join(" · ")} (log-scaled recent-ago)`
    : "";

  return (
    <div style={{ display: "flex", flexDirection: "column", width: "100%", height: "100%" }}>
      <div ref={host} style={{ flex: 1, minHeight: 0 }}>
        {killState === "ended" ? (
          <div style={{ color: "#ccc", padding: 16 }}>Terminal killed. <a href={session ? appPath("_dev/") : location.href}>
            {session ? "View sessions" : "Open terminal"}
          </a></div>
        ) : <WTx
          wsUrl={appPath("_wtx/")}
          cwd={cwd}
          session={session}
          renderer={renderer === "webgl" ? "webgl" : "dom"}
          onRendererChange={onRendererChange}
          onReplayEnd={recoverMouse}
          onActivity={ready ? undefined : () => setReady(true)}
        />}
        {(killState === "first" || killState === "final") && (
          <dialog key={killState} ref={(dialog) => { if (dialog && !dialog.open) dialog.showModal(); }}
            aria-labelledby="kill-question" onCancel={() => setKillState("idle")}
            onKeyDown={(event) => { if (event.repeat && event.key === "Enter") event.preventDefault(); }}
            style={{ background: "#202020", color: "#eee", border: "1px solid #666", borderRadius: 6 }}>
            <strong id="kill-question">
              {killState === "first" ? "Kill this terminal?" : "Final confirmation — kill now?"}
            </strong>
            <p>{killState === "first" ? "This stops the shell for all tabs sharing this session." : "Running programs may lose unsaved work."}</p>
            <p style={{ overflowWrap: "anywhere" }}>{session || cwd}</p>
            <button autoFocus onClick={() => killState === "first" ? setKillState("final") : void killTerminal()}>Yes</button>{" "}
            <button onClick={() => setKillState("idle")}>Cancel</button>
          </dialog>
        )}
      </div>
      <div
        data-wtx-status-bar
        style={{
          flex: "0 0 auto",
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "2px 8px",
          background: "#181818",
          borderTop: "1px solid #2b2b2b",
          font: '12px/18px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
          color: "#ccc",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, overflowX: "auto", whiteSpace: "nowrap" }}>
          {ready && rel && <StatusPlugins git={git} rel={rel} />}
          {latestStats && (
            <span
              data-testid="system-usage-status"
              title={statsTooltip}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                height: 18,
                padding: "0 6px",
                borderRadius: 3,
                background: criticalResource
                  ? "#5c1b1b"
                  : highResources.length > 0
                    ? "#5a4200"
                    : "rgba(128, 128, 128, 0.15)",
                color: criticalResource
                  ? "#ffb3b3"
                  : highResources.length > 0
                    ? "#ffd479"
                    : "inherit",
                border: `1px solid ${
                  criticalResource
                    ? "#b53c3c"
                    : highResources.length > 0
                      ? "#9e7500"
                      : "rgba(128, 128, 128, 0.35)"
                }`,
                fontWeight: highResources.length > 0 ? 500 : 400,
              }}
            >
              <ResourceSparkline
                history={statsHistory}
                activeKeys={RESOURCE_META.map((m) => m.key)}
              />
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                {RESOURCE_META.map((m) => {
                  const v = latestStats[m.key];
                  if (v === null) return null;
                  const high = v > HIGH_USAGE_THRESHOLD;
                  return (
                    <span
                      key={m.key}
                      style={{
                        color: high ? m.color : undefined,
                        opacity: high ? 1 : 0.8,
                        fontWeight: high ? 600 : 400,
                      }}
                    >
                      {m.label} {v}%
                    </span>
                  );
                })}
              </span>
            </span>
          )}
        </div>
        {killError && <span role="alert" style={{ color: "#ffaca5" }}>{killError}</span>}
        {killState !== "ended" && (
          <button type="button" data-testid="terminal-kill" disabled={killState !== "idle"}
            style={{ ...STATUS_BTN_STYLE, color: "#ffaca5" }} onClick={() => void killTerminal()}>
            Kill terminal
          </button>
        )}
        <a href={appPath("_dev/")} target={session ? "_self" : "_blank"} rel="noopener"
          title="Manage terminal sessions" style={{ color: "inherit", textDecoration: "none" }}>Sessions</a>
        <select
          aria-label="Terminal renderer"
          data-testid="terminal-renderer"
          data-active={activeRenderer}
          value={renderer}
          onChange={e => {
            chooseRenderer(e.target.value as Renderer);
            term?.focus();
          }}
          title="Terminal renderer. Choose DOM for page readers and text extensions."
          style={{ ...STATUS_BTN_STYLE, padding: "0 3px", colorScheme: "dark" }}
        >
          <option value="dom">DOM</option>
          <option value="webgpu">{renderer === "webgpu" && gpu !== "active"
            ? gpu === "loading" ? "DOM → WebGPU" : "DOM (WebGPU unavailable)"
            : "WebGPU"}</option>
          <option value="webgl">{renderer === "webgl" && nativeRenderer !== "webgl"
            ? "DOM (WebGL unavailable)" : "WebGL"}</option>
        </select>
        {term && mouseRecovery && (
          <button
            type="button"
            data-testid="restore-terminal-mouse"
            style={STATUS_BTN_STYLE}
            title={mouseRecovery === "enabled"
              ? "Stop forwarding wheel events and clicks to this program"
              : "For a full-screen program still running after reconnect. Forward wheel events and clicks to it in this tab."}
            onMouseDown={event => event.preventDefault()}
            onClick={() => {
              mouseCheck.current?.abort();
              const enable = mouseRecovery === "available";
              if (!setRecoveredMouse(term, enable, setMouseRecovery)) return;
              try {
                if (enable) sessionStorage.removeItem(mouseOptOut);
                else sessionStorage.setItem(mouseOptOut, "1");
              } catch { /* a storage restriction affects only the next refresh */ }
              term.focus();
            }}
          >
            {mouseRecovery === "enabled" ? "Undo mouse restore" : "Restore mouse"}
          </button>
        )}
        {(inSplitShell || vscodeRunning) && (
          <span
            data-testid="vscode-menu"
            style={{ position: "relative", display: "inline-flex", flexShrink: 0 }}
            onMouseEnter={() => setVscodeMenuOpen(true)}
            onMouseLeave={() => setVscodeMenuOpen(false)}
          >
            <button
              type="button"
              data-testid="vscode-toggle"
              disabled={!inSplitShell || busyStarting}
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleTogglePanel}
              onFocus={() => setVscodeMenuOpen(true)}
              aria-label={panelVisible ? "Hide VS Code" : "Show VS Code"}
              style={{
                ...STATUS_BTN_STYLE,
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                padding: "0 5px",
                color: vscodeRunning ? "#ffd479" : "inherit",
                borderColor: vscodeRunning ? "#9e7500" : STATUS_BTN_STYLE.border,
                background: panelVisible ? "rgba(0, 122, 204, 0.35)" : "transparent",
                cursor: !inSplitShell || busyStarting ? "default" : "pointer",
              }}
            >
              <VscodeIcon />
              {busyStarting && <span>…</span>}
            </button>
            {vscodeMenuOpen && (
              <span
                data-testid="vscode-menu-popover"
                style={{
                  position: "absolute",
                  right: 0,
                  bottom: "100%",
                  paddingBottom: 4, // hover bridge between icon and popover
                  zIndex: 20,
                }}
              >
                <span
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    padding: 8,
                    minWidth: 180,
                    background: "#252526",
                    border: "1px solid #454545",
                    borderRadius: 4,
                    boxShadow: "0 4px 12px rgba(0, 0, 0, 0.5)",
                    whiteSpace: "nowrap",
                  }}
                >
                  <span data-testid="vscode-running-warning" style={{ color: vscodeRunning ? "#ffd479" : "#aaa" }} title={stopError ?? undefined}>
                    {busyStarting
                      ? "Starting VS Code…"
                      : vscodeRunning
                        ? `⚠ VS Code server running${latestStats?.vscodeRamMb != null ? ` · ${latestStats.vscodeRamMb}MB` : ""}`
                        : "VS Code server stopped"}
                  </span>
                  {stopError && <span style={{ color: "#ffb3b3" }}>{stopError}</span>}
                  {inSplitShell && (
                    <button
                      type="button"
                      data-testid="vscode-panel-toggle"
                      disabled={busyStarting}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={handleTogglePanel}
                      style={{ ...STATUS_BTN_STYLE, cursor: busyStarting ? "default" : "pointer" }}
                    >
                      {panelVisible ? "Hide VS Code" : "Show VS Code"}
                    </button>
                  )}
                  {vscodeRunning && (
                    <button
                      type="button"
                      data-testid="vscode-stop"
                      disabled={stopping}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => void handleStopVscode()}
                      title="Stop the background VS Code server"
                      style={{
                        ...STATUS_BTN_STYLE,
                        borderColor: "#9e7500",
                        color: "#ffd479",
                        cursor: stopping ? "default" : "pointer",
                      }}
                    >
                      {stopping ? "Stopping…" : "Stop VS Code"}
                    </button>
                  )}
                </span>
              </span>
            )}
          </span>
        )}
      </div>
    </div>
  );
}

export type RenderTerminal = (git?: GitStatus, panel?: TerminalPanel) => void;

export function mountTerminal(host: HTMLElement, cwd: string, rel: string, onReady: () => void, session?: string): RenderTerminal {
  const root = createRoot(host);
  return (git, panel) => root.render(
    <StrictMode>
      <TerminalApp cwd={cwd} session={session} rel={rel} git={git} panel={panel} onReady={onReady} />
    </StrictMode>,
  );
}
