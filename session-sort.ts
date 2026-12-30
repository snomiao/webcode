import type { TerminalProcess, TerminalSession } from "./terminal-sessions";

export interface Column<T> {
  label: string;
  value: (row: T) => string | number | undefined;
  descendingFirst?: boolean;
  options?: [string, string];
}

export type Sort<T> = { column: Column<T>; descending: boolean };

export function nextSort<T>(column: Column<T>, current?: Sort<T>): Sort<T> {
  return { column, descending: current?.column === column ? !current.descending : !!column.descendingFirst };
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function sortedRows<T>(rows: T[], sort?: Sort<T>): T[] {
  if (!sort) return rows;
  const { column, descending } = sort;
  // Leave the original process order intact. The first entry identifies the root shell.
  return [...rows].sort((a, b) => {
    const x = column.value(a), y = column.value(b);
    if (x === y) return 0;
    // Keep unavailable measurements below all known values in either direction.
    if (x === undefined) return 1;
    if (y === undefined) return -1;
    const result = typeof x === "number" && typeof y === "number" ? x - y : collator.compare(String(x), String(y));
    return descending ? -result : result;
  });
}

export const labels = { recent: "Recent", quiet: "Quiet", idle: "Idle shell", unknown: "Unverified" };
const states: Record<string, string> = {
  S: "Sleeping", I: "Waiting", R: "Running", U: "Waiting", T: "Stopped", Z: "Zombie",
};
export const processState = (p: TerminalProcess) => states[p.state[0]] ?? p.state;
export const rss = (s: TerminalSession) => s.processes.reduce((size, p) => size + p.rssKiB, 0);
export const command = (s: TerminalSession) =>
  (s.processes.find(p => p.foreground && p.tty === s.processes[0].tty) ?? s.processes[0])?.command;

export function workspace(cwd: string) {
  const repo = cwd.match(/\/([^/]+)\/([^/]+)\/tree\/(.+)$/);
  return repo ? { owner: repo[1] + "/", name: repo[2], branch: repo[3] }
    : { owner: "", name: cwd.split("/").pop() || cwd, branch: "" };
}

const output: Column<TerminalSession> = {
  label: "Last output", value: s => s.lastOutput, descendingFirst: true, options: ["Oldest output", "Latest output"],
};
export const defaultSort = nextSort(output);
export const sessionColumns: Column<TerminalSession>[] = [
  { label: "Workspace", value: s => {
    const { owner, name, branch } = workspace(s.cwd);
    return owner + name + "/" + (branch || s.cwd);
  } },
  { label: "Command", value: command },
  { label: "Status", value: s => labels[s.status] },
  output,
  { label: "Clients", value: s => s.clients, descendingFirst: true, options: ["Fewest clients", "Most clients"] },
  { label: "RSS", value: s => s.processes.length ? rss(s) : undefined, descendingFirst: true, options: ["Lowest RSS", "Highest RSS"] },
];

export const processColumns: Column<TerminalProcess>[] = [
  { label: "Command", value: p => p.command },
  { label: "PID", value: p => p.pid },
  { label: "Parent", value: p => p.ppid },
  { label: "TTY", value: p => p.tty },
  { label: "State", value: processState },
  { label: "CPU", value: p => p.cpu, descendingFirst: true },
  { label: "RSS", value: p => p.rssKiB, descendingFirst: true },
];
