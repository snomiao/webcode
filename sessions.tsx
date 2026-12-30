import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { appPath } from "./app-base";
import type { SessionSnapshot, TerminalProcess, TerminalSession } from "./terminal-sessions";
import {
  command, defaultSort, labels, nextSort, processColumns, processState, rss, sessionColumns,
  sortedRows, workspace, type Column, type Sort,
} from "./session-sort";
import "./sessions.css";

const endpoint = appPath("api/terminals");
const icons = {
  terminal: "M5 6l6 6-6 6m8 0h6",
  refresh: "M20 11a8 8 0 1 0-2 6M20 4v7h-7",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6",
  open: "M6 18 18 6M7 6h11v11",
  expand: "m9 5 7 7-7 7",
  branch: "M6 3v12m0 0a3 3 0 1 0 0 6 3 3 0 0 0 0-6Zm0 0c8 0 12-1 12-6m0 0a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
  monitor: "M3 4h18v13H3zM12 17v4m-5 0h10",
  sort: "M4 5h9M4 10h6M4 15h3M17 4v16m-4-4 4 4 4-4",
  up: "M12 20V4m-6 6 6-6 6 6",
  down: "M12 4v16m-6-6 6 6 6-6",
  both: "m7 9 5-5 5 5m-10 6 5 5 5-5",
};

function Icon({ name }: { name: keyof typeof icons }) {
  return <svg width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8"
    fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={icons[name]} /></svg>;
}

const filters = { all: "All", ...labels, attached: "Connected" };
type Filter = keyof typeof filters;

const sortOptions = sessionColumns.flatMap(column =>
  [false, true].map(descending => ({ column, descending })));

function SortButton<T>({ column, sort, onSort }: {
  column: Column<T>; sort?: Sort<T>; onSort: (sort: Sort<T>) => void;
}) {
  const active = sort?.column === column;
  const next = nextSort(column, sort);
  const direction = sort?.descending ? "descending" : "ascending";
  return <button type="button" className="sort-heading" data-active={active}
    aria-label={active ? `${column.label}, sorted ${direction}` : column.label}
    title={`Sort by ${column.label} ${next.descending ? "descending" : "ascending"}`}
    onClick={() => onSort(next)}>
    {column.label}<Icon name={active ? (sort.descending ? "down" : "up") : "both"} />
  </button>;
}

function age(ms: number) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return sec + "s";
  if (sec < 3600) return Math.floor(sec / 60) + "m";
  if (sec < 86400) return Math.floor(sec / 3600) + "h " + Math.floor(sec % 3600 / 60) + "m";
  return Math.floor(sec / 86400) + "d " + Math.floor(sec % 86400 / 3600) + "h";
}

function memory(kib: number) {
  if (kib < 1024) return kib + " KiB";
  if (kib < 1024 * 1024) return Math.round(kib / 1024) + " MiB";
  return (kib / 1024 / 1024).toFixed(1) + " GiB";
}

const matches = (s: TerminalSession, f: Filter) =>
  f === "all" || f === s.status || (f === "attached" && s.clients > 0);

function Details({ s, at, onEnd }: { s: TerminalSession; at: number; onEnd?: () => void }) {
  const [sort, setSort] = useState<Sort<TerminalProcess>>();
  return <section className="details">
    <div className="meta">
      <strong>{s.cwd}</strong><span>{s.key}</span><span>Up {age(at - s.startedAt)}</span>
      <span>Last output {new Date(s.lastOutput).toLocaleString()}</span>
    </div>
    {s.processes.length ? <div className="process-list">
      <table>
        <thead><tr>{processColumns.map(column =>
          <th key={column.label} scope="col"
            aria-sort={sort?.column === column ? (sort.descending ? "descending" : "ascending") : undefined}>
            <SortButton column={column} sort={sort} onSort={setSort} />
          </th>)}</tr></thead>
        <tbody>{sortedRows(s.processes, sort).map(p => <tr key={p.pid}>
          <td>{p.command} {p.foreground && <small title="Foreground process group">FG</small>}</td>
          <td>{p.pid}</td><td>{p.ppid}</td><td>{p.tty}</td><td>{processState(p)}</td>
          <td>{p.cpu.toFixed(1)}%</td><td>{memory(p.rssKiB)}</td>
        </tr>)}</tbody>
      </table>
    </div> : <p>Could not match this PTY to a local process. Idle detection is unavailable.</p>}
    <div className="explain">
      {s.status === "idle" ? <span>No clients or child processes. The foreground shell is sleeping with 0% sampled CPU.</span>
        : <span>Commands show executable names only. A quiet terminal can still be working.</span>}
      {onEnd && <button className="danger" onClick={onEnd}>End idle shell</button>}
    </div>
  </section>;
}

function SessionRow({ s, at, loading, onEnd }: {
  s: TerminalSession; at: number; loading: boolean; onEnd: () => void;
}) {
  const [expanded, expand] = useState(false);
  const { owner, name, branch } = workspace(s.cwd);
  return <article className={expanded ? "expanded" : ""}>
    <div className="session-row">
      <button className="inspect" aria-expanded={expanded} onClick={() => expand(!expanded)}>
        <span className="workspace" title={s.cwd}>
          <Icon name="expand" />
          <span className="identity">
            <strong>{owner && <span>{owner}</span>}{name}</strong>
            <span className="sub">{branch ? <><Icon name="branch" />{branch}</> : s.cwd}</span>
          </span>
        </span>
        <span className="command" title={s.processes.map(p => p.command).join(", ")}>
          <span>{command(s) ?? "—"}</span>
          {s.processes.length > 1 && <small>+{s.processes.length - 1}</small>}
        </span>
        <span className="status"><span className={loading ? "checking" : s.status}>
          <i />{loading ? "Checking" : labels[s.status]}
        </span></span>
        <span className="output" title={new Date(s.lastOutput).toLocaleString()}>{age(at - s.lastOutput)} ago</span>
        <span className={s.clients ? "clients connected" : "clients"}><Icon name="monitor" />{s.clients}</span>
        <span className="memory" title="Sum of process resident memory, including shared pages">{s.processes.length ? memory(rss(s)) : "—"}</span>
      </button>
      <a className="open" target="_blank" rel="noopener" title="Attach to this session in a new tab"
        href={appPath("_dev/?session=" + encodeURIComponent(s.key))}>Open <Icon name="open" /></a>
    </div>
    {expanded && <Details s={s} at={at} onEnd={s.status === "idle" && !loading ? onEnd : undefined} />}
  </article>;
}

function Sessions() {
  const [data, setData] = useState<SessionSnapshot>();
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState(defaultSort);
  const [query, setQuery] = useState("");
  const [target, setTarget] = useState<TerminalSession>();
  const [ending, setEnding] = useState(false);
  const [message, setMessage] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const inFlight = useRef(false);

  async function refresh(first = false) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const get = async (suffix: string) => {
        const response = await fetch(endpoint + suffix, { cache: "no-store", signal: AbortSignal.timeout(16000) });
        if (!response.ok) throw new Error();
        return response.json() as Promise<SessionSnapshot>;
      };
      if (first) setData(await get("?summary"));
      setData(await get(""));
      setVerified(true);
      setError("");
    } catch {
      setError("Unable to update sessions. Displayed data may be stale.");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  useEffect(() => {
    void refresh(true);
    const update = () => { if (!document.hidden) void refresh(); };
    const timer = setInterval(update, 20000);
    document.addEventListener("visibilitychange", update);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);

  async function end() {
    if (!target || ending) return;
    setEnding(true);
    const { key, startedAt, lastOutput, processes } = target;
    try {
      const res = await fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json", "X-Webcode-Action": "end-idle-shell" },
        body: JSON.stringify({ key, startedAt, lastOutput, pid: processes[0].pid }),
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error((await res.json()).error);
      setMessage("Ended " + target.cwd);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Could not end session.");
    } finally {
      setEnding(false);
      dialog.current?.close();
      void refresh();
    }
  }

  const sessions = data?.sessions ?? [];
  const needle = query.trim().toLowerCase();
  const filtered = sessions.filter(s => matches(s, filter) && (!needle ||
    [s.cwd, s.key, ...s.processes.flatMap(p => [p.command, p.tty, String(p.pid)])]
      .some(value => value.toLowerCase().includes(needle))));
  const rows = sortedRows(filtered, sort);
  const processCount = sessions.reduce((n, s) => n + s.processes.length, 0);
  return <>
    <header><div className="wrap bar">
      <div className="brand"><span><Icon name="terminal" /></span>Webcode</div>
      <div className="controls">
        <span className="updated"><i className={error ? "offline" : ""} />{error ? "Offline" :
          !data ? "Connecting" : "Updated " + new Date(data.at).toLocaleTimeString()}</span>
        <button onClick={() => void refresh()} disabled={busy} aria-label="Refresh sessions">
          <Icon name="refresh" />Refresh
        </button>
      </div>
    </div></header>
    <main className="wrap">
      <h1>Terminal sessions</h1>
      <p className="overview">{data ? <>
        {sessions.length} sessions · {sessions.reduce((n, s) => n + s.clients, 0)} clients
        {verified && processCount > 0 && <> · {processCount} processes · {memory(sessions.reduce((n, s) => n + rss(s), 0))} total RSS</>}
      </> : "Reading WTx sessions…"}</p>
      <div className="tools">
        <div className="filters" aria-label="Filter sessions">
          {(Object.keys(filters) as Filter[]).map(f => {
            const count = sessions.filter(s => matches(s, f)).length;
            if (f === "unknown" && (!verified || (!count && filter !== f))) return null;
            return <button key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>
              {filters[f]} <span>{!verified && f !== "all" && f !== "attached" ? "–" : count}</span>
            </button>;
          })}
        </div>
        <div className="controls">
          <label className="search"><Icon name="search" /><input type="search" value={query}
            aria-label="Search sessions" placeholder="Workspace, command, PID…" onChange={e => setQuery(e.target.value)} /></label>
          <label className="sort"><Icon name="sort" /><select aria-label="Sort sessions"
            value={sortOptions.findIndex(option => option.column === sort.column && option.descending === sort.descending)}
            onChange={e => setSort(sortOptions[e.target.selectedIndex])}>
            {sortOptions.map(({ column, descending }, i) => <option key={i} value={i}>
              {column.options?.[Number(descending)] ?? `${column.label} ${descending ? "Z–A" : "A–Z"}`}
            </option>)}
          </select></label>
        </div>
      </div>
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message} <button onClick={() => setMessage("")}>Dismiss</button></p>}
      <div className="list">
        <div className="columns" role="group" aria-label="Sort sessions by column">
          {sessionColumns.map(column =>
            <SortButton key={column.label} column={column} sort={sort} onSort={setSort} />)}
        </div>
        {rows.map(s => <SessionRow key={s.key + s.startedAt} s={s} at={data!.at} loading={!verified}
          onEnd={() => { setTarget(s); dialog.current?.showModal(); }} />)}
        {!rows.length && <p className="empty">{!data ? (error ? "No data available" : "Loading sessions…")
          : sessions.length ? "No matching sessions" : "No live terminal sessions"}</p>}
      </div>
      <p className="legend">Expand a row to inspect processes. Recent means output in the last minute.
        Idle shells are disconnected and have no child processes. Quiet jobs may still be running.</p>
    </main>
    <dialog ref={dialog} aria-labelledby="confirm-title" onCancel={e => { if (ending) e.preventDefault(); }}>
      <h2 id="confirm-title">End idle shell?</h2>
      <p>{target?.cwd}</p>
      <p>This closes PID {target?.processes[0].pid} and discards its terminal history. This cannot be undone.</p>
      <div className="controls">
        <button disabled={ending} onClick={() => dialog.current?.close()}>Cancel</button>
        <button disabled={ending} className="danger" onClick={() => void end()}>{ending ? "Ending…" : "End shell"}</button>
      </div>
    </dialog>
  </>;
}

export function showSessions() {
  const host = document.createElement("div");
  host.id = "sessions";
  document.body.replaceChildren(host);
  createRoot(host).render(<Sessions />);
}
