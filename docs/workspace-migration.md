# Moving an existing workspace to Webcode

Move the workspace UI and terminal independently of the network edge and long-running jobs. Keep the current access controls and an explicit way to route users back to the previous editor.

## Before switching

1. Inventory active worktrees, volumes, editor processes, terminal sessions and background jobs. Record which supervisor owns each process. Verify that the backups can restore local edits and application state.
2. Check which routes depend on the existing proxy, including port previews, certificate renewal and other applications. Keep their configuration intact. Bind internal services to loopback and verify that the public gateway requires authentication for HTTP and WebSocket requests. The editor runs without its own connection token.
3. Pin the Webcode revision and WTx submodule. Use a separate test workspace with the production base path. Verify repository links, nested branch names, submodules, dirty checkouts, editor assets, terminal input and reconnects.
4. Compare memory use, swap activity, editor startup and reconnect latency under the same workload. Leave enough capacity for builds and rollback. Avoid running two full stacks on a host under memory pressure.

## Cutover and rollback

Start with a few workspaces. Keep a single writer for each worktree. Run long-lived jobs under a separate supervisor so an editor restart cannot end them. Verify that jobs continue and that clients reconnect without starting duplicate shells.

Change only the workspace routes. Check both the configured base and the legacy repository links. For a WTx upgrade, follow the [rolling upgrade instructions](../README.md#upgrade-wtx-without-ending-sessions). PTYs live in the server process and cannot be restored by copying a directory.

If authentication, routing or session recovery fails, restore the previous upstream and recheck both access and terminal continuity. Preserve both sets of worktrees and listeners until they have no active users. Retire obsolete processes separately after verifying ownership and backups.
