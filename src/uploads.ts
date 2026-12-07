import type { Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename, extname } from "node:path";

import { CliError } from "./errors.js";
import type { PreparedUpload, UploadRequirement } from "./types.js";

export type { PreparedUpload } from "./types.js";

const maxFileBytes = 100 * 1024 * 1024;
const maxTotalBytes = 100 * 1024 * 1024;


const contentTypes: Readonly<Record<string, string>> = {
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".zip": "application/zip",
};

async function readBoundedFile(path: string, expectedSize: number, index: number, signal?: AbortSignal): Promise<Uint8Array> {
  if (signal?.aborted) throw new CliError("cancellation", "Submission preparation cancelled");
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, "r");
  } catch {
    if (signal?.aborted) throw new CliError("cancellation", "Submission preparation cancelled");
    throw new CliError("usage", `Upload ${index + 1} must be readable: ${path}`);
  }
  try {
    const bytes = new Uint8Array(expectedSize);
    let offset = 0;
    while (offset < expectedSize) {
      if (signal?.aborted) throw new CliError("cancellation", "Submission preparation cancelled");
      const { bytesRead } = await handle.read(bytes, offset, expectedSize - offset, offset);
      if (bytesRead === 0) {
        throw new CliError("usage", `Upload ${index + 1} changed while it was being read: ${path}`);
      }
      offset += bytesRead;
    }
    const probe = new Uint8Array(1);
    const { bytesRead: trailing } = await handle.read(probe, 0, 1, offset);
    if (trailing > 0) {
      throw new CliError("usage", `Upload ${index + 1} changed while it was being read: ${path}`);
    }
    return bytes;
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (signal?.aborted) throw new CliError("cancellation", "Submission preparation cancelled");
    throw new CliError("usage", `Upload ${index + 1} must be readable: ${path}`);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function prepareUploads(
  paths: readonly string[],
  requirements: readonly UploadRequirement[],
  signal?: AbortSignal,
): Promise<PreparedUpload[]> {
  if (paths.length !== requirements.length) {
    throw new CliError("usage", `Task requires ${requirements.length} files, but received ${paths.length}. Files must follow the requirement order.`);
  }
  // Phase 1: stat every input and enforce individual + aggregate 100 MiB limits BEFORE allocating buffers.
  const preflightStats = await Promise.all(paths.map((path) => lstat(path).catch(() => undefined)));
  const validated: Array<{ readonly path: string; readonly requirement: UploadRequirement; readonly before: Stats }> = [];
  let plannedBytes = 0;
  for (let index = 0; index < paths.length; index += 1) {
    const path = paths[index]!;
    const before = preflightStats[index];
    if (!before?.isFile() || before.isSymbolicLink()) {
      throw new CliError("usage", `Upload ${index + 1} must be a readable regular file: ${path}`);
    }
    if (before.size <= 0) throw new CliError("usage", `Upload ${index + 1} is empty: ${path}`);
    if (before.size > maxFileBytes) throw new CliError("usage", `Upload ${index + 1} exceeds the 100 MiB local safety limit: ${path}`);
    plannedBytes += before.size;
    if (plannedBytes > maxTotalBytes) throw new CliError("usage", "Uploads exceed the 100 MiB total limit");
    validated.push({ path, requirement: requirements[index]!, before });
  }

  // Phase 2: read validated files concurrently with bounded allocations and changed-file checks.
  const results = await Promise.allSettled(validated.map(async ({ path, requirement, before }, index): Promise<PreparedUpload> => {
    const bytes = await readBoundedFile(path, before.size, index, signal);
    const after = await lstat(path).catch(() => undefined);
    if (
      !after?.isFile()
      || after.isSymbolicLink()
      || after.dev !== before.dev
      || after.ino !== before.ino
      || after.size !== bytes.length
      || after.mtimeMs !== before.mtimeMs
      || after.ctimeMs !== before.ctimeMs
    ) {
      throw new CliError("usage", `Upload ${index + 1} changed while it was being read: ${path}`);
    }
    const filename = basename(path);
    return {
      key: requirement.key,
      requirementName: requirement.name,
      requirementType: requirement.type,
      path,
      filename,
      contentType: contentTypes[extname(filename).toLowerCase()] ?? "application/octet-stream",
      bytes,
    };
  }));

  const uploads: PreparedUpload[] = [];
  let totalBytes = 0;
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
    totalBytes += result.value.bytes.length;
    if (totalBytes > maxTotalBytes) throw new CliError("usage", "Uploads exceed the 100 MiB total limit");
    uploads.push(result.value);
  }
  return uploads;
}
