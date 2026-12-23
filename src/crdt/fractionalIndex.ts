/**
 * Fractional index for ordering siblings (§3.7, p.7-8).
 *
 * Alphabet: base-62, "0-9A-Za-z" (0..61).
 *
 * Key invariant (no trailing '0'):
 *   Every freshly generated key ends with a non-'0' character (>= '1').
 *   Why: in lexicographic order over base-62 where '0' is the smallest digit,
 *   no non-empty string exists strictly between `a` and `a + "0"`. Ensuring
 *   generated keys never end in '0' guarantees that for any `a < b`:
 *     1. `before(b)` is ALWAYS strictly `< b` (unlimited front insertions,
 *        never exhausting to "" or producing `"00"` > `"0"` inversions);
 *     2. when `a` is a proper prefix of `b` (`b = a + suffix`), `suffix`
 *        contains a non-'0' digit so `a + before(suffix)` ALWAYS satisfies
 *        `a < s < b` (fixes the `positionBetween("V", "V01") -> "V0V" > "V01"`
 *        order-inversion bug).
 *
 *   Legacy keys that already contain trailing '0's are also handled safely
 *   without throwing.
 */

const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BASE = CHARS.length; // 62
/** A middle-of-alphabet character, used as a neutral filler ('V' = 31). */
const HALF = Math.floor(BASE / 2); // 31 -> 'V'

function val(c: string): number {
  const idx = CHARS.indexOf(c);
  if (idx < 0) throw new Error(`fractionalIndex: invalid character "${c}"`);
  return idx;
}

function chr(v: number): string {
  return CHARS[v];
}

/**
 * Produce a non-empty string `s` strictly `< b` that does not end in `'0'`
 * whenever `b` contains at least one non-`'0'` character.
 */
function before(b: string): string {
  if (b.length === 0) {
    return chr(HALF);
  }
  // Find first non-'0' digit in b.
  let j = 0;
  while (j < b.length && val(b[j]) === 0) j++;

  if (j === b.length) {
    // Legacy degenerate all-'0' key ("0", "00", ...):
    // If length > 1, one fewer '0' is strictly smaller ("0" < "00").
    if (b.length > 1) return chr(0).repeat(b.length - 1);
    return chr(0);
  }

  const bj = val(b[j]);
  if (bj > 1) {
    // Midpoint in [1 .. bj-1]: >= 1, so never '0', and strictly < b at index j.
    return chr(0).repeat(j) + chr(Math.floor(bj / 2));
  }
  // bj === 1: put '0' at index j (< '1') followed by middle char 'V' (!== '0').
  return chr(0).repeat(j + 1) + chr(HALF);
}

/**
 * Produce a string `s` strictly `> a` without trailing `'0'`, using a short
 * midpoint above `a` when possible so repeated insertions before an upper
 * bound grow O(log K) instead of O(K).
 */
function afterPrefix(prefix: string, aSuffix: string): string {
  for (let k = 0; k < aSuffix.length; k++) {
    const ak = val(aSuffix[k]);
    if (ak < BASE - 1) {
      // Integer midpoint in [ak + 1 .. BASE - 1] (>= 1, never '0').
      const mid = Math.floor((ak + 1 + BASE) / 2);
      return prefix + aSuffix.slice(0, k) + chr(mid);
    }
  }
  return prefix + aSuffix + chr(HALF);
}

/**
 * Return a position string s with a < s < b (lexicographic).
 */
export function positionBetween(a: string | null, b: string | null): string {
  if (a !== null && b !== null && a >= b) {
    throw new Error(`positionBetween: requires a < b, got a="${a}", b="${b}"`);
  }

  if (a === null && b === null) {
    return chr(HALF);
  }
  if (a === null) {
    return before(b!);
  }
  if (b === null) {
    return a + chr(HALF);
  }

  // Both non-null, a < b.
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;

  if (i === a.length) {
    // a is a proper prefix of b: b = a + suffix (suffix non-empty).
    const suffix = b.slice(i);
    // Legacy degenerate case: b === a + "0" has no base-62 string strictly between.
    if (suffix === chr(0)) return a;
    return a + before(suffix);
  }

  const ai = val(a[i]);
  const bi = val(b[i]);
  if (bi - ai > 1) {
    // Integer strictly between ai and bi (>= 1 since bi >= ai + 2 >= 2).
    return a.slice(0, i) + chr(Math.floor((ai + bi) / 2));
  }
  // Adjacent characters at index i (bi === ai + 1): any string starting with
  // a.slice(0, i + 1) that is > a is strictly < b.
  return afterPrefix(a.slice(0, i + 1), a.slice(i + 1));
}

// ── Compaction (Phase 4) ──────────────────────────────────────────────────

/**
 * Produce `n` evenly-spaced, equal-length, strictly increasing position strings
 * that NEVER end in `'0'`. Scales digit width automatically when `n > 1922` so
 * large folders (e.g. 5,000+ bookmarks) never collide.
 */
export function evenPositions(n: number): string[] {
  if (n <= 0) return [];
  if (n === 1) return [chr(HALF)];
  let digits = 2;
  let total = BASE * BASE; // 3844
  while (total < n * 2) {
    digits += 1;
    total *= BASE;
  }
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    let v = Math.floor(((i + 0.5) / n) * total);
    // Since total >= 2 * n, consecutive bucket centers satisfy v_{i+1} - v_i >= 2.
    // Bumping v by 1 when v % BASE === 0 eliminates trailing '0' while strictly
    // preserving v'_i < v_{i+1} <= v'_{i+1}.
    if (v % BASE === 0) v += 1;
    let s = '';
    let rem = v;
    for (let d = 0; d < digits; d++) {
      s = chr(rem % BASE) + s;
      rem = Math.floor(rem / BASE);
    }
    out.push(s);
  }
  return out;
}

/**
 * Re-assign evenly-distributed positions to the direct children of
 * `parentId`, preserving their CURRENT order (sorted by position, ties by
 * node id). Each child is moved with a fresh meta that only changes
 * `position`, so this propagates as ordinary MoveOps through sync.
 */
import type { Replica } from './replica.js';
export function compactPositions(replica: Replica, parentId: string): string[] {
  const kids = replica
    .getChildren(parentId)
    .slice()
    .sort((a, b) => {
      const pa = String(a.meta.position ?? '');
      const pb = String(b.meta.position ?? '');
      if (pa !== pb) return pa < pb ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  const positions = evenPositions(kids.length);
  for (let i = 0; i < kids.length; i++) {
    const meta = { ...kids[i].meta, position: positions[i] };
    replica.moveNode(kids[i].id, parentId, meta);
  }
  return positions;
}
