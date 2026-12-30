import { expect, test } from "bun:test";
import type { TerminalProcess, TerminalSession } from "./terminal-sessions";
import { defaultSort, nextSort, processColumns, sessionColumns, sortedRows } from "./session-sort";

const shell: TerminalProcess = {
  pid: 2, ppid: 1, tty: "ttys2", command: "zsh", foreground: false, state: "S", cpu: 0, rssKiB: 800,
};
const child = { ...shell, pid: 10, ppid: 2, foreground: true, command: "bun", state: "R", cpu: 20.2, rssKiB: 950 };
const a: TerminalSession = {
  key: "a", cwd: "/ws/owner/repo/tree/branch2", startedAt: 1, clients: 10, lastOutput: 200,
  status: "recent", processes: [shell, child],
};
const b: TerminalSession = {
  ...a, key: "b", cwd: "/ws/owner/repo/tree/branch10", clients: 2, lastOutput: 100,
  status: "quiet", processes: [{ ...shell, command: "node", rssKiB: 1200 }],
};

test("session headers sort displayed text, timestamps, numeric clients and summed RSS in both directions", () => {
  const rows = [b, a];
  expect(sortedRows(rows, defaultSort)).toEqual([a, b]);
  for (const column of sessionColumns) {
    const first = nextSort(column);
    const expected = column.label === "Status" ? [b, a] : [a, b];
    expect(sortedRows(rows, first)).toEqual(expected);
    const reverse = nextSort(column, first);
    expect(sortedRows(rows, reverse)).toEqual([...expected].reverse());
    expect(nextSort(column, reverse)).toEqual(first);
  }
  expect(rows).toEqual([b, a]);
});

test("unknown measurements stay last, even in ascending order", () => {
  const empty = { ...a, key: "empty", processes: [] };
  for (const column of sessionColumns.filter(c => ["RSS", "Command"].includes(c.label))) {
    for (const descending of [true, false]) {
      expect(sortedRows([empty, a, b], { column, descending }).at(-1)).toBe(empty);
    }
  }
});

test("process sorting keeps the source root intact and compares numeric fields numerically", () => {
  const rows = [shell, child];
  for (const column of processColumns) {
    const first = nextSort(column);
    const expected = ["PID", "Parent", "TTY"].includes(column.label) ? [shell, child] : [child, shell];
    const processes = [shell, { ...child, tty: "ttys10" }];
    expect(sortedRows(processes, first).map(p => p.pid)).toEqual(expected.map(p => p.pid));
    expect(sortedRows(processes, nextSort(column, first)).map(p => p.pid)).toEqual(expected.map(p => p.pid).reverse());
    expect(processes[0]).toBe(shell);
  }
  expect(sortedRows(rows)).toEqual([shell, child]);
});
