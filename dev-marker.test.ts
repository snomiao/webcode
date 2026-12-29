import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEV_FILE, startFrontDoor } from "./front-door";

afterEach(() => mock.restore());

test("the front door reads the dev marker at startup and polls until stopped", async () => {
  const backend = (name: string) => Bun.serve({
    hostname: "127.0.0.1", port: 0, fetch: () => new Response(name),
  });
  const preview = backend("preview");
  const dev = backend("dev");
  const root = mkdtempSync(join(tmpdir(), "dev-marker-"));
  const marker = join(root, DEV_FILE);
  const active = JSON.stringify({ pid: process.pid, port: dev.port });
  writeFileSync(marker, active);
  const intervals = spyOn(globalThis, "setInterval");
  const cleared = spyOn(globalThis, "clearInterval");
  const door = startFrontDoor({
    root, port: 0, base: "/", vscodePort: 0, wtxPort: 0, previewPort: preview.port!,
  });
  const route = async (query = "") =>
    (await fetch(`http://127.0.0.1:${door.port}/api/probe${query}`)).text();
  try {
    expect(intervals).toHaveBeenCalledTimes(1);
    const [poll, delay] = intervals.mock.calls[0];
    expect(delay).toBe(2_000);
    expect(await route()).toBe("dev");
    expect(await route("?prod=1")).toBe("preview");

    rmSync(marker);
    expect(await route()).toBe("dev"); // cached until the next tick
    poll();
    expect(await route()).toBe("preview");
    writeFileSync(marker, "{");
    poll();
    expect(await route()).toBe("preview");
    writeFileSync(marker, active);
    poll();
    expect(await route()).toBe("dev");
    const inactive = JSON.stringify({ pid: process.pid, port: 0 }).padEnd(active.length);
    writeFileSync(marker + ".new", inactive); // same size, different inode
    renameSync(marker + ".new", marker);
    poll();
    expect(await route()).toBe("preview");
  } finally {
    await Promise.all([door.stop(true), dev.stop(true), preview.stop(true)]);
    rmSync(root, { recursive: true, force: true });
  }
  expect(cleared).toHaveBeenCalledWith(intervals.mock.results[0].value);
});
