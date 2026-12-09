// Bundles src/cli.ts into dist/cli.js with code-splitting and minification,
// keeping dist/core.js + .d.ts from tsc intact and leaving heavy/native deps external.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const REQUIRE_SHIM = 'import{createRequire as __ontrackCreateRequire}from"node:module";const require=__ontrackCreateRequire(import.meta.url);\n';

// Render exact non-TTY plain root --help in a piped subprocess (isTTY/columns absent, NO_COLOR=1)
// so dist/cli.js answers plain `--help` / `-h` / bare invocations with zero module loading and zero drift.
const cliAppUrl = pathToFileURL(join(root, "dist", "cli-app.js")).href;
const helpEnv = { ...process.env, NO_COLOR: "1" };
delete helpEnv.FORCE_COLOR;
const rendered = spawnSync(
  process.execPath,
  [
    "--input-type=module",
    "-e",
    `import { executeCli } from ${JSON.stringify(cliAppUrl)};`
    + `const r = await executeCli(["--help"], { application: async () => { throw new Error("unused"); }, version: ${JSON.stringify(pkg.version)}, stdoutIsTty: false, stdoutColor: false });`
    + `if (r.exitCode !== 0) { process.stderr.write(r.stderr); process.exit(r.exitCode || 1); }`
    + `process.stdout.write(r.stdout);`,
  ],
  { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", env: helpEnv },
);
if (rendered.status !== 0 || !rendered.stdout.startsWith(`ontrack v${pkg.version}\n`) || rendered.stdout.includes("\x1b")) {
  throw new Error(`Failed to pre-render plain root help: ${rendered.stderr || rendered.stdout.slice(0, 80)}`);
}
const rootHelpText = rendered.stdout;

const result = await build({
  entryPoints: [join(root, "src", "cli.ts")],
  outdir: join(root, "dist"),
  chunkNames: "chunk-[name]-[hash]",
  bundle: true,
  splitting: true,
  minify: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "node22",
  external: [
    "@opendocsg/pdf2md",
    "@steipete/sweet-cookie",
    "okta-auth-cli",
  ],
  define: {
    __ONTRACK_VERSION__: JSON.stringify(pkg.version),
    __ONTRACK_ROOT_HELP__: JSON.stringify(rootHelpText),
  },
});

for (const file of result.outputFiles) {
  let text = file.text;
  // Inject createRequire shim only into chunks that contain bundled CJS dynamic require helpers,
  // keeping dist/cli.js completely import-free on the --version fast path.
  if (text.includes('Dynamic require of "')) {
    text = text.startsWith("#!")
      ? text.replace(/^#![^\n]*\n/u, (shebang) => `${shebang}${REQUIRE_SHIM}`)
      : `${REQUIRE_SHIM}${text}`;
  }
  mkdirSync(dirname(file.path), { recursive: true });
  writeFileSync(file.path, text, "utf8");
}
