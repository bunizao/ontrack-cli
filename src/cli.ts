#!/usr/bin/env node

declare const __ONTRACK_VERSION__: string | undefined;
declare const __ONTRACK_ROOT_HELP__: string | undefined;

function isSupportedNode(): boolean {
  if (Reflect.get(process.versions, "bun")) return true;
  const [majorText, minorText] = process.versions.node.split(".");
  const major = Number.parseInt(majorText ?? "", 10);
  const minor = Number.parseInt(minorText ?? "", 10);
  return major > 22 || (major === 22 && minor >= 5);
}

function wantsPlainRootHelp(argv: readonly string[]): boolean {
  if (argv.length > 1) return false;
  if (argv.length === 1 && argv[0] !== "-h" && argv[0] !== "--help") return false;
  if (process.stdout.isTTY === true) return false;
  const env = process.env;
  if (!env.NO_COLOR && env.FORCE_COLOR !== "0" && env.FORCE_COLOR !== "false") {
    if (env.FORCE_COLOR || env.CLICOLOR_FORCE !== undefined) return false;
  }
  return true;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  if (isSupportedNode()) {
    if (argv.length === 1 && (argv[0] === "-V" || argv[0] === "--version")) {
      const version = typeof __ONTRACK_VERSION__ === "string"
        ? __ONTRACK_VERSION__
        : (await import("./version.js")).VERSION;
      process.stdout.write(`${version}\n`);
      return 0;
    }
    if (typeof __ONTRACK_ROOT_HELP__ === "string" && wantsPlainRootHelp(argv)) {
      process.stdout.write(__ONTRACK_ROOT_HELP__);
      return 0;
    }
  }
  const { runCli } = await import("./cli-main.js");
  return runCli(argv);
}

process.exitCode = await main();
