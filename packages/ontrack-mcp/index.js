#!/usr/bin/env node
// Runs `ontrack mcp <action>`. The ontrack CLI has no stdio server, so a client that launches this
// with no arguments gets a message on stderr instead of a hang.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const manifestPath = createRequire(import.meta.url).resolve("ontrack/package.json");
const { default: manifest } = await import(pathToFileURL(manifestPath).href, { with: { type: "json" } });
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-V")) {
  console.log(manifest.version);
  process.exit(0);
}
if (args.length === 0) {
  console.error("OnTrack's MCP server runs on your own Cloudflare account, not over stdio.\nRun `npx ontrack-mcp deploy`, then add the URL it prints to your MCP client.\nSetup: https://github.com/bunizao/ontrack-cli#remote-mcp");
  process.exit(2);
}
const bin = join(dirname(manifestPath), manifest.bin["ontrack"]);
process.argv = [process.execPath, bin, "mcp", ...args];
await import(pathToFileURL(bin).href);
