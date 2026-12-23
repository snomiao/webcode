import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildBase, builtBase } from "./build-base";

const html = (base: string) =>
  `<!doctype html><script type="module" crossorigin src="${base}assets/main-abc.js"></script>` +
  `<link rel="modulepreload" crossorigin href="${base}assets/provision-client-x.js">`;

function dist(content?: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "webcode-base-"));
  const file = path.join(dir, "index.html");
  if (content !== undefined) writeFileSync(file, content);
  return file;
}

describe("builtBase", () => {
  test("reads the base from built asset URLs", () => {
    expect(builtBase(html("/webcode/"))).toBe("/webcode/");
    expect(builtBase(html("/a/b/"))).toBe("/a/b/");
    expect(builtBase(html("/"))).toBe("/");
  });
  test("returns null for source html without built assets", () => {
    expect(builtBase(`<script type="module" src="/shell.ts"></script>`)).toBeNull();
  });
});

describe("buildBase", () => {
  // Regression: a bare `bun run build` replaced the service's /webcode/ bundle
  // with a / bundle; behind the Tailscale mount every asset 404'd ("Loading…").
  test("keeps the deployed base when WEBCODE_BASE_PATH is unset", () => {
    expect(buildBase(undefined, dist(html("/webcode/")))).toEqual({ base: "/webcode/", inherited: true });
  });
  test("an explicit WEBCODE_BASE_PATH always wins", () => {
    expect(buildBase("/", dist(html("/webcode/")))).toEqual({ base: "/", inherited: false });
    expect(buildBase("/other", dist(html("/webcode/")))).toEqual({ base: "/other/", inherited: false });
  });
  test("defaults to / without a previous build", () => {
    expect(buildBase(undefined, dist())).toEqual({ base: "/", inherited: false });
    expect(buildBase(undefined, dist(html("/")))).toEqual({ base: "/", inherited: false });
  });
});
