import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeStream from "node:stream";
import * as NodeZlib from "node:zlib";

import { z } from "zod";

import { TransferError } from "./transfer.ts";

// A `.beebot` file: magic, u32 header length, plain JSON header, then sealed chunks of gzipped
// JSON lines. Each chunk is `u32 length | u8 last | AES-256-GCM(body) | tag`; its index and last
// flag are in the nonce and AAD, with the header's hash, so a cut, reordered or swapped chunk fails.
const magic = Buffer.from("BEEBOT-BACKUP\n");
export const formatVersion = 1;
const chunkBytes = 1 << 20;
const maxHeaderBytes = 4096;

export type Kdf = { name: "scrypt"; n: number; r: number; p: number; salt: string };
export const defaultKdf = { n: 2 ** 17, r: 8, p: 1 };

const KdfSchema = z.object({
  name: z.literal("scrypt"),
  n: z
    .number()
    .int()
    .min(2 ** 14)
    .max(2 ** 17)
    .refine((n) => (n & (n - 1)) === 0),
  // The header is read before the password can be checked, so its cost is capped at 128 MB.
  r: z.number().int().min(1).max(8),
  p: z.number().int().min(1).max(1),
  salt: z.base64().max(64),
});
const Versioned = z.object({ format: z.number().int(), appVersion: z.string().max(40) });
const Header = Versioned.extend({ kdf: KdfSchema });
export type Header = z.infer<typeof Header>;

export function deriveKey(password: string, kdf: Kdf) {
  const { n, r, p } = kdf;
  // Node refuses past 32 MB by default; scrypt needs 128 * n * r * p bytes.
  const maxmem = 128 * n * r * p + (1 << 20);
  return new Promise<Buffer>((resolve, reject) =>
    NodeCrypto.scrypt(
      password.normalize("NFC"),
      Buffer.from(kdf.salt, "base64"),
      32,
      { N: n, r, p, maxmem },
      (error, key) => (error ? reject(error) : resolve(key)),
    ),
  );
}

const nonceOf = (index: bigint) => {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(index, 4);
  return nonce;
};
const aadOf = (headerHash: Buffer, index: bigint, last: boolean) => {
  const aad = Buffer.alloc(41);
  headerHash.copy(aad);
  aad.writeBigUInt64BE(index, 32);
  aad[40] = last ? 1 : 0;
  return aad;
};

function sealer(key: Buffer, headerHash: Buffer) {
  let index = 0n;
  let held: Buffer[] = [];
  let size = 0;
  const seal = (plain: Buffer, last: boolean) => {
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, nonceOf(index));
    cipher.setAAD(aadOf(headerHash, index, last));
    index += 1n;
    const frame = Buffer.alloc(5);
    frame.writeUInt32BE(plain.length);
    frame[4] = last ? 1 : 0;
    return Buffer.concat([frame, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  };
  return new NodeStream.Transform({
    transform(chunk: Buffer, _encoding, done) {
      held.push(chunk);
      size += chunk.length;
      if (size > chunkBytes) {
        let all = Buffer.concat(held);
        while (all.length > chunkBytes) {
          this.push(seal(all.subarray(0, chunkBytes), false));
          all = all.subarray(chunkBytes);
        }
        held = [all];
        size = all.length;
      }
      done();
    },
    flush(done) {
      done(null, seal(Buffer.concat(held), true));
    },
  });
}

// Only authenticated bytes leave this stream. A first chunk that fails means the password is wrong.
function opener(key: Buffer, headerHash: Buffer) {
  let index = 0n;
  let held: Buffer = Buffer.alloc(0);
  let ended = false;
  return new NodeStream.Transform({
    transform(chunk: Buffer, _encoding, done) {
      held = held.length === 0 ? chunk : Buffer.concat([held, chunk]);
      while (held.length >= 5) {
        const length = held.readUInt32BE(0);
        const last = held[4];
        if (ended || length > chunkBytes || (last !== 0 && last !== 1)) {
          done(new TransferError("unreadable"));
          return;
        }
        if (held.length < 5 + length + 16) {
          break;
        }
        const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, nonceOf(index));
        decipher.setAAD(aadOf(headerHash, index, last === 1));
        decipher.setAuthTag(held.subarray(5 + length, 5 + length + 16));
        try {
          this.push(
            Buffer.concat([decipher.update(held.subarray(5, 5 + length)), decipher.final()]),
          );
        } catch {
          done(new TransferError(index === 0n ? "wrong_password" : "unreadable"));
          return;
        }
        held = held.subarray(5 + length + 16);
        index += 1n;
        ended = last === 1;
      }
      done();
    },
    flush(done) {
      done(ended && held.length === 0 ? null : new TransferError("unreadable"));
    },
  });
}

function encodeHeader(header: Header) {
  const json = Buffer.from(JSON.stringify(header));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.length);
  const bytes = Buffer.concat([magic, length, json]);
  return { bytes, hash: NodeCrypto.createHash("sha256").update(bytes).digest() };
}

// Writes `lines` (each already ending in a newline) sealed with the password.
export async function writeBackup(
  path: string,
  password: string,
  appVersion: string,
  lines: AsyncIterable<string>,
  kdfParams = defaultKdf,
) {
  const kdf: Kdf = {
    name: "scrypt",
    ...kdfParams,
    salt: NodeCrypto.randomBytes(16).toString("base64"),
  };
  const header = encodeHeader({ format: formatVersion, appVersion, kdf });
  const key = await deriveKey(password, kdf);
  const file = NodeFS.createWriteStream(path, { flags: "wx" });
  file.write(header.bytes);
  await NodeStream.promises.pipeline(
    NodeStream.Readable.from(lines),
    NodeZlib.createGzip(),
    sealer(key, header.hash),
    file,
  );
}

// Reads the plain header and derives the key. Refusals: not_a_backup, newer_version (with the
// version of Bee Bot that made it), unreadable.
export async function openBackup(path: string, password: string) {
  const file = await NodeFS.promises.open(path, "r");
  try {
    const start = Buffer.alloc(magic.length + 4);
    const { bytesRead } = await file.read(start, 0, start.length, 0);
    if (bytesRead < start.length || !start.subarray(0, magic.length).equals(magic)) {
      throw new TransferError("not_a_backup");
    }
    const length = start.readUInt32BE(magic.length);
    if (length > maxHeaderBytes) {
      throw new TransferError("unreadable");
    }
    const json = Buffer.alloc(length);
    await file.read(json, 0, length, start.length);
    let raw: unknown;
    try {
      raw = JSON.parse(json.toString());
    } catch {
      throw new TransferError("unreadable");
    }
    const versioned = Versioned.safeParse(raw);
    if (!versioned.success) {
      throw new TransferError("unreadable");
    }
    if (versioned.data.format > formatVersion) {
      throw Object.assign(new TransferError("newer_version"), {
        version: versioned.data.appVersion,
      });
    }
    const header = Header.safeParse(raw);
    if (!header.success || header.data.format !== formatVersion) {
      throw new TransferError("unreadable");
    }
    const bytes = Buffer.concat([start, json]);
    return {
      header: header.data,
      key: await deriveKey(password, header.data.kdf),
      start: bytes.length,
      hash: NodeCrypto.createHash("sha256").update(bytes).digest(),
    };
  } finally {
    await file.close();
  }
}
export type OpenedBackup = Awaited<ReturnType<typeof openBackup>>;

// Each line, once its chunk has been authenticated. Everything else is `unreadable`.
export async function* readLines(
  path: string,
  opened: OpenedBackup,
  limits: { lineBytes: number; totalBytes: number },
) {
  let failure: unknown;
  const out = NodeStream.pipeline(
    NodeFS.createReadStream(path, { start: opened.start }),
    opener(opened.key, opened.hash),
    NodeZlib.createGunzip(),
    (error) => {
      failure = error ?? failure;
    },
  );
  let parts: Buffer[] = [];
  let size = 0;
  let total = 0;
  try {
    for await (const chunk of out as AsyncIterable<Buffer>) {
      total += chunk.length;
      if (total > limits.totalBytes) {
        throw new TransferError("too_large");
      }
      let start = 0;
      for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
        size += end - start;
        if (size > limits.lineBytes) {
          throw new TransferError("too_large");
        }
        parts.push(chunk.subarray(start, end));
        yield Buffer.concat(parts).toString();
        parts = [];
        size = 0;
        start = end + 1;
      }
      size += chunk.length - start;
      if (size > limits.lineBytes) {
        throw new TransferError("too_large");
      }
      parts.push(chunk.subarray(start));
    }
  } catch (error) {
    const cause = failure ?? error;
    throw cause instanceof TransferError ? cause : new TransferError("unreadable");
  } finally {
    out.destroy();
  }
  if (failure !== undefined) {
    throw failure instanceof TransferError ? failure : new TransferError("unreadable");
  }
  if (size > 0) {
    throw new TransferError("unreadable");
  }
}
