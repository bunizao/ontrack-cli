import { readFileSync } from "node:fs";

declare const __ONTRACK_VERSION__: string | undefined;

function readPackageVersion(): string {
  const metadata = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown };
  if (typeof metadata.version !== "string") throw new TypeError("package.json version must be a string");
  return metadata.version;
}

export const VERSION: string = typeof __ONTRACK_VERSION__ === "string" ? __ONTRACK_VERSION__ : readPackageVersion();
