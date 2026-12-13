// Bundle the HTTP handler into one ESM file for the Supabase Edge Function
// (supabase/functions/mcp). Deno resolves Node built-ins only with the "node:"
// prefix, so bare built-in imports from dependencies are rewritten to it.
import { build } from "esbuild";
import { builtinModules } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const builtins = new Set(builtinModules.filter((m) => !m.startsWith("_")));

await build({
  entryPoints: [join(root, "src", "http.ts")],
  outfile: join(root, "..", "supabase", "functions", "mcp", "mcp.bundle.mjs"),
  bundle: true,
  format: "esm",
  platform: "node",
  target: "es2022",
  legalComments: "none",
  banner: { js: 'import process from "node:process";' },
  plugins: [
    {
      name: "node-prefix",
      setup(b) {
        b.onResolve({ filter: /^[a-z_]+(\/[a-z_]+)?$/ }, (args) => {
          const base = args.path.split("/")[0];
          if (builtins.has(base)) return { path: `node:${args.path}`, external: true };
          return undefined;
        });
        b.onResolve({ filter: /^node:/ }, (args) => ({ path: args.path, external: true }));
      },
    },
  ],
  logLevel: "info",
});
