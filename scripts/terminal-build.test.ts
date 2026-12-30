import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { gunzipSync } from "node:zlib";

test("production shell mounts directly and preloads the final terminal assets only when needed", async () => {
  const out = await mkdtemp(join(tmpdir(), "webcode-build-"));
  try {
    await promisify(execFile)(process.execPath, ["run", "build", "--outDir", out], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, WEBCODE_BASE_PATH: "/test/" },
      timeout: 90_000,
    });
    const html = await readFile(join(out, "index.html"), "utf8");
    expect(html).toContain('<div id="term"');
    expect(html).toContain('<iframe id="frame"');
    const preload = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(preload).toBeDefined();
    for (const [pathname, search] of [
      ["/test/", ""], ["/test/", "?ui=both"], ["/test/", "?ui=wtx"], ["/test/", "?ui=vscode"],
      ["/test/_dev/", ""], ["/gh/_dev/", ""], ["/test/gh/_dev", ""],
    ]) {
      const links: { href: string }[] = [];
      runInNewContext(preload!, {
        URLSearchParams, location: { pathname, search },
        document: { createElement: () => ({}), head: { append: (link: { href: string }) => links.push(link) } },
      });
      if (search === "?ui=vscode" || pathname.includes("_dev")) {
        expect(links).toHaveLength(0);
      } else {
        expect(links.map(link => link.href)).toEqual([
          expect.stringMatching(/^\/test\/assets\/terminal-.*\.js$/),
          expect.stringMatching(/^\/test\/assets\/terminal-.*\.css$/),
        ]);
      }
    }
    const assets = join(out, "assets");
    const files = await readdir(assets);
    const compressed = files.filter(file => file.endsWith(".js.gz"));
    expect(compressed.some(file => file.startsWith("main-"))).toBe(true);
    for (const file of compressed) {
      const bytes = gunzipSync(await readFile(join(assets, file)));
      expect(bytes.equals(await readFile(join(assets, file.slice(0, -3))))).toBe(true);
    }
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}, 100_000);
