import { createReadStream, createWriteStream } from "node:fs";
import { once } from "node:events";
import { createGunzip, createGzip } from "node:zlib";

/**
 * Minimal streaming .tar.gz (ustar) writer and reader, for backup archives. Only regular files;
 * names longer than 100 bytes use the GNU long-name entry. One file is in memory at a time.
 */

const BLOCK = 512;

function header(name: string, size: number, type: "0" | "L" = "0") {
  const h = Buffer.alloc(BLOCK);
  const put = (value: string, offset: number, length: number) => h.write(value, offset, length, "utf8");
  const octal = (n: number, length: number) => n.toString(8).padStart(length - 1, "0") + "\0";
  put(name, 0, 100);
  put(octal(0o644, 8), 100, 8);
  put(octal(0, 8), 108, 8);
  put(octal(0, 8), 116, 8);
  put(octal(size, 12), 124, 12);
  put(octal(Math.floor(Date.now() / 1000), 12), 136, 12);
  put("        ", 148, 8);
  put(type, 156, 1);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return h;
}

const padding = (size: number) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

export class TarGzWriter {
  private gzip = createGzip({ level: 6 });
  private out;
  private done: Promise<unknown>;

  constructor(file: string) {
    this.out = createWriteStream(file);
    this.gzip.pipe(this.out);
    this.done = once(this.out, "close");
  }

  private async write(chunk: Buffer) {
    if (!this.gzip.write(chunk)) await once(this.gzip, "drain");
  }

  async add(name: string, data: Buffer) {
    const bytes = Buffer.from(name, "utf8");
    if (bytes.length > 100) {
      const long = Buffer.concat([bytes, Buffer.from([0])]);
      await this.write(header("././@LongLink", long.length, "L"));
      await this.write(long);
      await this.write(padding(long.length));
    }
    await this.write(header(bytes.length > 100 ? bytes.subarray(0, 100).toString("utf8") : name, data.length));
    await this.write(data);
    await this.write(padding(data.length));
  }

  async close() {
    await this.write(Buffer.alloc(BLOCK * 2));
    this.gzip.end();
    await this.done;
  }
}

/** Bytes received but not consumed yet, kept as a list of chunks (no re-copying per chunk). */
class Queue {
  private chunks: Buffer[] = [];
  length = 0;
  push(chunk: Buffer) {
    this.chunks.push(chunk);
    this.length += chunk.length;
  }
  take(n: number): Buffer {
    const out = Buffer.allocUnsafe(n);
    let filled = 0;
    while (filled < n) {
      const first = this.chunks[0];
      const used = Math.min(first.length, n - filled);
      first.copy(out, filled, 0, used);
      filled += used;
      if (used === first.length) this.chunks.shift();
      else this.chunks[0] = first.subarray(used);
    }
    this.length -= n;
    return out;
  }
}

/** Calls onEntry for every file in the archive, in order. */
export async function readTarGz(file: string, onEntry: (name: string, data: Buffer) => Promise<void> | void) {
  const stream = createReadStream(file).pipe(createGunzip());
  const queue = new Queue();
  let longName: string | null = null;
  let pending: { name: string; size: number; type: string } | null = null;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    queue.push(chunk);
    for (;;) {
      if (!pending) {
        if (queue.length < BLOCK) break;
        const h = queue.take(BLOCK);
        if (h.every((b) => b === 0)) continue;
        const text = (offset: number, length: number) => h.subarray(offset, offset + length).toString("utf8").replace(/\0.*$/s, "");
        const size = parseInt(text(124, 12).trim() || "0", 8);
        if (Number.isNaN(size)) throw new Error("Damaged archive");
        const prefix = text(345, 155);
        const name = longName ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100));
        longName = null;
        pending = { name, size, type: text(156, 1) || "0" };
      }
      const pad = (BLOCK - (pending.size % BLOCK)) % BLOCK;
      if (queue.length < pending.size + pad) break;
      const data = queue.take(pending.size);
      if (pad) queue.take(pad);
      const entry = pending;
      pending = null;
      if (entry.type === "L") longName = data.toString("utf8").replace(/\0+$/, "");
      else if (entry.type === "0") await onEntry(entry.name, data);
    }
  }
  if (pending) throw new Error("The archive ends early");
}
