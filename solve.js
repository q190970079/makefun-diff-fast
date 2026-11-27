// Fast drop-in for makefun-diff 1.0.0 (make.fun's own line diff).
//
// Same answer for every input, computed the same way the reference does,
// only without its per-step object allocations:
//   - lines are interned to small integers (one shared Map per case), so a
//     line comparison is one integer comparison and no line string is ever
//     rebuilt (the patch is written straight from the split parts);
//   - Myers's greedy search runs on flat Int32Array V-vectors, one row per
//     depth in a single array, with the reference's exact recurrence:
//     deletion wins a tie, no edge-diagonal pruning, snakes follow every
//     run of equal lines;
//   - the patch is assembled with array pushes of already-existing pieces
//     (operator, line part, newline) instead of per-line string building.
//
// The edit script this returns is the reference's script, not merely a
// shortest one: the forward recurrence, the tie-break and the backtrack
// all mirror vendor/makefun-diff/index.js step for step.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

// The V-history, reused across cases: the layout guarantees a read only
// ever touches a slot this call wrote (an in-band diagonal of the previous
// depth, or one this call explicitly zeroed when unreachable) or a pad slot
// no call ever writes, so stale values from an earlier case can never leak
// into a later one. Grown by quadrupling when a deeper search needs it.
let histCache = null;

/**
 * The edit distance of a into b, no script kept: Myers's greedy search
 * with two V-vectors only. Same recurrence and tie-break as myersRuns.
 * scratch holds the two reusable vectors, grown as needed.
 */
function myersDistance(a, n, b, m, scratch) {
  if (n === 0) return m;
  if (m === 0) return n;
  const max = n + m;
  const width = 2 * max + 3;
  if (scratch.prev === null || scratch.prev.length < width) {
    scratch.prev = new Int32Array(width).fill(-1);
    scratch.cur = new Int32Array(width).fill(-1);
  }
  const off = max + 1;
  let prev = scratch.prev;
  let cur = scratch.cur;
  let x = 0;
  while (x < n && x < m && a[x] === b[x]) x++;
  prev.fill(-1);
  prev[off] = x;
  if (x === n && x === m) return 0;
  for (let d = 1; d <= max; d++) {
    cur.fill(-1);
    for (let k = -d; k <= d; k += 2) {
      const delPrev = prev[off + k - 1];
      const insPrev = prev[off + k + 1];
      const canDel = delPrev >= 0 && delPrev < n;
      const canIns = insPrev >= 0 && insPrev - k <= m;
      if (!canDel && !canIns) continue;
      let xMid;
      if (canDel && (!canIns || delPrev + 1 >= insPrev)) xMid = delPrev + 1;
      else xMid = insPrev;
      const limit = m + k < n ? m + k : n;
      x = xMid;
      while (x < limit && a[x] === b[x - k]) x++;
      cur[off + k] = x;
      if (x === n && x - k === m) {
        scratch.prev = prev;
        scratch.cur = cur;
        return d;
      }
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  scratch.prev = prev;
  scratch.cur = cur;
  return max;
}

/**
 * An upper bound on the edit distance of a into b, from lines that occur
 * exactly once in each text: their longest increasing chain is kept, and
 * every gap between two kept lines is diffed exactly. The chain plus the
 * gap scripts is a real edit script, so the summed cost is a true upper
 * bound; a chain that is too sparse, or a gap that is too big, bails out
 * with Infinity (no banding) instead of paying for the bound.
 */
function anchorBound(a, n, b, m, idLimit) {
  if (n + m < 4000) return Infinity;
  const ca = new Int32Array(idLimit);
  const cb = new Int32Array(idLimit);
  for (let i = 0; i < n; i++) ca[a[i]]++;
  for (let j = 0; j < m; j++) cb[b[j]]++;
  const posB = new Int32Array(idLimit).fill(-1);
  for (let j = 0; j < m; j++) if (cb[b[j]] === 1) posB[b[j]] = j;
  const is = [];
  const js = [];
  for (let i = 0; i < n; i++) {
    const id = a[i];
    if (ca[id] === 1 && cb[id] === 1) {
      is.push(i);
      js.push(posB[id]);
    }
  }
  const U = js.length;
  if (U < n / 4) return Infinity;
  // Longest strictly increasing chain of js, with reconstruction.
  const tails = [];
  const tailsIdx = [];
  const parent = new Int32Array(U).fill(-1);
  for (let t = 0; t < U; t++) {
    const v = js[t];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < v) lo = mid + 1;
      else hi = mid;
    }
    if (lo === tails.length) {
      tails.push(v);
      tailsIdx.push(t);
    } else {
      tails[lo] = v;
      tailsIdx[lo] = t;
    }
    if (lo > 0) parent[t] = tailsIdx[lo - 1];
  }
  const chain = [];
  if (tailsIdx.length > 0) {
    let t = tailsIdx[tailsIdx.length - 1];
    while (t !== -1) {
      chain.push([is[t], js[t]]);
      t = parent[t];
    }
    chain.reverse();
  }
  // The gaps, in order, between consecutive kept lines (and the edges).
  const gaps = [];
  let pi = -1;
  let pj = -1;
  let work = 0;
  for (const [i, j] of [...chain, [n, m]]) {
    const ga = i - pi - 1;
    const gb = j - pj - 1;
    if (ga > 0 || gb > 0) {
      if (ga + gb > 1000) return Infinity;
      work += (ga + gb) * (ga + gb);
      if (work > 2000000) return Infinity;
      gaps.push([pi + 1, ga, pj + 1, gb]);
    }
    pi = i;
    pj = j;
  }
  const scratch = { prev: null, cur: null };
  let dUb = 0;
  for (const [oi, ga, oj, gb] of gaps) {
    dUb += myersDistance(a.subarray(oi, oi + ga), ga, b.subarray(oj, oj + gb), gb, scratch);
  }
  return dUb;
}

/**
 * The runs [{ kind, count }] of the reference's edit script of a into b.
 * a, b are Int32Array views of interned line ids, n = a.length, m = b.length.
 * Returns [] when both are empty.
 *
 * Depth d's V-vector lives in one Int32Array at rowBase(d) = d * d + 4 * d,
 * slot (k + d) + 2: two pad slots on each side stay 0, so every predecessor
 * read is in bounds with no check (a diagonal just outside the previous
 * depth reads a pad 0). Values are x + 1 (old lines consumed), so 0 means
 * "not reached".
 *
 * dCap bounds the search to the band of diagonals that can still belong to
 * a script of at most dCap edits: at depth d, k stays within
 * [kFinal - (dCap - d), kFinal + (dCap - d)]. A script of dCap edits exists
 * (the caller passes an upper bound), so the reference path is never
 * pruned; if the search still ends past dCap, the bound was wrong and the
 * search runs again unbanded. dCap Infinity is the plain search.
 */
function myersRuns(a, n, b, m, dCap = Infinity) {
  if (n === 0) return m === 0 ? [] : [{ kind: INSERT, count: m }];
  if (m === 0) return [{ kind: DELETE, count: n }];

  const maxEdit = n + m;
  const kFinal = n - m;
  // History capacity for depth D is rowBase(D) + 2 * D + 5 slots. With a
  // finite band the whole search fits rowBase(dCap) + 2 * dCap + 5 slots,
  // so size it once instead of growing into it.
  let hist = histCache;
  if (dCap !== Infinity) {
    const need = (dCap * dCap + 4 * dCap) + 2 * dCap + 5;
    if (hist === null || hist.length < need) {
      hist = new Int32Array(need);
      histCache = hist;
    }
  } else if (hist === null) {
    hist = new Int32Array(1024 * 1024);
    histCache = hist;
  }
  const rowBase = (d) => d * d + 4 * d;

  // d = 0: the snake from (0, 0) on diagonal 0 (slot(0, 0) is index 2).
  let x = 0;
  while (x < n && x < m && a[x] === b[x]) x++;
  hist[2] = x + 1;
  if (x === n && x === m) return [];

  let finalD = -1;
  outer: for (let d = 1; d <= maxEdit; d++) {
    if (rowBase(d) + 2 * d + 4 >= hist.length) {
      const grown = new Int32Array(hist.length * 4);
      grown.set(hist);
      hist = grown;
      histCache = hist;
    }
    // The band at this depth; once empty it stays empty, so stop.
    let kLo = -d;
    let kHi = d;
    if (dCap !== Infinity) {
      const slack = dCap - d;
      kLo = kFinal - slack > -d ? kFinal - slack : -d;
      kHi = kFinal + slack < d ? kFinal + slack : d;
      if ((((kLo - d) % 2) + 2) % 2 !== 0) kLo++;
      if (kLo > kHi) break;
    }
    const prevBase = rowBase(d - 1);
    const curBase = rowBase(d);
    // Running slot indices: del/ins read the previous depth's vector,
    // cur writes this depth's. Each steps by 2 as k steps by 2.
    let delIdx = prevBase + 2 + (kLo - 1) + (d - 1); // slot(d - 1, kLo - 1)
    let insIdx = prevBase + 2 + (kLo + 1) + (d - 1); // slot(d - 1, kLo + 1)
    let curIdx = curBase + 2 + kLo + d; // slot(d, kLo)
    for (let k = kLo; k <= kHi; k += 2) {
      const delPrev = hist[delIdx] - 1; // x on diagonal k - 1, or -1
      const insPrev = hist[insIdx] - 1; // x on diagonal k + 1, or -1
      // The two candidates, each -1 when it may not be taken: a deletion
      // while it stays inside the old text, an insertion while it stays
      // inside the new text (the reference's bounds). The furthest into
      // the old text wins; on a tie both reach the same x, so the kind the
      // tie-break names only matters to the backtrack, which re-derives it.
      const delX = delPrev >= 0 && delPrev < n ? delPrev + 1 : -1;
      const insX = insPrev >= 0 && insPrev - k <= m ? insPrev : -1;
      const xMid = delX > insX ? delX : insX;
      if (xMid >= 0) {
        // The snake: every run of lines equal in both, as far as it goes.
        // y = x - k, so y < m is x < m + k.
        const limit = m + k < n ? m + k : n;
        x = xMid;
        while (x < limit && a[x] === b[x - k]) x++;
        hist[curIdx] = x + 1;
        // Only diagonal kFinal can reach both ends (x = n, x - k = m).
        if (k === kFinal && x === n) {
          finalD = d;
          break outer;
        }
      } else {
        // Unreached: clear the slot, so a reused history never shows a
        // stale value from an earlier case here.
        hist[curIdx] = 0;
      }
      delIdx += 2;
      insIdx += 2;
      curIdx += 2;
    }
  }
  if (finalD < 0 || finalD > dCap) {
    if (dCap !== Infinity) return myersRuns(a, n, b, m, Infinity);
    throw new Error('makefun-diff: the search ended without reaching both ends');
  }

  // Backtrack from (finalD, kFinal), re-applying the forward choice at
  // each depth. rev[d] holds the snake after edit d and the edit itself.
  const rev = new Array(finalD + 1);
  let k = kFinal;
  x = n;
  for (let d = finalD; d >= 1; d--) {
    const prevBase = rowBase(d - 1);
    const curBase = rowBase(d);
    const delPrev = hist[prevBase + 2 + (k - 1) + (d - 1)] - 1;
    const insPrev = hist[prevBase + 2 + (k + 1) + (d - 1)] - 1;
    const canDel = delPrev >= 0 && delPrev < n;
    const canIns = insPrev >= 0 && insPrev - k <= m;
    if (!canDel && !canIns) throw new Error('makefun-diff: backtrack lost the path');
    let xMid;
    let kind;
    let prevK;
    if (canDel && (!canIns || delPrev + 1 >= insPrev)) {
      xMid = delPrev + 1;
      kind = DELETE;
      prevK = k - 1;
      x = delPrev;
    } else {
      xMid = insPrev;
      kind = INSERT;
      prevK = k + 1;
      x = insPrev;
    }
    rev[d] = { snake: hist[curBase + 2 + k + d] - 1 - xMid, edit: kind };
    k = prevK;
  }
  // The d = 0 snake: V_0[0] - 1 lines kept at the start.
  const firstSnake = hist[2] - 1;

  // Forward runs: the d = 0 snake, then per depth the edit and its snake.
  const runs = [];
  const push = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  };
  push(KEEP, firstSnake);
  for (let d = 1; d <= finalD; d++) {
    push(rev[d].edit, 1);
    push(KEEP, rev[d].snake);
  }
  return runs;
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;

  // Lines: a text is cut after every '\n'; a last line with no '\n' is a
  // line too. Line j is parts[j]; it carries its '\n' exactly when
  // j < parts.length - 1. A line's id is (content id * 2 + has-newline),
  // so two lines are equal exactly when their ids are equal.
  const aParts = oldText.split('\n');
  const bParts = newText.split('\n');
  const aLast = aParts.length - 1;
  const bLast = bParts.length - 1;
  const n = aLast + (aParts[aLast] !== '' ? 1 : 0);
  const m = bLast + (bParts[bLast] !== '' ? 1 : 0);

  const contentIds = new Map();
  let nextId = 0;
  const intern = (s) => {
    let id = contentIds.get(s);
    if (id === undefined) {
      id = nextId++;
      contentIds.set(s, id);
    }
    return id;
  };
  const aIds = new Int32Array(n);
  for (let i = 0; i < n; i++) aIds[i] = intern(aParts[i]) * 2 + (i < aLast ? 1 : 0);
  const bIds = new Int32Array(m);
  for (let i = 0; i < m; i++) bIds[i] = intern(bParts[i]) * 2 + (i < bLast ? 1 : 0);

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  const midA = aIds.subarray(prefix, n - suffix);
  const midB = bIds.subarray(prefix, m - suffix);
  // A tight upper bound on the middle's edit distance, from the unique-line
  // anchors, lets the search run inside its band; a loose or missing bound
  // just runs the plain search.
  const dUb = anchorBound(midA, midA.length, midB, midB.length, nextId * 2);
  const midRuns = myersRuns(midA, midA.length, midB, midB.length, dUb);
  for (const r of midRuns) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  if (suffix > 0) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === KEEP) last.count += suffix;
    else runs.push({ kind: KEEP, count: suffix });
  }

  // The change runs: each a stretch of deletions and insertions between
  // two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * 3 kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = first.o - 3 > 0 ? first.o - 3 : 0;
    const newStart = first.p - (first.o - oldStart);
    const after = n - (last.o + last.dels) < 3 ? n - (last.o + last.dels) : 3;
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) {
        out.push('=', aParts[at], at < aLast ? '\n' : '\n%\n');
      }
      for (let i = 0; i < c.dels; i++) {
        const j = c.o + i;
        out.push('-', aParts[j], j < aLast ? '\n' : '\n%\n');
      }
      for (let i = 0; i < c.ins; i++) {
        const j = c.p + i;
        out.push('+', bParts[j], j < bLast ? '\n' : '\n%\n');
      }
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) {
      out.push('=', aParts[at], at < aLast ? '\n' : '\n%\n');
    }
  }
  return out.join('');
}
