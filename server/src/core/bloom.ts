/**
 * Whether something was seen before, in a few bits for each thing: "no" is always right, "yes" is wrong one time
 * in two hundred at worst. It is for choices where a mistake costs a little work, never for what an answer says.
 *
 * Nothing can be taken out, so there are two: when one is full it becomes the old one, and the one before is forgotten.
 */
const BITS = 2 ** 20;
/** More than this many and "yes" is wrong too often. */
const FULL = 65_536;

export class Seen {
  private recent = new Uint32Array(BITS / 32);
  private old = new Uint32Array(BITS / 32);
  private size = 0;

  /** Whether it was there already; from now on it is. `hash`: at least 32 hexadecimal digits, evenly spread. */
  add(hash: string): boolean {
    let inRecent = true;
    let inOld = true;
    for (let i = 0; i < 4; i++) {
      const bit = parseInt(hash.slice(i * 8, i * 8 + 8), 16) % BITS;
      const [word, mask] = [bit >>> 5, 1 << (bit & 31)];
      if (!(this.recent[word] & mask)) inRecent = false;
      if (!(this.old[word] & mask)) inOld = false;
      this.recent[word] |= mask;
    }
    if (!inRecent && ++this.size >= FULL) {
      [this.old, this.recent] = [this.recent, this.old];
      this.recent.fill(0);
      this.size = 0;
    }
    return inRecent || inOld;
  }
}
