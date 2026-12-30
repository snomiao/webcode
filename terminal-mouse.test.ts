import { expect, test } from "bun:test";
import { Terminal } from "@xterm/xterm";
import { TerminalReplay } from "./lib/wtx/lib/wtx-react/src/replay";
import { createHash } from "node:crypto";
import type { TerminalSession } from "./terminal-sessions";
import { foregroundCodex, offerMouseRecovery, setRecoveredMouse, terminalKey, verifyCodex } from "./terminal-mouse";

test("a smaller attached tab can resize xterm while replay completion is queued", async () => {
  const term = new Terminal({ cols: 160, rows: 42 });
  const replay = new TerminalReplay(term);
  const input: string[] = [];
  term.onData(data => { if (replay.acceptingInput) input.push(data); });
  try {
    replay.begin();
    term.write("old output\x1b[6n");
    let completed = 0;
    replay.end(() => completed++);
    expect(replay.acceptingInput).toBe(false);
    // WTx sends the negotiated size immediately after replay-end.
    term.resize(69, 35);
    await new Promise<void>(resolve => term.write("live output", resolve));
    expect(completed).toBe(1);
    expect(term.options.disableStdin).toBe(false);
    expect(replay.acceptingInput).toBe(true);
    expect(input).toEqual([]);
    await new Promise<void>(resolve => term.write("\x1b[6n", resolve));
    expect(input).toHaveLength(1);
  } finally {
    term.dispose();
  }
});

test("only suggest recovery on clipped legacy replay and leave ordinary scrollback alone", () => {
  const modes = { mouseTrackingMode: "none" };
  const active = { type: "normal", baseY: 0 };
  const term = { modes, buffer: { active }, rows: 0 } as Terminal;
  const history = { bytes: 1048000, modesRestored: false };
  expect(offerMouseRecovery(term, history)).toBe(true);
  expect(offerMouseRecovery(term, { ...history, bytes: 4000 })).toBe(false);
  expect(offerMouseRecovery(term, { ...history, modesRestored: true })).toBe(false);
  active.baseY = 2;
  expect(offerMouseRecovery(term, history)).toBe(false);
  active.baseY = 0;
  active.type = "alternate";
  expect(offerMouseRecovery(term, history)).toBe(false);
  active.type = "normal";
  modes.mouseTrackingMode = "any";
  expect(offerMouseRecovery(term, history)).toBe(false);
});

test("temporary mouse recovery writes only local mode changes and respects app control", () => {
  const modes = { mouseTrackingMode: "none" };
  const writes: string[] = [];
  const term = { modes, write: (s: string) => writes.push(s), scrollToBottom() {} } as unknown as Terminal;
  setRecoveredMouse(term, true);
  modes.mouseTrackingMode = "vt200";
  setRecoveredMouse(term, false);
  modes.mouseTrackingMode = "any";
  setRecoveredMouse(term, true);
  setRecoveredMouse(term, false);
  expect(writes).toEqual(["\x1b[?1000;1006h", "\x1b[?1000;1006l"]);
});

const shell = { pid: 10, ppid: 1, command: "zsh", tty: "ttys001", foreground: false, state: "S", cpu: 0, rssKiB: 128 };
const launcher = { ...shell, pid: 20, ppid: 10, command: "agent-yes-native", foreground: true };
const codex = { ...launcher, pid: 30, ppid: 20, command: "codex", tty: "ttys002" };
const example: TerminalSession = {
  key: "s_example", cwd: "/workspace", clients: 1, status: "recent", startedAt: 1, lastOutput: 2,
  processes: [shell, launcher, codex],
};

test("match the exact WTx key and foreground PTY including a nested Codex launcher", async () => {
  const cwd = "/workspace/sub folder";
  expect(await terminalKey(cwd)).toBe("s_" + createHash("sha256").update(cwd).digest("hex").slice(0, 12));
  expect(foregroundCodex(example)).toBe(true);
  expect(foregroundCodex({ ...example, processes: [shell, { ...codex, tty: shell.tty, ppid: shell.pid }] })).toBe(true);
  expect(foregroundCodex({ ...example, clients: 0 })).toBe(false);
  for (const processes of [[], [shell], [shell, { ...launcher, foreground: false }, codex],
    [shell, launcher, { ...codex, foreground: false }], [shell, launcher, { ...codex, state: "Z" }],
    [shell, launcher, { ...codex, tty: "??" }], [shell, launcher, { ...codex, command: "sleep" }]]) {
    expect(foregroundCodex({ ...example, processes })).toBe(false);
  }
});

test("recover a clipped Codex screen despite local reflow, respecting an intervening shell or mode switch", async () => {
  const term = new Terminal({ cols: 86, rows: 40 });
  const write = (text: string) => new Promise<void>(resolve => term.write(text, resolve));
  const load = async () => ({ at: Date.now(), sessions: [example] });
  const history = { bytes: 1048503, modesRestored: false };
  try {
    await write("\r\n".repeat(54) + "› prompt\r\n\r\n  gpt-5 · workspace\r\n\r\n");
    expect(term.buffer.active.baseY).toBe(19);
    expect(offerMouseRecovery(term, history)).toBe(true);
    expect(offerMouseRecovery(term, { ...history, modesRestored: true })).toBe(false);
    expect(await verifyCodex(term, "other", load)).toBe(false);
    expect(await verifyCodex(term, example.key, load)).toBe(true);
    expect(await verifyCodex(term, example.key, async () => {
      await write("\x1b[?1003h");
      return load();
    })).toBe(false);
    await write("\x1b[?1003l");
    expect(await verifyCodex(term, example.key, async () => {
      await write("\x1b[2J\x1b[H$ ");
      return load();
    })).toBe(false);
    expect(await verifyCodex(term, example.key, async () => { throw new Error("unexpected probe"); })).toBe(false);
  } finally { term.dispose(); }
});
