#!/usr/bin/env bun

import { build } from "bun";
import { exec } from "child_process";
import { mkdir, writeFile } from "fs/promises";
import { promisify } from "util";

const execAsync = promisify(exec);
const minify = !process.argv.includes("--dev");
const external = ["@opentelemetry/*", "async_hooks", "node:async_hooks"];

const configs = [
  {
    entrypoints: ["./src/index.ts"],
    target: "node",
    format: "esm",
    naming: "node/[name].mjs",
  },
  {
    entrypoints: ["./src/index.ts"],
    target: "node",
    format: "cjs",
    naming: "node/[name].cjs",
  },
  {
    entrypoints: ["./src/workers/index.ts"],
    target: "browser",
    format: "esm",
    naming: "workers/[name].mjs",
  },
] as const;

await Promise.all(
  configs.map((config) =>
    build({
      entrypoints: config.entrypoints,
      outdir: "./dist",
      target: config.target,
      format: config.format,
      external,
      plugins: [
        {
          name: "external-node-async-hooks",
          setup(b) {
            b.onResolve({ filter: /^node:async_hooks$/ }, (args) => ({
              path: args.path,
              external: true,
            }));
          },
        },
      ],
      minify,
      sourcemap: minify ? "linked" : "inline",
      naming: { entry: config.naming },
    }),
  ),
);

await execAsync("bunx tsc -p tsconfig.build.json");
await mkdir("./dist/node", { recursive: true });
await writeFile("./dist/node/index.d.ts", 'export * from "../index";\n');
// The `judgeval` command. It runs the ESM build above rather than a bundle of
// its own, so the agent it loads shares one copy of the SDK with it. A .env
// is read before the SDK is, because the SDK reads its settings on import.
// Node reads it, from 20.12 on; before that the user is told it was not read.
await writeFile(
  "./dist/cli.mjs",
  `#!/usr/bin/env node
import { existsSync } from "node:fs";
if (existsSync(".env")) {
  if (process.loadEnvFile) {
    try {
      process.loadEnvFile();
    } catch (error) {
      console.error(\`judgeval: could not read .env (\${error.message}). Using exported variables only.\`);
    }
  } else console.error("judgeval: .env is only read on Node 20.12 or later. Export its variables instead.");
}
const { runCli } = await import("./node/index.mjs");
process.exit(await runCli(process.argv.slice(2)));
`,
  { mode: 0o755 },
);
console.log("✓ Build complete");
