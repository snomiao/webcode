import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { CheckoutCache, isShellPath, staticResponse, withCheckout } from "./front-door";
import { checkoutIdentity, type ProvisionResult } from "./provision";

test("warm opens require an unexpired, matching checkout with valid metadata", async () => {
  const folder = await mkdtemp(join(tmpdir(), "webcode-cache-"));
  dirs.push(folder);
  const git = join(folder, ".git");
  const create = async () => {
    await mkdir(join(git, "objects"), { recursive: true });
    await mkdir(join(git, "refs"));
    await writeFile(join(git, "HEAD"), "ref: refs/heads/main\n");
  };
  await create();
  const key = "owner/repo/tree/main";
  const result: ProvisionResult = {
    ok: true, existed: true, folder, action: "fetched",
    spec: { owner: "owner", repo: "repo", branch: "main" },
  };
  const cache = new CheckoutCache();
  const id = checkoutIdentity(folder)!;
  cache.remember(key, { ...result, ok: false }, id);
  expect(cache.get(key)).toBeUndefined();
  cache.remember(key, result, id, 0);
  expect(cache.get(key, 1)).toBe(folder);
  expect(cache.get(key + "-other", 1)).toBeUndefined();
  expect(cache.get(key, 60_000)).toBeUndefined();

  cache.remember(key, result, id);
  await rename(git, join(folder, "old"));
  await create();
  expect(cache.get(key)).toBeUndefined();
  cache.remember(key, result, checkoutIdentity(folder)!);
  await writeFile(join(git, "HEAD"), "broken");
  expect(cache.get(key)).toBeUndefined();
});

test("the inline checkout is encoded, private and not reusable by HTTP caches", async () => {
  const folder = 'C:\\ws\\repo & "test" <script> %';
  const shell = new Response('<div id="term" hidden></div>', { headers: { "Content-Type": "text/html" } });
  const response = withCheckout(shell, folder);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const html = await response.text();
  expect(html).toContain(`data-checkout="${encodeURIComponent(folder)}"`);
  expect(html).not.toContain("<script>");
});

test("workspace, terminal manager and canonical repo paths skip the preview server", () => {
  expect(isShellPath("/gh/owner/repo/tree/main", "/")).toBe(true);
  expect(isShellPath("/", "/webcode/")).toBe(true);
  expect(isShellPath("/webcode/", "/webcode/")).toBe(true);
  expect(isShellPath("/webcode/_dev/", "/webcode/")).toBe(true);
  expect(isShellPath("/webcode/_dev", "/webcode/")).toBe(true);
  expect(isShellPath("/webcode/gh/_dev/", "/webcode/")).toBe(true);
  expect(isShellPath("/webcode/_dev/foo", "/webcode/")).toBe(false);
  expect(isShellPath("/webcode/gh/owner/repo/tree/feature/a", "/webcode/")).toBe(true);
  for (const path of ["/gh/owner/repo/tree/main", "/webcode/github.com/owner/repo/tree/main",
    "/webcode/api/repo/a/b/tree/main", "/webcode/_wtx/", "/webcode/terminal.html", "/webcode/assets/main.js"]) {
    expect(isShellPath(path, "/webcode/")).toBe(false);
  }
});

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

test("hashed terminal JS is cached, compressed when accepted and still works without gzip", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webcode-dist-"));
  dirs.push(dir);
  await mkdir(join(dir, "assets"));
  const file = join(dir, "assets", "terminal-ab_Cd-Ef.js");
  const js = "export default 42";
  await writeFile(file, js);
  expect(await staticResponse(file, "gzip").text()).toBe(js);
  await writeFile(file + ".gz", gzipSync(js));

  const compressed = staticResponse(file, "br, gzip, deflate");
  expect(compressed.headers.get("content-type")).toContain("javascript");
  expect(compressed.headers.get("cache-control")).toContain("immutable");
  expect(compressed.headers.get("content-encoding")).toBe("gzip");
  expect(compressed.headers.get("vary")).toBe("Accept-Encoding");
  expect(gunzipSync(await compressed.arrayBuffer()).toString()).toBe(js);
  for (const accepts of [null, "br", "gzip;q=0, deflate"]) {
    const identity = staticResponse(file, accepts);
    expect(identity.headers.get("content-encoding")).toBeNull();
    expect(identity.headers.get("vary")).toBe("Accept-Encoding");
    expect(await identity.text()).toBe(js);
  }
});

test("HTML, status plugins and unversioned assets stay refreshable", () => {
  for (const file of ["terminal.html", "index.html"]) {
    expect(staticResponse(file, "gzip").headers.get("cache-control")).toBe("no-cache");
  }
  for (const file of ["plugins/git.js", "assets/main.js"]) {
    expect(staticResponse(file, "gzip").headers.get("cache-control")).toBeNull();
  }
});
