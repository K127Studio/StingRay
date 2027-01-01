/**
 * A set of whole numbers, small and quick to cross with others, after Roaring bitmaps (https://roaringbitmap.org).
 * Numbers are divided into groups of 65,536. A group with few is a sorted list, one with many a bit for each number:
 * whichever is smaller. Sets never change: a new one is made.
 */
const WORDS = 2048;
/** Up to here the list is the smaller one. */
const LIST_MAX = 4096;

/** List: the numbers. Bits: a bit for each. */
type Group = { list: Uint16Array; bits: null; size: number } | { list: null; bits: Uint32Array; size: number };

const ones = (x: number) => {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
};
const hasBit = (bits: Uint32Array, n: number) => (bits[n >>> 5] & (1 << (n & 31))) !== 0;

function ofList(list: Uint16Array): Group {
  if (list.length <= LIST_MAX) return { list, bits: null, size: list.length };
  const bits = new Uint32Array(WORDS);
  for (const n of list) bits[n >>> 5] |= 1 << (n & 31);
  return { list: null, bits, size: list.length };
}
function ofBits(bits: Uint32Array): Group {
  let size = 0;
  for (let i = 0; i < WORDS; i++) size += ones(bits[i]);
  if (size > LIST_MAX) return { list: null, bits, size };
  const list = new Uint16Array(size);
  let at = 0;
  eachBit(bits, (n) => void (list[at++] = n));
  return { list, bits: null, size };
}
function eachBit(bits: Uint32Array, fn: (n: number) => void) {
  for (let i = 0; i < WORDS; i++)
    for (let word = bits[i]; word; word &= word - 1) fn(i * 32 + (31 - Math.clz32(word & -word)));
}

/** The numbers two groups share; only how many when `out` is null. */
function shared(a: Group, b: Group, out: Uint16Array | null): number {
  let n = 0;
  if (a.list && b.list) {
    for (let i = 0, j = 0; i < a.list.length && j < b.list.length; ) {
      const [x, y] = [a.list[i], b.list[j]];
      if (x === y) {
        if (out) out[n] = x;
        n++;
      }
      if (x <= y) i++;
      if (y <= x) j++;
    }
    return n;
  }
  const [list, bits] = a.list ? [a.list, b.bits!] : [b.list!, a.bits];
  for (const x of list)
    if (hasBit(bits, x)) {
      if (out) out[n] = x;
      n++;
    }
  return n;
}

export class Bitmap {
  private constructor(
    /** By the high 16 bits of the number. */
    private readonly groups: (Group | undefined)[],
    readonly size: number,
  ) {}

  private static of(groups: (Group | undefined)[]) {
    let size = 0;
    for (const g of groups) size += g?.size ?? 0;
    return new Bitmap(groups, size);
  }

  /** In any order, also more than once. Sorts the list it is given. */
  static from(numbers: Uint32Array): Bitmap {
    numbers.sort();
    const groups: (Group | undefined)[] = [];
    const list = new Uint16Array(65_536);
    for (let i = 0; i < numbers.length; ) {
      const high = numbers[i] >>> 16;
      let size = 0;
      for (; i < numbers.length && numbers[i] >>> 16 === high; i++) {
        const low = numbers[i] & 0xffff;
        if (!size || list[size - 1] !== low) list[size++] = low;
      }
      while (groups.length < high) groups.push(undefined);
      groups.push(ofList(list.slice(0, size)));
    }
    return Bitmap.of(groups);
  }

  has(n: number): boolean {
    const g = this.groups[n >>> 16];
    if (!g) return false;
    const low = n & 0xffff;
    if (g.bits) return hasBit(g.bits, low);
    let [from, to] = [0, g.list.length - 1];
    while (from <= to) {
      const middle = (from + to) >> 1;
      if (g.list[middle] === low) return true;
      if (g.list[middle] < low) from = middle + 1;
      else to = middle - 1;
    }
    return false;
  }

  and(other: Bitmap): Bitmap {
    return Bitmap.of(
      this.groups.slice(0, other.groups.length).map((a, i) => {
        const b = other.groups[i];
        if (!a || !b) return undefined;
        if (a.bits && b.bits) {
          const bits = new Uint32Array(WORDS);
          for (let w = 0; w < WORDS; w++) bits[w] = a.bits[w] & b.bits[w];
          return ofBits(bits);
        }
        const out = new Uint16Array(Math.min(a.size, b.size));
        return ofList(out.slice(0, shared(a, b, out)));
      }),
    );
  }

  or(other: Bitmap): Bitmap {
    return Bitmap.of(
      Array.from({ length: Math.max(this.groups.length, other.groups.length) }, (_, i) => {
        const [a, b] = [this.groups[i], other.groups[i]];
        if (!a || !b) return a ?? b;
        const bits = new Uint32Array(WORDS);
        for (const g of [a, b]) {
          if (g.bits) for (let w = 0; w < WORDS; w++) bits[w] |= g.bits[w];
          else for (const n of g.list) bits[n >>> 5] |= 1 << (n & 31);
        }
        return ofBits(bits);
      }),
    );
  }

  /** How many are in both, without making the set. */
  shares(other: Bitmap): number {
    let n = 0;
    for (let i = Math.min(this.groups.length, other.groups.length) - 1; i >= 0; i--) {
      const [a, b] = [this.groups[i], other.groups[i]];
      if (!a || !b) continue;
      if (a.bits && b.bits) for (let w = 0; w < WORDS; w++) n += ones(a.bits[w] & b.bits[w]);
      else n += shared(a, b, null);
    }
    return n;
  }

  /** From the smallest. */
  forEach(fn: (n: number) => void) {
    this.groups.forEach((g, high) => {
      if (!g) return;
      const base = high * 65_536;
      if (g.bits) eachBit(g.bits, (n) => fn(base + n));
      else for (const n of g.list) fn(base + n);
    });
  }

  /** Memory it takes. */
  get bytes() {
    return this.groups.reduce((sum, g) => sum + (g ? 64 + (g.bits ? WORDS * 4 : g.list.length * 2) : 8), 64);
  }
}
