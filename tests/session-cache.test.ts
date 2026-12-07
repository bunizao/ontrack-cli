import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CliError } from "../src/errors.js";
import { cleanupLogoutArtifacts, clearSessionCache, readSessionCache, SessionKeyCommandError, withFileLock, writeSessionCache } from "../src/session-cache.js";

const options = { encryptionKey: async () => Buffer.alloc(32, 9) };

export async function test_session_cache_encrypts_and_authenticates_credentials(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-cache-test-"));
  const file = join(directory, "session.json");
  try {
    const value = { access_token: "test-access", refresh_cookie: "test-refresh", username: "test-user" };
    await writeSessionCache(file, value, options);
    const raw = await readFile(file, "utf8");
    assert.doesNotMatch(raw, /test-access|test-refresh|test-user/);
    assert.deepEqual((await readSessionCache(file, options))?.value, value);
    if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
    const tampered = JSON.parse(raw) as { encrypted_session: string };
    const bytes = Buffer.from(tampered.encrypted_session, "base64");
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
    tampered.encrypted_session = bytes.toString("base64");
    await writeFile(file, JSON.stringify(tampered));
    await assert.rejects(readSessionCache(file, options), (error) => error instanceof CliError && /decrypt/u.test(error.message));
    assert.equal(await readFile(file, "utf8"), JSON.stringify(tampered));
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function test_session_cache_does_not_delete_data_when_the_key_is_wrong(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-cache-key-"));
  const file = join(directory, "session.json");
  try {
    await writeSessionCache(file, { access_token: "test-access" }, options);
    const before = await readFile(file, "utf8");
    await assert.rejects(readSessionCache(file, { encryptionKey: async () => Buffer.alloc(32, 10) }), CliError);
    assert.equal(await readFile(file, "utf8"), before);
    await assert.rejects(readSessionCache(file, { encryptionKey: async () => Buffer.alloc(1) }), CliError);
    assert.equal(await readFile(file, "utf8"), before);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function test_session_cache_uses_a_private_key_file_when_secret_service_is_absent(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-cache-file-"));
  const file = join(directory, "session.json");
  const local = { platform: "linux" as const, homeDir: directory, runCommand: async () => { throw new SessionKeyCommandError("ENOENT", ""); } };
  try {
    await writeSessionCache(file, { access_token: "test-access" }, local);
    const record = await readSessionCache(file, local);
    assert.equal(record?.keyBackend, "file");
    assert.deepEqual(record?.value, { access_token: "test-access" });
    assert.doesNotMatch(await readFile(file, "utf8"), /test-access/);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function test_session_cache_keeps_legacy_data_if_keychain_access_is_denied(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-cache-denied-"));
  const file = join(directory, "session.json");
  const legacy = '{"access_token":"test-access"}';
  try {
    await writeFile(file, legacy);
    await assert.rejects(writeSessionCache(file, { access_token: "replacement" }, {
      platform: "darwin", homeDir: directory,
      runCommand: async () => { throw new SessionKeyCommandError(1, "Keychain access denied"); },
    }), CliError);
    assert.equal(await readFile(file, "utf8"), legacy);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function test_native_key_backends_use_stdin_for_secret_key_material(): Promise<void> {
  for (const platform of ["darwin", "win32", "linux"] as const) {
    const directory = await mkdtemp(join(tmpdir(), "ontrack-native-key-"));
    const file = join(directory, "session.json");
    let material = "";
    const local = {
      platform, homeDir: directory,
      runCommand: async (command: string, args: string[], input = "") => {
        assert.equal(args.join(" ").includes(material || "unavailable-key-marker"), false);
        if (command === "secret-tool") {
          if (args[0] === "lookup") return material;
          assert.equal(args[0], "store");
          material = input;
        } else if (command === "/usr/bin/security") {
          if (args[0] === "find-generic-password") {
            if (!material) throw new SessionKeyCommandError(44, "item not found");
            return material;
          }
          if (args[0] === "delete-generic-password") {
            return "";
          }
          assert.deepEqual(args, ["-i"]);
          const match = /-w\s+"([^"]+)"/u.exec(input);
          assert.ok(match?.[1], "macOS security write must pass key material over stdin");
          material = match[1];
        } else {
          const payload = JSON.parse(input) as { operation: string; value?: string };
          if (payload.operation === "read") return material;
          assert.equal(payload.operation, "write");
          material = payload.value!;
        }
        assert.equal(args.join(" ").includes(material), false);
        return "";
      },
    };
    try {
      await writeSessionCache(file, { access_token: "native-test-access" }, local);
      assert.equal(Buffer.from(material, "base64").length, 32);
      assert.deepEqual((await readSessionCache(file, local))?.value, { access_token: "native-test-access" });
      assert.doesNotMatch(await readFile(file, "utf8"), /native-test-access/);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
}

export async function test_session_cache_memoizes_key_within_process(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-memo-key-"));
  const file = join(directory, "session.json");
  let reads = 0;
  let material = Buffer.alloc(32, 42).toString("base64");
  const local = {
    platform: "darwin" as const,
    homeDir: directory,
    runCommand: async (command: string, args: string[]) => {
      assert.equal(command, "/usr/bin/security");
      if (args[0] === "find-generic-password") {
        reads += 1;
        return material;
      }
      throw new Error(`unexpected write: ${args.join(" ")}`);
    },
  };
  try {
    await writeSessionCache(file, { access_token: "memo-1" }, local);
    const [first, second, third] = await Promise.all([
      readSessionCache(file, local),
      readSessionCache(file, local),
      readSessionCache(file, local),
    ]);
    assert.deepEqual(first?.value, { access_token: "memo-1" });
    assert.deepEqual(second?.value, { access_token: "memo-1" });
    assert.deepEqual(third?.value, { access_token: "memo-1" });
    assert.equal(reads, 1, "in-process key memoization must avoid repeated keychain subprocesses");
    await writeSessionCache(file, { access_token: "memo-2" }, local);
    assert.equal(reads, 2, "writes must verify the key in the store under lock");
    assert.deepEqual((await readSessionCache(file, local))?.value, { access_token: "memo-2" });
    assert.equal(reads, 2, "subsequent reads must reuse the verified memoized key");
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function test_session_cache_migrates_legacy_osascript_keychain_item(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-migrate-key-"));
  const file = join(directory, "session.json");
  const legacyKey = Buffer.alloc(32, 77);
  let legacyStore = legacyKey.toString("base64");
  let securityKey = "";
  let osaReads = 0;
  const deletedServices: string[] = [];
  const runCommand = async (command: string, args: string[], input = "") => {
    if (command === "/usr/bin/security") {
      if (args[0] === "find-generic-password") {
        if (!securityKey) throw new SessionKeyCommandError(44, "not found");
        return securityKey;
      }
      if (args[0] === "delete-generic-password") {
        const serviceIndex = args.indexOf("-s");
        const service = serviceIndex >= 0 ? args[serviceIndex + 1] ?? "" : "";
        deletedServices.push(service);
        if (service === "ontrack-cli-session") legacyStore = "";
        if (service === "ontrack-cli-session-v2") securityKey = "";
        return "";
      }
      assert.deepEqual(args, ["-i"]);
      const match = /-w\s+"([^"]+)"/u.exec(input);
      assert.ok(match?.[1]);
      securityKey = match[1];
      return "";
    }
    if (command === "osascript") {
      osaReads += 1;
      const payload = JSON.parse(input) as { operation: string };
      assert.equal(payload.operation, "read");
      return legacyStore;
    }
    throw new Error(`unexpected command ${command}`);
  };
  try {
    // Write a session encrypted with the legacy key (marked as keychain backend via raw rewrite).
    await writeSessionCache(file, { access_token: "migrated-token" }, { encryptionKey: async () => legacyKey });
    const stored = JSON.parse(await readFile(file, "utf8")) as { version: number; key_backend: string; encrypted_session: string };
    stored.key_backend = "keychain";
    await writeFile(file, JSON.stringify(stored));

    // First read falls back to legacy osascript once, writes to /usr/bin/security, and deletes legacy v1 item.
    const first = await readSessionCache(file, { platform: "darwin", homeDir: directory, runCommand });
    assert.deepEqual(first?.value, { access_token: "migrated-token" });
    assert.equal(osaReads, 1);
    assert.equal(securityKey, legacyKey.toString("base64"));
    assert.equal(legacyStore, "", "legacy v1 Keychain item must be deleted after verified v2 migration");
    assert.deepEqual(deletedServices, ["ontrack-cli-session"]);

    // A fresh process (new runCommand ref, no memo) reads directly from /usr/bin/security without osascript!
    const second = await readSessionCache(file, {
      platform: "darwin",
      homeDir: directory,
      runCommand: async (command, args, input) => runCommand(command, args, input),
    });
    assert.deepEqual(second?.value, { access_token: "migrated-token" });
    assert.equal(osaReads, 1, "subsequent processes must use /usr/bin/security directly without osascript");

    // clearSessionCache removes the file, clears memoized keys, and deletes both v2 and legacy v1 Keychain items.
    await clearSessionCache(file, { platform: "darwin", homeDir: directory, runCommand });
    assert.equal(securityKey, "");
    assert.equal(legacyStore, "");
    assert.ok(deletedServices.includes("ontrack-cli-session-v2"), "clearSessionCache must remove v2 Keychain item");
    assert.equal(await readSessionCache(file, { platform: "darwin", homeDir: directory, runCommand }), undefined);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function test_session_cache_surfaces_failed_migration_and_preserves_legacy_item(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-migrate-fail-"));
  const file = join(directory, "session.json");
  const legacyKey = Buffer.alloc(32, 88);
  let deletedLegacy = false;
  const runCommand = async (command: string, args: string[]) => {
    if (command === "/usr/bin/security") {
      if (args[0] === "find-generic-password") throw new SessionKeyCommandError(44, "not found");
      if (args[0] === "delete-generic-password") {
        deletedLegacy = true;
        return "";
      }
      throw new SessionKeyCommandError(1, "Keychain write denied");
    }
    if (command === "osascript") return legacyKey.toString("base64");
    throw new Error(`unexpected command ${command}`);
  };
  try {
    await writeSessionCache(file, { access_token: "still-safe" }, { encryptionKey: async () => legacyKey });
    const stored = JSON.parse(await readFile(file, "utf8")) as { version: number; key_backend: string; encrypted_session: string };
    stored.key_backend = "keychain";
    await writeFile(file, JSON.stringify(stored));

    await assert.rejects(
      readSessionCache(file, { platform: "darwin", homeDir: directory, runCommand }),
      (error) => error instanceof CliError && error.category === "auth",
    );
    assert.equal(deletedLegacy, false, "failed migration must never delete the legacy Keychain item");
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function test_clear_session_cache_serializes_with_writes_and_surfaces_keychain_errors(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-clear-lock-"));
  const file = join(directory, "session.json");
  try {
    await writeSessionCache(file, { access_token: "live-token" }, options);

    // 1. Hold `${file}.lock` to prove clearSessionCache waits for in-flight writes before removing the file.
    let clearFinished = false;
    let releaseLock!: () => void;
    const heldLock = new Promise<void>((resolve) => { releaseLock = resolve; });
    const lockTask = withFileLock(`${file}.lock`, {}, async () => { await heldLock; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const clearTask = clearSessionCache(file, {
      platform: "darwin",
      homeDir: directory,
      runCommand: async () => { throw new SessionKeyCommandError(44, "not found"); },
    }).then(() => { clearFinished = true; });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(clearFinished, false, "clearSessionCache must wait for the session file lock");
    releaseLock();
    await Promise.all([lockTask, clearTask]);
    assert.equal(clearFinished, true);
    assert.equal(await readSessionCache(file, options), undefined);

    // 2. Non-44 Keychain deletion errors must surface instead of being swallowed silently.
    await assert.rejects(
      clearSessionCache(file, {
        platform: "darwin",
        homeDir: directory,
        runCommand: async () => { throw new SessionKeyCommandError(36, "Keychain is locked"); },
      }),
      (error) => error instanceof CliError && error.category === "auth",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function test_keychain_migration_is_insert_only_and_never_overwrites_concurrent_v2_key(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-migrate-insert-only-"));
  const file = join(directory, "session.json");
  const legacyKey = Buffer.alloc(32, 33);
  const newerV2Key = Buffer.alloc(32, 99).toString("base64");
  let v2Store = "";
  let usedUpdateFlag = false;
  let deletedLegacy = false;
  let findCalls = 0;
  const runCommand = async (command: string, args: string[], input = "") => {
    if (command === "/usr/bin/security") {
      if (args[0] === "find-generic-password") {
        findCalls += 1;
        if (!v2Store) throw new SessionKeyCommandError(44, "not found");
        return v2Store;
      }
      if (args[0] === "delete-generic-password") {
        deletedLegacy = true;
        return "";
      }
      assert.deepEqual(args, ["-i"]);
      if (/\s-U\b/u.test(input)) usedUpdateFlag = true;
      // Simulate another process inserting a newer v2 key right before migration writes.
      v2Store = newerV2Key;
      throw new SessionKeyCommandError(45, "duplicate item");
    }
    if (command === "osascript") {
      return legacyKey.toString("base64");
    }
    throw new Error(`unexpected command ${command}`);
  };
  try {
    await writeSessionCache(file, { access_token: "old-session" }, { encryptionKey: async () => legacyKey });
    const stored = JSON.parse(await readFile(file, "utf8")) as { version: number; key_backend: string; encrypted_session: string };
    stored.key_backend = "keychain";
    await writeFile(file, JSON.stringify(stored));

    await assert.rejects(
      readSessionCache(file, { platform: "darwin", homeDir: directory, runCommand }),
      (error) => error instanceof CliError && error.category === "auth",
    );
    assert.equal(usedUpdateFlag, false, "migration must be insert-only and never pass -U");
    assert.equal(v2Store, newerV2Key, "migration must preserve a concurrent newer v2 key");
    assert.equal(deletedLegacy, false, "migration must not delete legacy key if v2 holds a different key");
    assert.ok(findCalls >= 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function test_write_session_cache_recreates_key_after_concurrent_logout_deletes_it(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-write-after-logout-"));
  const file = join(directory, "session.json");
  let storedKey = "";
  const makeRunner = () => async (command: string, args: string[], input = "") => {
    assert.equal(command, "/usr/bin/security");
    if (args[0] === "find-generic-password") {
      if (!storedKey) throw new SessionKeyCommandError(44, "not found");
      return storedKey;
    }
    if (args[0] === "delete-generic-password") {
      if (args.includes("ontrack-cli-session-v2")) storedKey = "";
      return "";
    }
    assert.deepEqual(args, ["-i"]);
    const match = /-w\s+"([^"]+)"/u.exec(input);
    assert.ok(match?.[1]);
    storedKey = match[1];
    return "";
  };
  const process1 = { platform: "darwin" as const, homeDir: directory, runCommand: makeRunner() };
  const process2 = { platform: "darwin" as const, homeDir: directory, runCommand: makeRunner() };
  const process3 = { platform: "darwin" as const, homeDir: directory, runCommand: makeRunner() };
  try {
    // Process 1 writes & reads, warming its in-process memoized key.
    await writeSessionCache(file, { access_token: "old-session" }, process1);
    assert.deepEqual((await readSessionCache(file, process1))?.value, { access_token: "old-session" });
    const oldKey = storedKey;
    assert.ok(oldKey);

    // Concurrent Process 2 runs logout (deletes session file + Keychain item, unknown to Process 1's memo).
    await clearSessionCache(file, process2);
    assert.equal(storedKey, "");

    // Process 1 writes a fresh login: must detect the missing key in Keychain and create a fresh one under lock.
    await writeSessionCache(file, { access_token: "fresh-login" }, process1);
    assert.ok(storedKey && storedKey !== oldKey, "writeSessionCache must generate and store a fresh Keychain key");

    // Brand-new Process 3 (no memo) must decrypt the fresh login cleanly.
    assert.deepEqual((await readSessionCache(file, process3))?.value, { access_token: "fresh-login" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function test_clear_session_cache_respects_120s_renewal_lock_stale_threshold(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-renew-lock-stale-"));
  const file = join(directory, "session.json");
  const renewLock = `${file}.renew.lock`;
  try {
    await mkdir(renewLock, { mode: 0o700 });
    const seventyFiveSecondsAgo = new Date(Date.now() - 75_000);
    await utimes(renewLock, seventyFiveSecondsAgo, seventyFiveSecondsAgo);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120);
    try {
      await assert.rejects(
        clearSessionCache(file, {
          platform: "darwin",
          homeDir: directory,
          signal: controller.signal,
          runCommand: async () => { throw new SessionKeyCommandError(44, "not found"); },
        }),
        (error) => error instanceof CliError && error.category === "cancellation",
      );
    } finally {
      clearTimeout(timer);
    }
    // The 75-second-old active renewal lock must NOT have been broken (threshold is 120s).
    await stat(renewLock);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function test_logout_clears_browser_profile_and_read_cache_even_when_keychain_delete_fails(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ontrack-logout-cleanup-"));
  const sessionFile = join(directory, "session.json");
  const browserDir = join(directory, "browser");
  const cacheDir = join(directory, "cache");
  try {
    await mkdir(browserDir, { recursive: true });
    await writeFile(join(browserDir, "Cookies"), "secret-browser-cookie");
    await mkdir(join(cacheDir, "projects"), { recursive: true });
    await writeFile(join(cacheDir, "projects", "cached.json"), '{"cached":true}');

    const keychainError = new CliError("auth", "Could not remove the session encryption key from the macOS Keychain.");
    await assert.rejects(
      cleanupLogoutArtifacts({
        sessionFile,
        browserDir,
        cacheDir,
        platform: "darwin",
        clearSession: async () => { throw keychainError; },
      }),
      (error) => error === keychainError,
    );

    await assert.rejects(stat(browserDir), { code: "ENOENT" }, "browser profile must be removed even if Keychain deletion fails");
    await assert.rejects(stat(join(cacheDir, "projects", "cached.json")), { code: "ENOENT" }, "read cache must be cleared even if Keychain deletion fails");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
