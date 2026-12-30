import type { Terminal } from "@xterm/xterm";
import type { SessionSnapshot, TerminalSession } from "./terminal-sessions";

// A resize during replay can wrap old text into local scrollback. Codex
// still needs mouse reporting to navigate the live transcript.
function hasCodexPrompt(term: Terminal) {
  const buf = term.buffer.active;
  let status = false;
  for (let i = term.rows - 1; i >= Math.max(0, term.rows - 12); i--) {
    const line = buf.getLine(buf.baseY + i)?.translateToString(true).trim() ?? "";
    if (line.startsWith("›")) return status;
    if (/\bgpt-\d|\bcodex\b|\bcontext left\b/i.test(line)) status = true;
  }
  return false;
}

// A discarded 1 MiB buffer can be short by one PTY chunk. Never override
// input modes that came from the application or a newer WTx server.
export function offerMouseRecovery(
  term: Terminal,
  replay: { bytes: number; modesRestored: boolean },
) {
  return !replay.modesRestored && replay.bytes >= 960 * 1024
    && term.modes.mouseTrackingMode === "none"
    && term.buffer.active.type === "normal"
    && (term.buffer.active.baseY === 0 || hasCodexPrompt(term));
}

// Match WTx's sessionName(cwd) without relying on abbreviated home paths.
export async function terminalKey(cwd: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(cwd));
  return "s_" + Array.from(new Uint8Array(hash, 0, 6), b => b.toString(16).padStart(2, "0")).join("");
}

export function foregroundCodex({ clients, processes }: TerminalSession) {
  const shell = processes[0];
  if (!clients || !shell || shell.tty === "??") return false;
  return processes.some(p => {
    if (p.command !== "codex" || !p.foreground || p.tty === "??" || /^[ZT]/.test(p.state)) return false;
    // A launcher can own the outer foreground group and run Codex on
    // its own PTY. A background launcher must never take over a shell.
    return p.tty === shell.tty || processes.some(parent =>
      parent.pid === p.ppid && parent.tty === shell.tty && parent.foreground &&
      parent.command === "agent-yes-native");
  });
}

export async function verifyCodex(
  term: Terminal, key: string, load: () => Promise<SessionSnapshot>,
) {
  if (!hasCodexPrompt(term)) return false;
  const { sessions } = await load();
  const session = sessions.find(s => s.key === key);
  return !!session && foregroundCodex(session) && hasCodexPrompt(term)
    && !term.options.disableStdin && term.buffer.active.type === "normal"
    && term.modes.mouseTrackingMode === "none";
}

// Enable xterm's own VT200 + SGR reporting locally, without generating
// wheel events or sending control sequences to the PTY.
export function setRecoveredMouse(
  term: Terminal, enabled: boolean, onParsed?: (state: "enabled" | "available") => void,
) {
  if (term.modes.mouseTrackingMode !== (enabled ? "none" : "vt200")) return false;
  if (enabled) term.scrollToBottom();
  term.write(enabled ? "\x1b[?1000;1006h" : "\x1b[?1000;1006l", () => {
    onParsed?.(enabled ? "enabled" : "available");
  });
  return true;
}
