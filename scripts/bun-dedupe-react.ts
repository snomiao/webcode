import path from "node:path";
import type { BunPlugin } from "bun";

const root = path.join(import.meta.dir, "..");

/**
 * One React for the dev bundle (bunfig.toml [serve.static]). lib/wtx's
 * wtx-react has its own React 19 dev dependency; without this, WTx.tsx
 * would import it and crash on hooks. Same as @vitejs/plugin-react's dedupe.
 */
export default {
  name: "dedupe-react",
  setup(build) {
    build.onResolve({ filter: /^react(-dom)?(\/.*)?$/ }, (args) => ({ path: Bun.resolveSync(args.path, root) }));
  },
} satisfies BunPlugin;
