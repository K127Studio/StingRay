/** What a SQLite session recorded, row by row: https://sqlite.org/session/changeset.html */
export type Cell = string | number | Uint8Array | null;
export interface Change {
  table: string;
  op: "insert" | "update" | "delete";
  /** Which columns are the primary key, in the order of the table. */
  key: boolean[];
  /** The row before: only the key and what changed for an update. `undefined`: not recorded. */
  before: (Cell | undefined)[];
  /** The row after: only what changed for an update. */
  after: (Cell | undefined)[];
}

const OPS: Record<number, Change["op"]> = { 18: "insert", 23: "update", 9: "delete" };
const text = new TextDecoder();

/** `skip`: tables that do not matter. */
export function readChanges(data: Uint8Array, skip: (table: string) => boolean): Change[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out: Change[] = [];
  let at = 0;
  let skipped = false;
  const varint = () => {
    let value = 0;
    for (let i = 0; i < 8; i++) {
      const byte = data[at++];
      value = value * 128 + (byte & 127);
      if (byte < 128) return value;
    }
    return value * 256 + data[at++];
  };
  const cell = (): Cell | undefined => {
    const type = data[at++];
    if (type === 0) return undefined;
    if (type === 5) return null;
    if (type === 1 || type === 2) {
      at += 8;
      return type === 1 ? (skipped ? 0 : whole(view.getBigInt64(at - 8))) : view.getFloat64(at - 8);
    }
    const size = varint();
    at += size;
    const bytes = data.subarray(at - size, at);
    return type === 3 ? text.decode(bytes) : bytes.slice();
  };
  let table = "";
  let key: boolean[] = [];
  const row = () => key.map(cell);
  while (at < data.length) {
    const byte = data[at++];
    if (byte === 0x54) {
      const count = varint();
      key = Array.from(data.subarray(at, at + count), (k) => k > 0);
      at += count;
      const end = data.indexOf(0, at);
      table = text.decode(data.subarray(at, end));
      at = end + 1;
      skipped = skip(table);
      continue;
    }
    const op = OPS[byte];
    if (!op) throw new Error(`Unknown change ${byte} in a changeset`);
    at++; // whether a trigger or a key made it
    const before = op === "insert" ? [] : row();
    const after = op === "delete" ? [] : row();
    if (!skipped) out.push({ table, op, key, before, after });
  }
  return out;
}

/** D1 gives numbers back as JavaScript does: a larger one would come back different. */
function whole(value: bigint) {
  if (value > Number.MAX_SAFE_INTEGER || value < Number.MIN_SAFE_INTEGER) throw new Error(`D1 cannot keep the whole number ${value}: store it as text`);
  return Number(value);
}
