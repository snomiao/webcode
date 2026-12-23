import { existsSync, readFileSync } from "node:fs";
import { normalizeBase } from "./repo-route";

/** The base a built index.html was emitted for, from its `<base>assets/` URLs. */
export function builtBase(html: string): string | null {
  const m = html.match(/(?:src|href)="(\/(?:[a-zA-Z0-9_-]+\/)*)assets\//);
  return m ? normalizeBase(m[1]) : null;
}

/**
 * The base for `vite build`. An explicit WEBCODE_BASE_PATH wins. Without
 * one, keep the base the existing dist/ was built for: the running service
 * (`vite preview`) serves dist/ as is, so a bare `bun run build` must not
 * swap a `/webcode/` bundle for a `/` one under it (pages stay on
 * "Loading…" because every asset 404s behind the mount).
 */
export function buildBase(env: string | undefined, distIndex: string): { base: string; inherited: boolean } {
  if (env !== undefined) return { base: normalizeBase(env), inherited: false };
  const prev = existsSync(distIndex) ? builtBase(readFileSync(distIndex, "utf8")) : null;
  return prev && prev !== "/" ? { base: prev, inherited: true } : { base: "/", inherited: false };
}
