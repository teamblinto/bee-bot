import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { openBackup, readLines, writeBackup } from "./backupFile.ts";

const fastKdf = { n: 2 ** 14, r: 8, p: 1 };
const limits = { lineBytes: 1 << 20, totalBytes: 1 << 30 };

let dir: string;
beforeEach(async () => {
  dir = await NodeFS.mkdtemp(NodePath.join(NodeOS.tmpdir(), "beebot-backupfile-"));
});
afterEach(async () => {
  await NodeFS.rm(dir, { recursive: true, force: true });
});

async function* lines(count: number) {
  for (let index = 0; index < count; index += 1) {
    // Random enough that gzip can't shrink it below several chunks.
    yield `${JSON.stringify({ index, noise: NodeCrypto.randomBytes(640).toString("hex") })}\n`;
  }
}

async function readAll(path: string, password: string) {
  const opened = await openBackup(path, password);
  const out: string[] = [];
  for await (const line of readLines(path, opened, limits)) {
    out.push(line);
  }
  return out;
}

async function problemOf(work: Promise<unknown>) {
  const error = await work.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  return (error as { problem?: string } | undefined)?.problem;
}

describe("backup file", () => {
  it("reads back what it wrote, across chunks", async () => {
    const path = NodePath.join(dir, "a.beebot");
    await writeBackup(path, "pass", "0.1.0", lines(4_000), fastKdf);
    expect((await NodeFS.stat(path)).size).toBeGreaterThan(2 << 20);
    const read = await readAll(path, "pass");
    expect(read).toHaveLength(4_000);
    expect(JSON.parse(read[3_999] ?? "")).toMatchObject({ index: 3_999 });
  });

  it("refuses a wrong password, a tampered chunk, a cut file and swapped chunks", async () => {
    const path = NodePath.join(dir, "a.beebot");
    await writeBackup(path, "pass", "0.1.0", lines(4_000), fastKdf);
    expect(await problemOf(readAll(path, "nope"))).toBe("wrong_password");

    const bytes = await NodeFS.readFile(path);
    const tampered = Buffer.from(bytes);
    tampered[bytes.length - 100] = (tampered[bytes.length - 100] ?? 0) ^ 1;
    await NodeFS.writeFile(path, tampered);
    expect(await problemOf(readAll(path, "pass"))).toBe("unreadable");

    const opened = await openBackup(NodePath.join(dir, "a.beebot"), "pass");
    const frame = 5 + (1 << 20) + 16;
    // Cut exactly at a chunk boundary, where only the last flag can tell.
    await NodeFS.writeFile(path, bytes.subarray(0, opened.start + frame));
    expect(await problemOf(readAll(path, "pass"))).toBe("unreadable");

    const head = bytes.subarray(0, opened.start);
    const first = bytes.subarray(opened.start, opened.start + frame);
    const second = bytes.subarray(opened.start + frame, opened.start + 2 * frame);
    const rest = bytes.subarray(opened.start + 2 * frame);
    await NodeFS.writeFile(path, Buffer.concat([head, second, first, rest]));
    expect(await problemOf(readAll(path, "pass"))).toBe("wrong_password");
    await NodeFS.writeFile(path, Buffer.concat([head, first, first, second, rest]));
    expect(await problemOf(readAll(path, "pass"))).toBe("unreadable");
  });

  it("says which Bee Bot made a newer file, and refuses what isn't a backup", async () => {
    const path = NodePath.join(dir, "new.beebot");
    const header = Buffer.from(JSON.stringify({ format: 2, appVersion: "2.3.0" }));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(header.length);
    await NodeFS.writeFile(path, Buffer.concat([Buffer.from("BEEBOT-BACKUP\n"), length, header]));
    const error = await openBackup(path, "pass").catch((caught: unknown) => caught);
    expect(error).toMatchObject({ problem: "newer_version", version: "2.3.0" });

    await NodeFS.writeFile(path, "PK\u0003\u0004 a zip");
    expect(await problemOf(openBackup(path, "pass"))).toBe("not_a_backup");
  });
});
