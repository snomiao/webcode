// Compatibility entry for direct terminal.html?repo=... links.
import { progressView, provisionFromLocation, watchStatusLive, workspaceRoot } from "./provision-client";
import { mountTerminal } from "./terminal";

async function main() {
  const host = document.getElementById("root")!;
  const status = document.getElementById("status")!;
  const rel = new URLSearchParams(location.search).get("repo") ?? "";
  let cwd: string;
  if (rel) {
    const view = progressView(status, rel);
    const result = await provisionFromLocation(rel, false, view.update);
    view.stop();
    if (!result.ok) {
      status.textContent = `Could not provision ${rel}: ${result.error ?? "error"}`;
      return;
    }
    cwd = result.folder;
  } else {
    try {
      cwd = await workspaceRoot();
    } catch (e) {
      status.textContent = `Could not load /__config: ${e}`;
      return;
    }
  }
  status.hidden = true;
  const render = mountTerminal(host, cwd, rel, () => {
    if (rel) watchStatusLive(rel, event => { if (event.status) render(event.status); });
  });
  render();
}

void main();
