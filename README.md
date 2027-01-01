# webcode

Open a GitHub repository in local browser VS Code or a web terminal:

```text
https://webcode.localhost/gh/<owner>/<repo>/tree/<branch>
https://webcode.localhost/gh/<owner>/<repo>/tree/<branch>?ui=wtx
```

webcode provisions the matching checkout under
`~/ws/<owner>/<repo>/tree/<branch>`, then opens it in VS Code Web. Existing
worktrees are fetched and only fast-forwarded when clean. Missing worktrees are
cloned with submodules and their dependencies are installed automatically.
Populated folders without Git metadata offer “Back up and provision again”.
Recovery moves the original folder into a unique sibling backup directory, then
clones a fresh checkout. The backup is retained even if cloning fails.

Everything shares one HTTPS origin through
[portless](https://github.com/vercel-labs/portless). Vite serves the shell and
proxies VS Code Web and [wtx](https://github.com/snomiao/wtx), including their
WebSockets.

## Terminal sessions

Open `/webcode/_dev/` on a mounted instance or `/_dev/` at the local root.
`/gh/_dev/` is an alias. The **Sessions** link in the terminal status bar
opens the same manager. Search by workspace, executable, PID or TTY. Expand a
row to inspect its processes. Click a column heading in either list to sort,
then click again to reverse the order. **Open** attaches by WTx key without provisioning.

**Recent** means PTY output within the last minute. **Quiet** sessions can
still have running jobs. On macOS, **Idle shell** requires a disconnected,
sleeping foreground shell with zero sampled CPU, no children or other users
of its TTY, and no recent output. This is a heuristic. Input can be silent.
If the directory and start time cannot identify a unique process, cleanup is
unavailable. RSS sums can include shared pages more than once.

**End idle shell** requires confirmation and rechecks the session before
asking WTx to end it. There is no automatic cleanup. Process arguments and
terminal output stay out of the manager API. Keep the service on a trusted
network since anyone with access to it can use the terminals.

### Upgrade WTx without ending sessions

WTx keeps PTYs in memory. Restarting Webcode normally reuses the existing
WTx listener. To run a new version alongside it, choose a free loopback TCP
port, put just that number in `.wtx-port` next to `start.ts`, then restart
Webcode. Leave `TERMINAL_WS_PORT` set to the previous port. The launcher
starts WTx on the new port and the session manager lists both servers.
Reconnects use the previous server for its live keys, even after a shell
changes directory. New workspaces use the new server. A failed lookup on
the previous server prevents a duplicate shell from starting.

Keep both listeners available until the previous one has no live sessions.
Then set `TERMINAL_WS_PORT` to the new port, remove `.wtx-port` and restart
Webcode before retiring the old listener. The launcher never ends sessions
to complete an upgrade. For rollback while both have sessions, exchange
the two ports and restart Webcode so both remain reachable.

## Requirements

- [Bun](https://bun.sh/)
- [portless](https://github.com/vercel-labs/portless)
- VS Code's `code` CLI on `PATH`

## Run

```sh
git clone --recurse-submodules https://github.com/snomiao/webcode
cd webcode
bun install
bun run start
```

On first use, portless creates and trusts a local CA. The app is then available
at `https://webcode.localhost`.

`start` builds the shell once and serves `dist/` from a front door that also
proxies VS Code and the terminal, so editing this checkout never reloads open
tabs. When working on webcode itself, run `bun run dev` (`bun --hot dev-server.ts`, Bun HMR on :4391):
it writes `.dev-server.json`, and the front door transparently serves the dev
server on the same URL until it stops (add `?prod=1` to force the built
bundle). Nothing else restarts.

To use the shell directly without portless: `PORT=3001 bun start.ts`.

## Run at boot and CLI

`bun link` puts a `webcode` command on your PATH:

```sh
webcode service install     # register it to run at boot, start it, print the URLs
webcode service start       # start it; waits until it answers, then prints the URLs
webcode service status      # service state + live local / portless / Tailscale URLs
webcode service stop        # stop it, including vite, VS Code and the terminals
webcode service restart
webcode service logs        # follow the service log
webcode service uninstall
webcode share               # publish the running instance on your tailnet, print the link
webcode share off           # remove that tailnet route
```

(`webcode serve …` is an alias, and the service subcommands also work bare:
`webcode status`, `webcode start`, ….) `share` mounts the live shell with
`tailscale serve` at its base path (tailnet-only; it refuses while Funnel is
on, since the route would then be public). `install` runs `start.ts` on a fixed port
(4390) with `WEBCODE_BASE_PATH=/webcode` and `TAILSCALE_SERVE=1`; override with
`--port <n>`, `--terminal-ws-port <n>`, `--base <path>` or `--no-tailscale`.
Logs go to `.logs/webcode.log`. `status` reads URLs from what's actually
running, so it also works for a manual `bun run dev`.

The service is platform-specific (adapters in `service/`):

- **Linux** (`service/systemd.ts`): a systemd *user* unit,
  `~/.config/systemd/user/webcode.service`, so it runs as you and start/stop
  need no sudo. `install` enables lingering so it starts at boot without a
  login (if that needs root: `sudo loginctl enable-linger $USER`), and
  captures your current `PATH` so `bun` and the `code` CLI resolve. For the
  Tailscale route, make yourself operator once:
  `sudo tailscale set --operator=$USER`. `KillMode=control-group` makes
  `stop` end the whole tree; `Restart=always` brings it back after a crash.
- **Windows** (`service/windows.ts`): a scheduled task at boot, as you (S4U
  logon, so no stored password, one UAC click to install), via `serve.ps1`
  behind a static `portless alias`. The launcher sits in a kill-on-close job
  object, so `stop` ends the whole tree. The task doesn't start the portless
  proxy, because a proxy in the task's session would drop your desktop apps'
  routes; `webcode.localhost` works whenever your desktop's portless proxy
  runs, and the Tailscale URL needs no proxy.
  For Codex's Session 0 sandbox startup issue, see the opt-in
  [service desktop repair](docs/windows-codex-sandbox.md).
- **macOS** (`service/oxmgr.ts`): an [oxmgr](https://github.com/Vladimir-Urik/OxMgr)
  process named `webcode` (`bun add -g oxmgr`), restarted on exit and on a
  failing health check. oxmgr's daemon itself comes back at login via its
  LaunchAgent (`oxmgr service install`; `install` warns if it's missing).
  Logs are oxmgr's, under `~/Library/Application Support/oxmgr/logs/`.

## Terminal status plugins

Edit a TypeScript plugin such as `plugins/git.ts`, run `bun run plugins` from the Webcode
checkout, then click **Reload status plugins** in one terminal status bar.
Open tabs on the same origin and mount reload their plugins together.
This leaves terminal sessions running. Tabs opened before plugin support
need one page refresh. Changes to the server's Git data require a gateway
restart.

List compiled filenames such as `git.js` in `plugins/status.json`. Both the full
build and plugin-only publish compile the matching TypeScript sources.
Use the `StatusContext` type from `status-plugins.tsx`.
Each default export receives `{ git, rel }` and returns a detached HTMLElement
or null. Git can be undefined before the first snapshot. Webcode replaces
the elements on each update. Keep renderers synchronous and free of global
listeners, timers and network requests. Plugins run with the page's privileges.

The Git plugin shows the first changed submodule, or the first configured
one when all are clean. Hover over its path for the full list. An asterisk
indicates a tracked change. Untracked files are excluded. Submodule status
comes from the parent Git read, with no additional watchers.

## URL and provisioning

The canonical path is:

```text
/gh/<owner>/<repo>/tree/<branch>
```

Old `/github.com/...` and `/webcode/github.com/...` links redirect to `/gh/...`,
preserving the branch and query parameters. The legacy
`/<owner>/<repo>/tree/<branch>` shape also redirects, including beneath `/webcode`.
Branch names may contain
slashes. The configured base remains the internal asset/API mount.

The provisioning API is:

```text
GET  /api/repo/<owner>/<repo>/tree/<branch>
POST /api/repo/<owner>/<repo>/tree/<branch>?create=1
```

Local changes are never overwritten. An existing checkout is pulled only when
it is clean, has an upstream, is behind, and is not ahead; otherwise webcode
fetches and leaves integration to you.

The default page (`?ui=both`) and `?ui=wtx` mount the terminal directly.
React and xterm load alongside provisioning. The PTY connects once the
gateway confirms the folder. In the default view, open VS Code from the
status bar to load its iframe. Drag the divider to resize it or double-click
to reset it. `?ui=vscode` skips terminal assets. Existing `terminal.html?repo=…`
links still work.

The terminal defaults to DOM. Use the renderer menu in the status bar
to switch between DOM, WebGPU and WebGL without
reconnecting. DOM exposes text to page readers and uses less memory in
local tests. The browser remembers your selection. A URL override such as
`?renderer=dom`, `?renderer=webgl` or `?renderer=webgpu` takes precedence.
When WebGPU is unavailable or the device is lost, the menu shows the DOM
fallback. WebGPU requires a secure context such as localhost or HTTPS.

The terminal uses xterm's native scrollback. When a full-screen program
such as Codex requests mouse reporting, xterm forwards wheel events to
the program so it can scroll its own content.

WTx preserves alternate screen and mouse modes when the 1 MiB replay
buffer rolls over. Older servers can lose the original mouse settings.
On reconnect, Webcode checks for a clipped replay, a visible Codex prompt
and a matching foreground Codex process. When all three checks pass,
xterm resumes forwarding wheel events and clicks to Codex automatically.
This currently requires macOS process inspection. Other terminals keep
their usual mouse settings.

**Undo mouse restore** disables recovery for that workspace in this tab,
including after a refresh. **Restore mouse** enables it again. If automatic
verification is unavailable, use **Restore mouse** manually only while the
full-screen program is active.

If the button is absent and the shell supports job control, wait for Codex
to be idle, then press Ctrl+Z. When the shell prompt returns, run `fg` to
let Codex re-enable mouse reporting.

The experimental WebGPU addon uses internal xterm APIs. Keep the pinned
xterm core and addons on matching builds in both the Bun and Vite bundles.

The browser requests `?stream=1&status=live` for repositories. Existing
standard checkouts can open before the first Git status arrives through the
live subscription. Omit `status=live` to receive the snapshot in the
provisioning response. New clones still wait for checkout and setup.

For 60 seconds after a successful live open of an existing checkout, the
production gateway can return the verified folder with the next `/gh/` page.
It checks the Git directory identity, HEAD and environment seeding requirements
on each hit. A hit skips the provisioning request and its background fetch.
Git status still comes from the live subscription. These pages are private
and sent with `no-store`. The gateway remembers up to 128 entries in memory.

## Tailscale prefix

Start Webcode with a matching base path and allow only your machine’s hostname:

```sh
export WEBCODE_BASE_PATH=/webcode
export __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS="$(tailscale status --json | bun -e 'console.log((await Bun.stdin.json()).Self.DNSName.replace(/\.$/, ""))')"
PORT=3001 bun start.ts
```

In another terminal, add the private route without replacing other apps:

```sh
tailscale serve --bg --https=443 --set-path=/webcode http://127.0.0.1:3001/webcode
tailscale serve --bg --https=443 --set-path=/gh http://127.0.0.1:3001/webcode/gh
```

Open `https://<machine>.<tailnet>.ts.net/gh/<owner>/<repo>/tree/<branch>`,
optionally followed by `?ui=wtx`. Keep the `/webcode` mount for assets, APIs,
and existing links. Each proxy target restores the prefix stripped by Serve.
`WEBCODE_BASE_PATH` defaults to `/webcode/`. Set it to `/` for a root-mounted production build. The Serve route persists;
keep the Webcode process running separately.

Alternatively, set `TAILSCALE_SERVE=1`: `start.ts` then allows the machine's
tailnet hostname, registers both routes on every launch, and removes them on
shutdown. Existing installations can add the short alias with `webcode share`.
