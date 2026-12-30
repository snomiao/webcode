import { afterEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const homes: string[] = [];

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function workspace() {
  const home = await mkdtemp(path.join(os.tmpdir(), "webcode-provision-"));
  homes.push(home);
  const folder = path.join(home, "ws", "owner", "repo", "tree", "main");
  await mkdir(path.dirname(folder), { recursive: true });
  return { home, folder };
}

async function provisionAt(home: string, recover = false, status: "inline" | "live" = "inline") {
  // Isolate WS_ROOT from the user's actual workspace without mocking Git.
  const moduleUrl = new URL("./provision.ts", import.meta.url).href;
  const { stdout } = await execFileP(process.execPath, ["-e", `
    const { provision } = await import(${JSON.stringify(moduleUrl)});
    console.log(JSON.stringify(await provision({ owner: "owner", repo: "repo", branch: "main" }, ${recover}, undefined, "${status}")));
  `], { env: { ...process.env, HOME: home, USERPROFILE: home } }); // os.homedir() reads USERPROFILE on Windows
  return JSON.parse(stdout);
}

test("flags missing Git metadata and preserves files until recovery is requested", async () => {
  const { home, folder } = await workspace();
  await mkdir(folder);
  await writeFile(path.join(folder, "README.md"), "local work\n");
  expect(await provisionAt(home)).toMatchObject({
    ok: false, reason: "missing-git", action: "error", folder,
  });
  expect(await readFile(path.join(folder, "README.md"), "utf8")).toBe("local work\n");
  expect(await readdir(folder)).toEqual(["README.md"]);
});

test("live clients open an existing checkout before status, including with an inline caller", async () => {
  const { home, folder } = await workspace();
  await execFileP("git", ["init", "-b", "main", folder]);
  const moduleUrl = new URL("./provision.ts", import.meta.url).href;
  const { stdout } = await execFileP(process.execPath, ["-e", `
    const { provision, statusOf } = await import(${JSON.stringify(moduleUrl)});
    const spec = { owner: "owner", repo: "repo", branch: "main" };
    const live = provision(spec, false, undefined, "live");
    const inline = provision(spec);
    console.log(JSON.stringify(await Promise.all([live, inline, statusOf(spec)])));
  `], { env: { ...process.env, HOME: home, USERPROFILE: home } });
  const [live, inline, snapshot] = JSON.parse(stdout);
  expect(live).toMatchObject({ ok: true, existed: true, folder });
  expect(live.git).toBeUndefined();
  expect(inline.git).toMatchObject({ branch: "main" });
  expect(snapshot).toEqual(inline.git);
});

test("live provisioning still rejects a broken .git directory", async () => {
  const { home, folder } = await workspace();
  await execFileP("git", ["init", "-b", "main", folder]);
  await writeFile(path.join(folder, ".git", "HEAD"), "damaged");
  expect(await provisionAt(home, false, "live")).toMatchObject({ ok: false, action: "error" });
});

async function localRemote(home: string, branch: string) {
  const remote = path.join(home, "remote");
  await mkdir(remote);
  const git = (args: string[]) => execFileP("git", args, { cwd: remote });
  await git(["init", "-b", branch]);
  await git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "Initial"]);
  await writeFile(path.join(home, ".gitconfig"),
    // Forward slashes: git config treats backslashes as escapes (Windows paths).
    `[url "${remote.replace(/\\/g, "/")}"]\n\tinsteadOf = https://github.com/owner/repo\n`);
}

test("recovery preserves the original files in a backup and clones a real checkout", async () => {
  const { home, folder } = await workspace();
  await mkdir(folder);
  await writeFile(path.join(folder, "local.txt"), "unsaved work");
  await localRemote(home, "main");
  const result = await provisionAt(home, true);
  expect(result).toMatchObject({ ok: true, action: "cloned", folder });
  expect(await readFile(path.join(result.backup, "local.txt"), "utf8")).toBe("unsaved work");
  const { stdout } = await execFileP("git", ["-C", folder, "branch", "--show-current"]);
  expect(stdout.trim()).toBe("main");
});

test("failed recovery still reports the preserved backup", async () => {
  const { home, folder } = await workspace();
  await mkdir(folder);
  await writeFile(path.join(folder, "local.txt"), "unsaved work");
  await localRemote(home, "other");
  const result = await provisionAt(home, true);
  expect(result).toMatchObject({ ok: false, reason: "branch-not-found" });
  expect(await readFile(path.join(result.backup, "local.txt"), "utf8")).toBe("unsaved work");
});

test("does not report a file at the destination as a usable workspace", async () => {
  const { home, folder } = await workspace();
  await writeFile(folder, "keep me");
  expect(await provisionAt(home)).toMatchObject({ ok: false, action: "error" });
  expect(await readFile(folder, "utf8")).toBe("keep me");
});

test("the live gateway streams clone progress and only marks an existing checkout cacheable", async () => {
  const { home, folder } = await workspace();
  await localRemote(home, "main");
  const moduleUrl = new URL("./gateway.ts", import.meta.url).href;
  const { stdout } = await execFileP(process.execPath, ["-e", `
    const { createGateway } = await import(${JSON.stringify(moduleUrl)});
    const gateway = createGateway("/prefix/");
    async function open(query) {
      const request = new Request("http://localhost/prefix/api/repo/owner/repo/tree/main?stream=1" + query);
      const response = await gateway.fetch(request);
      const lines = (await response.text()).trim().split("\\n").map(line => JSON.parse(line));
      return { ready: response.headers.has("x-webcode-ready"), lines };
    }
    console.log(JSON.stringify([await open("&status=live"), await open("&status=live"), await open("")]));
  `], { env: { ...process.env, HOME: home, USERPROFILE: home }, timeout: 25_000 });
  const [clone, live, ordinary] = JSON.parse(stdout);
  expect(clone.ready).toBe(false);
  expect(clone.lines[0]).toMatchObject({ type: "progress", phase: "clone" });
  expect(clone.lines.at(-1).result).toMatchObject({ ok: true, folder, action: "cloned" });
  expect(live.ready).toBe(true);
  expect(live.lines).toHaveLength(1);
  expect(live.lines[0].result.git).toBeUndefined();
  expect(ordinary.ready).toBe(false);
  expect(ordinary.lines[0].result.git.branch).toBe("main");
}, 30_000);
