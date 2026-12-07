import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { CliError } from "./errors.js";

export interface SessionCacheOptions {
  readonly encryptionKey?: () => Promise<Buffer>;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly runCommand?: typeof runCommand;
  readonly signal?: AbortSignal;
}

type KeyBackend = "keychain" | "secret_service" | "windows_dpapi" | "file" | "provided";

interface EncryptedCache {
  readonly version: 2;
  readonly key_backend: KeyBackend;
  readonly encrypted_session: string;
}

export interface SessionCacheRecord {
  readonly value: unknown;
  readonly encrypted: boolean;
  readonly keyBackend: KeyBackend | "legacy";
}

const SERVICE = "ontrack-cli-session";
// Dedicated Keychain service for /usr/bin/security so macOS ACLs never cross-prompt
// against legacy items created by /usr/bin/osascript under SERVICE.
const SERVICE_SECURITY = "ontrack-cli-session-v2";
const SECURITY_BIN = "/usr/bin/security";
const LEGACY_KEYCHAIN_READ_SCRIPT = `
ObjC.import("Foundation")
ObjC.import("Security")
const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
const payload = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(input, $.NSUTF8StringEncoding)))
const query = $.NSMutableDictionary.alloc.init
query.setObjectForKey("genp", "class")
query.setObjectForKey(payload.service, "svce")
query.setObjectForKey(payload.id, "acct")
query.setObjectForKey(true, "r_Data")
const result = $()
const status = Number($.SecItemCopyMatching(query, result))
if (status !== -25300 && status !== 0) throw new Error("Keychain unavailable: " + status)
if (status === 0) $.NSFileHandle.fileHandleWithStandardOutput.writeData(result)
`;
const DPAPI_SCRIPT = `
$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -AssemblyName System.Security
if ($payload.operation -eq "read") {
  if (-not [IO.File]::Exists($payload.path)) { exit 0 }
  $protected = [Convert]::FromBase64String([IO.File]::ReadAllText($payload.path))
  $plaintext = [Security.Cryptography.ProtectedData]::Unprotect($protected, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  try { [Console]::Out.Write([Text.Encoding]::UTF8.GetString($plaintext)) }
  finally { [Array]::Clear($plaintext, 0, $plaintext.Length) }
} else {
  $plaintext = [Text.Encoding]::UTF8.GetBytes($payload.value)
  try {
    $protected = [Security.Cryptography.ProtectedData]::Protect($plaintext, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($payload.path)) | Out-Null
    $stream = [IO.File]::Open($payload.path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
    try {
      $bytes = [Text.Encoding]::UTF8.GetBytes([Convert]::ToBase64String($protected))
      $stream.Write($bytes, 0, $bytes.Length)
    } finally { $stream.Dispose() }
  } finally { [Array]::Clear($plaintext, 0, $plaintext.Length) }
}
`;

export class SessionKeyCommandError extends Error {
  constructor(readonly code: number | string | null, readonly detail: string) {
    super("The session key store could not be accessed.");
  }
}

async function runCommand(command: string, args: string[], input = "", signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new CliError("cancellation", "Authentication cancelled.");
  return new Promise((resolveResult, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new SessionKeyCommandError("TIMEOUT", ""));
    }, 5_000);
    const onAbort = () => {
      child.kill("SIGKILL");
      reject(new CliError("cancellation", "Authentication cancelled."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.stdin.on("error", () => undefined);
    child.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new SessionKeyCommandError(error.code ?? null, ""));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (code === 0) resolveResult(stdout.trim());
      else reject(new SessionKeyCommandError(code, stderr));
    });
    child.stdin.end(input);
  });
}

function cacheError(message: string): CliError {
  return new CliError("auth", message, undefined, "Run `ontrack auth login` to sign in again. The previous cache has been kept.");
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function readJson(path: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (error) {
    if (isMissing(error) || error instanceof SyntaxError) return undefined;
    throw cacheError("Could not read the authenticated session cache.");
  }
}

function encryptedCache(value: unknown): EncryptedCache | undefined {
  if (typeof value !== "object" || value === null || !("version" in value) || value.version !== 2) return undefined;
  if (!("key_backend" in value) || !("encrypted_session" in value) || typeof value.encrypted_session !== "string"
    || !["keychain", "secret_service", "windows_dpapi", "file", "provided"].includes(String(value.key_backend))) {
    throw cacheError("The encrypted session cache is invalid.");
  }
  return value as EncryptedCache;
}

// Memoize unlocked 32-byte keys (including in-flight promises!) per runner instance so concurrent
// calls like `doctor --live` share one OS keychain/DPAPI/secret-tool subprocess instead of spawning two.
const memoizedKeys = new WeakMap<typeof runCommand, Map<string, Promise<Buffer>>>();

function memoMapFor(runner: typeof runCommand): Map<string, Promise<Buffer>> {
  let map = memoizedKeys.get(runner);
  if (!map) {
    map = new Map<string, Promise<Buffer>>();
    memoizedKeys.set(runner, map);
  }
  return map;
}

function memoKeyFor(backend: KeyBackend, id: string, options: SessionCacheOptions): string {
  return `${backend}\0${options.homeDir ?? homedir()}\0${id}`;
}

function getMemoizedKey(backend: KeyBackend, id: string, options: SessionCacheOptions): Promise<Buffer> | undefined {
  if (options.encryptionKey) return undefined;
  return memoizedKeys.get(options.runCommand ?? runCommand)?.get(memoKeyFor(backend, id, options));
}

function deleteMemoizedKey(backend: KeyBackend, id: string, options: SessionCacheOptions): void {
  if (options.encryptionKey) return;
  memoizedKeys.get(options.runCommand ?? runCommand)?.delete(memoKeyFor(backend, id, options));
}

async function deleteKeychainItem(
  runner: typeof runCommand,
  service: string,
  id: string,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await runner(SECURITY_BIN, ["delete-generic-password", "-s", service, "-a", id], "", signal);
  } catch (error) {
    // Exit code 44 is errSecItemNotFound from /usr/bin/security.
    if (error instanceof SessionKeyCommandError && error.code === 44) return;
    throw error;
  }
}

async function fetchKeyValue(
  backend: KeyBackend,
  id: string,
  options: SessionCacheOptions,
  create: boolean,
  lockHeld = false,
): Promise<Buffer> {
  const runner = options.runCommand ?? runCommand;
  const run = (command: string, args: string[], input?: string) => runner(command, args, input, options.signal);
  const keyDir = join(options.homeDir ?? homedir(), ".config", "ontrack-cli", "keys");
  const keyPath = join(keyDir, `${id}.key`);
  const keyLock = join(keyDir, `${id}.lock`);
  const writeSecurityKey = async (secret: string): Promise<void> => {
    // Insert-only write over stdin (`security -i`) so secret material never appears in argv and
    // a concurrent process's newer v2 key is never blindly overwritten (`-U` is intentionally omitted).
    try {
      await run(
        SECURITY_BIN,
        ["-i"],
        `add-generic-password -s ${JSON.stringify(SERVICE_SECURITY)} -a ${JSON.stringify(id)} -w ${JSON.stringify(secret)}\n`,
      );
    } catch (error) {
      // Exit code 45 is errSecDuplicateItem: a concurrent process created the key first; read that winner.
      if (!(error instanceof SessionKeyCommandError && error.code === 45)) throw error;
    }
  };
  const read = async (): Promise<string> => {
    if (backend === "keychain") {
      try {
        return await run(SECURITY_BIN, ["find-generic-password", "-s", SERVICE_SECURITY, "-a", id, "-w"]);
      } catch (error) {
        // Exit code 44 is errSecItemNotFound from /usr/bin/security.
        if (error instanceof SessionKeyCommandError && error.code === 44) return "";
        throw error;
      }
    }
    if (backend === "secret_service") {
      try { return await run("secret-tool", ["lookup", "service", SERVICE, "profile", id]); }
      catch (error) { if (error instanceof SessionKeyCommandError && error.code === 1 && !error.detail.trim()) return ""; throw error; }
    }
    if (backend === "windows_dpapi") return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", DPAPI_SCRIPT], JSON.stringify({ operation: "read", path: keyPath }));
    if (backend === "file") {
      try { return (await readFile(keyPath, "utf8")).trim(); }
      catch (error) { if (isMissing(error)) return ""; throw error; }
    }
    throw cacheError("The session encryption key is unavailable.");
  };
  let value = await read();
  if (!value && backend === "keychain" && !create) {
    // Transparent one-time migration for existing users whose key was created by osascript
    // under legacy SERVICE. Serialize under the same key lock as key creation and logout so
    // concurrent logout/writes never race or resurrect a removed key.
    const migrate = async (): Promise<string> => {
      const existing = await read();
      if (existing) return existing;
      const legacy = await run("osascript", ["-l", "JavaScript", "-e", LEGACY_KEYCHAIN_READ_SCRIPT], JSON.stringify({ operation: "read", service: SERVICE, id }));
      if (!legacy) return "";
      let migrated = "";
      try {
        await writeSecurityKey(legacy);
        migrated = await read();
      } catch (error) {
        if (error instanceof CliError && error.category === "cancellation") throw error;
        throw cacheError("Could not migrate the session encryption key to the macOS Keychain.");
      }
      if (migrated !== legacy) {
        throw cacheError("Could not verify the migrated session encryption key in the macOS Keychain.");
      }
      try {
        await deleteKeychainItem(runner, SERVICE, id, options.signal);
      } catch (error) {
        if (error instanceof CliError) throw error;
        throw cacheError("Could not remove the legacy session encryption key from the macOS Keychain.");
      }
      return migrated;
    };
    value = lockHeld ? await migrate() : await withFileLock(keyLock, options, migrate);
  }
  if (!value && create) {
    const generated = randomBytes(32).toString("base64");
    if (backend === "keychain") {
      await writeSecurityKey(generated);
      // Clear any stale legacy v1 item so it cannot resurrect if the v2 item is later cleared.
      await deleteKeychainItem(runner, SERVICE, id, options.signal);
    } else if (backend === "secret_service") await run("secret-tool", ["store", "--label", "OnTrack session encryption", "service", SERVICE, "profile", id], generated);
    else if (backend === "windows_dpapi") {
      // A concurrent process may have created the key first. Read that winner.
      await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", DPAPI_SCRIPT], JSON.stringify({ operation: "write", path: keyPath, value: generated })).catch(async (error: unknown) => {
        if (!await read()) throw error;
      });
    } else if (backend === "file") {
      await mkdir(dirname(keyPath), { recursive: true, mode: 0o700 });
      await chmod(dirname(keyPath), 0o700);
      try { await writeFile(keyPath, generated, { encoding: "utf8", mode: 0o600, flag: "wx" }); }
      catch (error) { if (!(typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST")) throw error; }
    }
    value = await read();
  }
  const key = Buffer.from(value, "base64");
  if (key.length !== 32) throw cacheError("The session encryption key is missing or invalid.");
  return key;
}

// Shared renewal lock timeout/stale policy used by both auth renewal and logout so logout
// never breaks an active renewal lock early.
export const RENEW_LOCK_OPTIONS = { waitMs: 60_000, staleMs: 120_000 } as const;

async function keyValue(
  backend: KeyBackend,
  id: string,
  options: SessionCacheOptions,
  create: boolean,
  verifyStore = false,
  lockHeld = false,
): Promise<Buffer> {
  if (options.encryptionKey) {
    const key = await options.encryptionKey();
    if (key.length !== 32) throw cacheError("The session encryption key is invalid.");
    return key;
  }
  const runner = options.runCommand ?? runCommand;
  const memoKey = memoKeyFor(backend, id, options);
  const map = memoMapFor(runner);
  if (!verifyStore) {
    const existing = map.get(memoKey);
    if (existing) return existing;
  }
  const pending = fetchKeyValue(backend, id, options, create, lockHeld).catch((error: unknown) => {
    if (map.get(memoKey) === pending) map.delete(memoKey);
    throw error;
  });
  map.set(memoKey, pending);
  return pending;
}

function keyId(sessionFile: string): string {
  return createHash("sha256").update(resolve(sessionFile)).digest("hex").slice(0, 24);
}

export async function withFileLock<T>(
  lock: string,
  options: SessionCacheOptions,
  action: () => Promise<T>,
  { waitMs = 20_000, staleMs = 60_000 } = {},
): Promise<T> {
  const directory = dirname(lock);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (options.signal?.aborted) throw new CliError("cancellation", "Authentication cancelled.");
    try { await mkdir(lock, { mode: 0o700 }); break; }
    catch (error) {
      if (!(typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST")) throw error;
      const age = await stat(lock).then((value) => Date.now() - value.mtimeMs, () => 0);
      if (age > staleMs) { await rm(lock, { recursive: true, force: true }); continue; }
      if (Date.now() > deadline) throw cacheError("Timed out waiting for the session cache lock.");
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
  }
  try { return await action(); }
  finally { await rm(lock, { recursive: true, force: true }); }
}

async function cacheKey(
  sessionFile: string,
  options: SessionCacheOptions,
  backend?: KeyBackend,
  verifyStore = false,
): Promise<{ key: Buffer; backend: KeyBackend; fromMemo: boolean }> {
  const selected = backend ?? (options.encryptionKey ? "provided" : (options.platform ?? process.platform) === "darwin" ? "keychain"
    : (options.platform ?? process.platform) === "win32" ? "windows_dpapi" : "secret_service");
  const id = keyId(sessionFile);
  if (!verifyStore) {
    const memoized = getMemoizedKey(selected, id, options);
    if (memoized) return { key: await memoized, backend: selected, fromMemo: true };
  }
  const lock = join(options.homeDir ?? homedir(), ".config", "ontrack-cli", "keys", `${id}.lock`);
  try {
    const create = backend === undefined;
    const needsLock = !options.encryptionKey && (create || verifyStore);
    const read = () => keyValue(selected, id, options, create, verifyStore, needsLock);
    return { key: needsLock ? await withFileLock(lock, options, read) : await read(), backend: selected, fromMemo: false };
  } catch (error) {
    const unavailable = error instanceof SessionKeyCommandError && (error.code === "ENOENT"
      || (selected === "secret_service" && /D-Bus|DBus|Cannot autolaunch|not available|cannot connect|connection refused/i.test(error.detail)));
    if (!backend && selected === "secret_service" && unavailable) {
      const readFallback = () => keyValue("file", id, options, true, verifyStore, true);
      return { key: await withFileLock(lock, options, readFallback), backend: "file", fromMemo: false };
    }
    if (error instanceof CliError) throw error;
    throw cacheError("Could not access the session encryption key store.");
  }
}

function decryptSessionBytes(bytes: Buffer, key: Buffer, id: string): unknown {
  if (bytes.length < 28) throw new Error("Invalid ciphertext");
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(`ontrack-session:${id}`));
  decipher.setAuthTag(bytes.subarray(12, 28));
  const plaintext = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
  return JSON.parse(plaintext) as unknown;
}

export async function readSessionCache(sessionFile: string, options: SessionCacheOptions = {}): Promise<SessionCacheRecord | undefined> {
  const value = await readJson(sessionFile);
  if (value === undefined) return undefined;
  const encrypted = encryptedCache(value);
  if (!encrypted) return { value, encrypted: false, keyBackend: "legacy" };
  const id = keyId(sessionFile);
  const bytes = Buffer.from(encrypted.encrypted_session, "base64");
  try {
    const material = await cacheKey(sessionFile, options, encrypted.key_backend);
    try {
      return { value: decryptSessionBytes(bytes, material.key, id), encrypted: true, keyBackend: encrypted.key_backend };
    } catch (decryptError) {
      if (!material.fromMemo) throw decryptError;
      deleteMemoizedKey(encrypted.key_backend, id, options);
      const refreshed = await cacheKey(sessionFile, options, encrypted.key_backend);
      return { value: decryptSessionBytes(bytes, refreshed.key, id), encrypted: true, keyBackend: encrypted.key_backend };
    }
  } catch (error) {
    if (error instanceof CliError && error.category === "cancellation") throw error;
    throw cacheError("Could not decrypt the authenticated session cache.");
  }
}

export async function writeSessionCache(
  sessionFile: string,
  value: unknown,
  options: SessionCacheOptions = {},
  replaceIf?: (current: unknown) => boolean,
): Promise<unknown> {
  return withFileLock(`${sessionFile}.lock`, options, async () => {
    if (replaceIf) {
      const current = await readSessionCache(sessionFile, options);
      if (!replaceIf(current?.value)) return current?.value;
    }
    await writeEncryptedCache(sessionFile, value, options);
    return value;
  });
}

export async function clearSessionCache(sessionFile: string, options: SessionCacheOptions = {}): Promise<void> {
  const id = keyId(sessionFile);
  const keyDir = join(options.homeDir ?? homedir(), ".config", "ontrack-cli", "keys");
  const keyPath = join(keyDir, `${id}.key`);
  const keyLock = join(keyDir, `${id}.lock`);
  // Acquire locks in the same global order as renewal and writes:
  // `${sessionFile}.renew.lock` -> `${sessionFile}.lock` -> `keys/${id}.lock`.
  await withFileLock(`${sessionFile}.renew.lock`, options, () =>
    withFileLock(`${sessionFile}.lock`, options, () =>
      withFileLock(keyLock, options, async () => {
        await unlink(sessionFile).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        const platform = options.platform ?? process.platform;
        const runner = options.runCommand ?? runCommand;
        for (const backend of ["keychain", "secret_service", "windows_dpapi", "file"] as const) {
          deleteMemoizedKey(backend, id, options);
        }
        if (platform === "darwin") {
          const results = await Promise.allSettled([
            deleteKeychainItem(runner, SERVICE_SECURITY, id, options.signal),
            deleteKeychainItem(runner, SERVICE, id, options.signal),
          ]);
          const rejected = results.find((entry): entry is PromiseRejectedResult => entry.status === "rejected");
          if (rejected) {
            if (rejected.reason instanceof CliError) throw rejected.reason;
            throw cacheError("Could not remove the session encryption key from the macOS Keychain.");
          }
        } else if (platform === "linux") {
          try {
            await runner("secret-tool", ["clear", "service", SERVICE, "profile", id], "", options.signal);
          } catch (error) {
            if (error instanceof CliError) throw error;
            const unavailable = error instanceof SessionKeyCommandError && (
              error.code === "ENOENT"
              || (error.code === 1 && !error.detail.trim())
              || /D-Bus|DBus|Cannot autolaunch|not available|cannot connect|connection refused/i.test(error.detail)
            );
            if (!unavailable) throw cacheError("Could not remove the session encryption key from the secret service.");
          }
          await rm(keyPath, { force: true });
        } else if (platform === "win32") {
          await rm(keyPath, { force: true });
        }
      }),
    ),
  RENEW_LOCK_OPTIONS);
}

export async function cleanupLogoutArtifacts(options: {
  readonly sessionFile: string;
  readonly browserDir: string;
  readonly cacheDir: string;
  readonly platform: NodeJS.Platform;
  readonly signal?: AbortSignal;
  readonly clearSession?: (sessionFile: string) => Promise<void>;
  readonly clearCache?: (cacheDir: string) => Promise<void>;
}): Promise<void> {
  const errors: unknown[] = [];
  const clearSession = options.clearSession ?? ((sessionFile: string) => clearSessionCache(sessionFile, {
    platform: options.platform,
    ...(options.signal ? { signal: options.signal } : {}),
  }));
  const clearCache = options.clearCache ?? (async (cacheDir: string) => {
    const { clearReadCache } = await import("./read-cache.js");
    await clearReadCache(cacheDir);
  });
  await clearSession(options.sessionFile).catch((error: unknown) => { errors.push(error); });
  await rm(options.browserDir, { recursive: true, force: true }).catch((error: unknown) => { errors.push(error); });
  await clearCache(options.cacheDir).catch((error: unknown) => { errors.push(error); });
  if (errors.length > 0) throw errors[0];
}

async function writeEncryptedCache(sessionFile: string, value: unknown, options: SessionCacheOptions): Promise<void> {
  let previous: unknown;
  try { previous = await readJson(sessionFile); }
  catch { throw cacheError("Could not write the authenticated session cache."); }
  let existing: EncryptedCache | undefined;
  try { existing = encryptedCache(previous); }
  catch { existing = undefined; }
  let material: { key: Buffer; backend: KeyBackend };
  try {
    // Always verify/reload the key from the underlying store inside `${sessionFile}.lock` so a
    // concurrent `auth logout` deleting the key never leaves a fresh login encrypted with a dead memoized key.
    material = await cacheKey(sessionFile, options, existing?.key_backend, true);
  } catch (error) {
    // A fresh sign-in may replace a cache whose key has been lost; never delete it first.
    if (!existing || (error instanceof CliError && error.category === "cancellation")) throw error;
    material = await cacheKey(sessionFile, options, undefined, true);
  }
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", material.key, nonce);
  cipher.setAAD(Buffer.from(`ontrack-session:${keyId(sessionFile)}`));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  const stored: EncryptedCache = { version: 2, key_backend: material.backend, encrypted_session: Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64") };
  const temporary = `${sessionFile}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(sessionFile), { recursive: true, mode: 0o700 });
    await writeFile(temporary, `${JSON.stringify(stored)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(temporary, sessionFile);
  } catch {
    throw cacheError("Could not write the authenticated session cache.");
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}
