// Nonogram solver for make.fun nonogram-solver-01-run-20261202 (v3).
//
// Written from scratch for this entry. Pipeline per puzzle:
//  1. Exact DP line solving (forward/backward feasibility) propagated to a
//     fixed point over rows/columns. The DP tables live in one reused
//     workspace, so a line solve allocates nothing.
//  2. Probing (each unknown cell tried both ways; a contradicting value is
//     ruled out; cells both trials agree on are set). Probing cracks the
//     mid-size random puzzles almost on its own. It is adaptive: one probe
//     pass that settles almost nothing disables probing for that puzzle,
//     because on the big loose puzzles single-cell trials never contradict.
//  3. Line-placement branching: at a stuck node, branch on the row/column
//     with the fewest consistent placements (capped DP count), trying each
//     placement of that line in turn. A placement fixes a whole line at once
//     (60-70 cells on the big puzzles), which is what makes the loose
//     puzzles collapse where single-cell guessing wanders. Placements are
//     ordered by a column-density log-likelihood (a placement whose filled
//     cells land in columns that still need many fills is tried first).
//  4. Single-cell branching as a fallback when every line still has many
//     placements.
// Deterministic: work is budgeted by counting line solves, never by the
// wall clock, so two executions write the same bytes. A puzzle that
// exhausts its budget is answered with its best partial grid (unknowns
// written empty), always in the stated format.
//
// Input:  /input/<id>/puzzle.txt ("W H", then H row-clue lines, then W
//         column-clue lines; "0" is an empty clue).
// Output: /output/<id>/solution.txt, one line a row, '#' filled, '.' empty.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Work budget, counted in line solves (deterministic). The whole set shares
// one pool; per-puzzle caps scale with size (see capFor). Locally a line
// solve costs ~15-20 us on the big puzzles, so the 600k pool is roughly
// 8-10 s here and stays far inside the 60 s wall even on a slower server:
// the big 60-70 puzzles are the ones that would otherwise eat the wall,
// and no budget yet found solves them, so their caps are fail-fast.
// The mid-size cap (400k) is headroom: the practice mid puzzles use ~76k.
let workLeft = 600000;
let puzzleCap = 0;

function capFor(cells) {
  if (cells <= 800) return 60000;
  if (cells <= 2500) return 400000;
  return 80000;
}

// Reused scratch: sized for the largest line the competition can draw
// (70 cells, at most 35 blocks) with headroom.
const MAXN = 80;
const MAXK = 40;
const S1 = MAXN + 1;
const S2 = MAXN + 2;
const WS = {
  emptyBefore: new Int32Array(MAXN + 1),
  filledBefore: new Int32Array(MAXN + 1),
  fwd: new Uint8Array((MAXK + 1) * S1),
  bwd: new Uint8Array((MAXK + 1) * S2),
  canEmpty: new Uint8Array(MAXN),
  fillMark: new Int32Array(MAXN + 1),
  cnt: new Float64Array((MAXK + 1) * S1),
  rowBuf: new Int8Array(MAXN),
  rowOut: new Int8Array(MAXN),
  colBuf: new Int8Array(MAXN),
  colOut: new Int8Array(MAXN),
  buf: new Int8Array(MAXN),
};

function parsePuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(' ').map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number));
  const rows = lines.slice(1, 1 + height).map(clue);
  const cols = lines.slice(1 + height, 1 + height + width).map(clue);
  return { width, height, rows, cols };
}

function prefixCounts(cells, n) {
  const eb = WS.emptyBefore;
  const fb = WS.filledBefore;
  eb[0] = 0;
  fb[0] = 0;
  for (let i = 0; i < n; i++) {
    eb[i + 1] = eb[i] + (cells[i] === EMPTY ? 1 : 0);
    fb[i + 1] = fb[i] + (cells[i] === FILLED ? 1 : 0);
  }
}

// Exact line solve. `cells` (length n) against `clue`; writes the value of
// every cell forced by all consistent placements into `out` (UNKNOWN where
// placements disagree). Returns false when no placement fits.
function solveLine(cells, clue, out) {
  const n = cells.length;
  const k = clue.length;
  prefixCounts(cells, n);
  const eb = WS.emptyBefore;
  const fb = WS.filledBefore;
  const fwd = WS.fwd;
  for (let i = 0; i <= n; i++) fwd[i] = fb[i] === 0 ? 1 : 0;
  for (let j = 1; j <= k; j++) fwd[j * S1] = 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * S1;
    const prev = (j - 1) * S1;
    for (let i = 1; i <= n; i++) {
      let ok = fwd[base + i - 1] === 1 && cells[i - 1] !== FILLED;
      if (!ok) {
        const s = i - len;
        if (s >= 0 && eb[i] - eb[s] === 0) {
          if (j === 1) ok = fwd[s] === 1;
          else ok = s >= 1 && cells[s - 1] !== FILLED && fwd[prev + s - 1] === 1;
        }
      }
      fwd[base + i] = ok ? 1 : 0;
    }
  }
  if (fwd[k * S1 + n] !== 1) return false;
  const bwd = WS.bwd;
  for (let i = 0; i <= n; i++) bwd[k * S2 + i] = fb[n] - fb[i] === 0 ? 1 : 0;
  for (let j = 0; j < k; j++) bwd[j * S2 + n] = 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    const base = j * S2;
    const next = (j + 1) * S2;
    for (let i = n - 1; i >= 0; i--) {
      let ok = cells[i] !== FILLED && bwd[base + i + 1] === 1;
      if (!ok) {
        const e = i + len;
        if (e <= n && eb[e] - eb[i] === 0) {
          if (j === k - 1) ok = bwd[k * S2 + e] === 1;
          else ok = e < n && cells[e] !== FILLED && bwd[next + e + 1] === 1;
        }
      }
      bwd[base + i] = ok ? 1 : 0;
    }
  }
  // canEmpty[c]: some split j has fwd[j][c] and bwd[j][c+1], i.e. the
  // blocks before j fit left of c and the blocks from j fit right of c.
  // (No interval shortcut: bwd is not monotone in its start index, since a
  // placement that fits from i+1 need not cover a FILLED cell at i.)
  const canEmpty = WS.canEmpty;
  for (let c = 0; c < n; c++) {
    canEmpty[c] = 0;
    if (cells[c] === FILLED) continue;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * S1 + c] === 1 && bwd[j * S2 + c + 1] === 1) {
        canEmpty[c] = 1;
        break;
      }
    }
  }
  const fillMark = WS.fillMark;
  for (let i = 0; i <= n; i++) fillMark[i] = 0;
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    for (let s = 0; s + len <= n; s++) {
      if (eb[s + len] - eb[s] !== 0) continue;
      const left = j === 0 ? fwd[s] === 1 : s >= 1 && cells[s - 1] !== FILLED && fwd[j * S1 + s - 1] === 1;
      if (!left) continue;
      const e = s + len;
      const right = j === k - 1 ? bwd[k * S2 + e] === 1 : e < n && cells[e] !== FILLED && bwd[(j + 1) * S2 + e + 1] === 1;
      if (!right) continue;
      fillMark[s]++;
      fillMark[e]--;
    }
  }
  let run = 0;
  for (let c = 0; c < n; c++) {
    run += fillMark[c];
    const f = run > 0;
    const e = canEmpty[c] === 1;
    if (!f && !e) return false;
    out[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
  }
  return true;
}

// Number of placements of `clue` consistent with `cells`, capped at `cap`.
function countPlacements(cells, clue, cap) {
  const n = cells.length;
  const k = clue.length;
  prefixCounts(cells, n);
  const eb = WS.emptyBefore;
  const fb = WS.filledBefore;
  const cnt = WS.cnt;
  for (let i = 0; i <= n; i++) cnt[i] = fb[i] === 0 ? 1 : 0;
  for (let j = 1; j <= k; j++) cnt[j * S1] = 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * S1;
    const prev = (j - 1) * S1;
    for (let i = 1; i <= n; i++) {
      let v = cnt[base + i - 1] > 0 && cells[i - 1] !== FILLED ? cnt[base + i - 1] : 0;
      const s = i - len;
      if (s >= 0 && eb[i] - eb[s] === 0) {
        let add = 0;
        if (j === 1) add = cnt[s];
        else if (s >= 1 && cells[s - 1] !== FILLED) add = cnt[prev + s - 1];
        v += add;
      }
      cnt[base + i] = v > cap ? cap + 1 : v;
    }
  }
  const total = cnt[k * S1 + n];
  return total > cap ? cap + 1 : total;
}

// All placements of `clue` consistent with `cells`, each an Int8Array of
// the line (FILLED/EMPTY). Only used when the count is small.
function enumPlacements(cells, clue, out) {
  const n = cells.length;
  const k = clue.length;
  const cur = new Int8Array(n).fill(EMPTY);
  const rec = (j, end) => {
    if (j === k) {
      for (let i = end; i < n; i++) if (cells[i] === FILLED) return;
      out.push(cur.slice());
      return;
    }
    const len = clue[j];
    let minRest = 0;
    for (let t = j + 1; t < k; t++) minRest += clue[t] + 1;
    const lo = j === 0 ? 0 : end + 1;
    for (let s = lo; s + len + minRest <= n; s++) {
      let gapBad = false;
      for (let i = end; i < s; i++) if (cells[i] === FILLED) { gapBad = true; break; }
      if (gapBad) break;
      let blockBad = false;
      for (let i = s; i < s + len; i++) if (cells[i] === EMPTY) { blockBad = true; break; }
      if (blockBad) continue;
      for (let i = s; i < s + len; i++) cur[i] = FILLED;
      rec(j + 1, s + len);
      for (let i = s; i < s + len; i++) cur[i] = EMPTY;
      if (cells[s] === FILLED) break;
    }
  };
  rec(0, 0);
  return out;
}

function countUnknown(grid) {
  let n = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) n++;
  return n;
}

// Propagate line solving to a fixed point. `grid` changed in place.
// Returns 'solved' | 'stuck' | 'contradiction' | 'budget'.
function propagate(p, grid, rowDirty, colDirty) {
  const { width: W, height: H, rows, cols } = p;
  const rowBuf = WS.rowBuf;
  const rowOut = WS.rowOut;
  const colBuf = WS.colBuf;
  const colOut = WS.colOut;
  for (let more = true; more; ) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unknown = 0;
      for (let x = 0; x < W; x++) {
        rowBuf[x] = grid[y * W + x];
        if (rowBuf[x] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (--workLeft < 0 || --puzzleCap < 0) return 'budget';
      if (!solveLine(rowBuf.subarray(0, W), rows[y], rowOut)) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (rowOut[x] !== rowBuf[x]) {
          grid[y * W + x] = rowOut[x];
          colDirty[x] = 1;
          more = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unknown = 0;
      for (let y = 0; y < H; y++) {
        colBuf[y] = grid[y * W + x];
        if (colBuf[y] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (--workLeft < 0 || --puzzleCap < 0) return 'budget';
      if (!solveLine(colBuf.subarray(0, H), cols[x], colOut)) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (colOut[y] !== colBuf[y]) {
          grid[y * W + x] = colOut[y];
          rowDirty[y] = 1;
          more = true;
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return verify(p, grid) ? 'solved' : 'contradiction';
}

function verify(p, grid) {
  const { width: W, height: H, rows, cols } = p;
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  const lineClue = (cells) => {
    const out = [];
    let run = 0;
    for (const c of cells) {
      if (c === FILLED) run++;
      else if (run > 0) { out.push(run); run = 0; }
    }
    if (run > 0) out.push(run);
    return out;
  };
  for (let y = 0; y < H; y++) if (!same(lineClue(grid.subarray(y * W, (y + 1) * W)), rows[y])) return false;
  for (let x = 0; x < W; x++) {
    const col = [];
    for (let y = 0; y < H; y++) col.push(grid[y * W + x]);
    if (!same(lineClue(col), cols[x])) return false;
  }
  return true;
}

// Probing on `grid` (changed in place): each unknown cell tried filled and
// empty. A value that contradicts is ruled out (the other is set); cells
// both trials agree on are set. Work comes in chunks of CHUNK line solves:
// after each chunk, probing stops unless it has settled a real share of the
// puzzle, because on the big loose puzzles single-cell trials almost never
// contradict and would otherwise eat the whole budget. Returns {status,
// settled, productive} with status 'solved' | 'stuck' | 'contradiction' |
// 'budget'. `maxWork` caps the total probe work for this call.
const PROBE_CHUNK = 20000;
function probe(p, grid, maxWork) {
  const { width: W, height: H } = p;
  const initialUnknown = countUnknown(grid);
  const startWork = workLeft;
  let spent = 0;
  let chunkEnd = PROBE_CHUNK;
  let settledTotal = 0;
  const productiveSoFar = () => settledTotal > Math.max(20, initialUnknown * 0.03);
  for (let pass = 0; pass < 4; pass++) {
    const beforePass = countUnknown(grid);
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      if (workLeft < 0 || puzzleCap < 0) return { status: 'budget', settled: settledTotal, productive: productiveSoFar() };
      spent = startWork - workLeft;
      if (spent > maxWork) return { status: 'stuck', settled: settledTotal, productive: productiveSoFar() };
      if (spent > chunkEnd) {
        if (!productiveSoFar()) return { status: 'stuck', settled: settledTotal, productive: false };
        chunkEnd += PROBE_CHUNK;
      }
      const y = (cell / W) | 0;
      const x = cell % W;
      let trialA = null;
      let trialB = null;
      let statusA = '';
      let statusB = '';
      for (const v of [FILLED, EMPTY]) {
        const g = grid.slice();
        g[cell] = v;
        const rd = new Uint8Array(H);
        const cd = new Uint8Array(W);
        rd[y] = 1;
        cd[x] = 1;
        const st = propagate(p, g, rd, cd);
        if (v === FILLED) { trialA = g; statusA = st; }
        else { trialB = g; statusB = st; }
        if (st === 'solved') {
          grid.set(g);
          return { status: 'solved', settled: settledTotal + (beforePass - countUnknown(grid)), productive: true };
        }
        if (st === 'budget') return { status: 'budget', settled: settledTotal, productive: productiveSoFar() };
      }
      if (statusA === 'contradiction' && statusB === 'contradiction') return { status: 'contradiction', settled: settledTotal, productive: productiveSoFar() };
      if (statusA === 'contradiction') grid.set(trialB);
      else if (statusB === 'contradiction') grid.set(trialA);
      else {
        let changed = false;
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && trialA[i] !== UNKNOWN && trialA[i] === trialB[i]) {
            grid[i] = trialA[i];
            changed = true;
          }
        }
        if (changed) {
          const rd = new Uint8Array(H).fill(1);
          const cd = new Uint8Array(W).fill(1);
          const st = propagate(p, grid, rd, cd);
          if (st === 'solved') return { status: 'solved', settled: settledTotal, productive: true };
          if (st === 'contradiction') return { status: 'contradiction', settled: settledTotal, productive: productiveSoFar() };
          if (st === 'budget') return { status: 'budget', settled: settledTotal, productive: productiveSoFar() };
        }
      }
    }
    const settledPass = beforePass - countUnknown(grid);
    settledTotal += settledPass;
    if (settledPass === 0) break;
  }
  return { status: 'stuck', settled: settledTotal, productive: productiveSoFar() };
}

const PLACE_CAP = 48; // branch on placements while a line has at most this many

// The stuck line with the fewest consistent placements: shortlist the lines
// with the fewest unknown cells, count placements only for those.
function pickBranchLine(p, grid) {
  const { width: W, height: H, rows, cols } = p;
  const cand = [];
  const consider = (isRow, index, unknown) => {
    if (unknown === 0) return;
    cand.push({ isRow, index, unknown });
    cand.sort((a, b) => a.unknown - b.unknown);
    if (cand.length > 6) cand.pop();
  };
  for (let y = 0; y < H; y++) {
    let unknown = 0;
    for (let x = 0; x < W; x++) if (grid[y * W + x] === UNKNOWN) unknown++;
    consider(true, y, unknown);
  }
  for (let x = 0; x < W; x++) {
    let unknown = 0;
    for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) unknown++;
    consider(false, x, unknown);
  }
  const buf = WS.buf;
  let best = null;
  for (const c of cand) {
    const n = c.isRow ? W : H;
    if (c.isRow) for (let x = 0; x < W; x++) buf[x] = grid[c.index * W + x];
    else for (let y = 0; y < H; y++) buf[y] = grid[y * W + c.index];
    const count = countPlacements(buf.subarray(0, n), c.isRow ? rows[c.index] : cols[c.index], PLACE_CAP);
    if (best === null || count < best.count || (count === best.count && c.unknown < best.unknown)) {
      best = { isRow: c.isRow, index: c.index, count, unknown: c.unknown };
      if (count <= 2) break;
    }
  }
  return best;
}

// Order a line's placements by column/row-density log-likelihood: a
// placement scores higher when its filled cells land in perpendicular lines
// that still need many fills, and its empty cells where they need few.
function orderPlacements(p, grid, line, placements) {
  const { width: W, height: H } = p;
  const scored = [];
  for (const pl of placements) {
    let score = 0;
    if (line.isRow) {
      const y = line.index;
      for (let x = 0; x < W; x++) {
        if (grid[y * W + x] !== UNKNOWN) continue;
        const need = colNeed(p, grid, x);
        const d = need.remain / Math.max(1, need.unknown);
        score += pl[x] === FILLED ? Math.log(Math.max(0.02, Math.min(0.98, d))) : Math.log(Math.max(0.02, Math.min(0.98, 1 - d)));
      }
    } else {
      const x = line.index;
      for (let y = 0; y < H; y++) {
        if (grid[y * W + x] !== UNKNOWN) continue;
        const need = rowNeed(p, grid, y);
        const d = need.remain / Math.max(1, need.unknown);
        score += pl[y] === FILLED ? Math.log(Math.max(0.02, Math.min(0.98, d))) : Math.log(Math.max(0.02, Math.min(0.98, 1 - d)));
      }
    }
    scored.push({ pl, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.pl);
}

function colNeed(p, grid, x) {
  const { width: W, height: H } = p;
  let total = 0;
  for (const b of p.cols[x]) total += b;
  let filled = 0;
  let unknown = 0;
  for (let y = 0; y < H; y++) {
    const v = grid[y * W + x];
    if (v === FILLED) filled++;
    else if (v === UNKNOWN) unknown++;
  }
  return { remain: total - filled, unknown };
}

function rowNeed(p, grid, y) {
  const { width: W, height: H } = p;
  let total = 0;
  for (const b of p.rows[y]) total += b;
  let filled = 0;
  let unknown = 0;
  for (let x = 0; x < W; x++) {
    const v = grid[y * W + x];
    if (v === FILLED) filled++;
    else if (v === UNKNOWN) unknown++;
  }
  return { remain: total - filled, unknown };
}

// Depth-first search. `grid` is owned by the caller. `probeOk` says probing
// proved productive for this puzzle (set at the root). Returns a solved
// grid (a copy) or null.
function search(p, grid, probeOk, depth) {
  const { width: W, height: H } = p;
  const rowDirty = new Uint8Array(H).fill(1);
  const colDirty = new Uint8Array(W).fill(1);
  const status = propagate(p, grid, rowDirty, colDirty);
  if (status === 'solved') return grid.slice();
  if (status !== 'stuck') return null;
  if (probeOk && depth === 0) {
    const pr = probe(p, grid, 60000);
    if (pr.status === 'solved') return grid.slice();
    if (pr.status === 'contradiction' || pr.status === 'budget') return null;
    // A probe that settled cells may have unblocked propagation.
    const st2 = propagate(p, grid, new Uint8Array(H).fill(1), new Uint8Array(W).fill(1));
    if (st2 === 'solved') return grid.slice();
    if (st2 !== 'stuck') return null;
  }
  const line = pickBranchLine(p, grid);
  if (line === null) return null;
  const n = line.isRow ? W : H;
  const cells = new Int8Array(n);
  if (line.isRow) {
    for (let x = 0; x < W; x++) cells[x] = grid[line.index * W + x];
  } else {
    for (let y = 0; y < H; y++) cells[y] = grid[y * W + line.index];
  }
  const clue = line.isRow ? p.rows[line.index] : p.cols[line.index];
  if (line.count <= PLACE_CAP) {
    const placements = orderPlacements(p, grid, line, enumPlacements(cells, clue, []));
    for (const pl of placements) {
      if (workLeft < 0 || puzzleCap < 0) return null;
      const g = grid.slice();
      if (line.isRow) {
        for (let x = 0; x < W; x++) g[line.index * W + x] = pl[x];
      } else {
        for (let y = 0; y < H; y++) g[y * W + line.index] = pl[y];
      }
      const r = search(p, g, probeOk, depth + 1);
      if (r !== null) return r;
    }
    return null;
  }
  // Many placements: single-cell branch on the most constrained line.
  let bestCell = -1;
  let bestValue = FILLED;
  let bestSettled = -1;
  for (let i = 0; i < n; i++) {
    if (cells[i] !== UNKNOWN) continue;
    const cell = line.isRow ? line.index * W + i : i * W + line.index;
    let settledF = -1;
    let settledE = -1;
    for (const v of [FILLED, EMPTY]) {
      const g = grid.slice();
      g[cell] = v;
      const rd = new Uint8Array(H);
      const cd = new Uint8Array(W);
      rd[(cell / W) | 0] = 1;
      cd[cell % W] = 1;
      const before = workLeft;
      const st = propagate(p, g, rd, cd);
      const settled = before - workLeft;
      if (st === 'contradiction') {
        const g2 = grid.slice();
        g2[cell] = v === FILLED ? EMPTY : FILLED;
        return search(p, g2, probeOk, depth + 1);
      }
      if (v === FILLED) settledF = settled;
      else settledE = settled;
      if (st === 'solved') return g.slice();
    }
    const tot = settledF + settledE;
    if (tot > bestSettled) {
      bestSettled = tot;
      bestCell = cell;
      bestValue = settledF >= settledE ? FILLED : EMPTY;
    }
  }
  if (bestCell < 0) return null;
  for (const v of [bestValue, bestValue === FILLED ? EMPTY : FILLED]) {
    if (workLeft < 0 || puzzleCap < 0) return null;
    const g = grid.slice();
    g[bestCell] = v;
    const r = search(p, g, probeOk, depth + 1);
    if (r !== null) return r;
  }
  return null;
}

function solvePuzzle(p) {
  puzzleCap = capFor(p.width * p.height);
  const grid = new Int8Array(p.width * p.height);
  const rd = new Uint8Array(p.height).fill(1);
  const cd = new Uint8Array(p.width).fill(1);
  const st = propagate(p, grid, rd, cd);
  if (st === 'solved') return grid.slice();
  if (st !== 'stuck') return grid;
  // Root probe: bounded, adaptive. On mid-size puzzles it settles almost
  // everything; on big loose ones it stops after one unproductive chunk.
  const pr = probe(p, grid, 400000);
  if (pr.status === 'solved') return grid.slice();
  if (pr.status === 'contradiction' || pr.status === 'budget') return grid;
  const probeOk = pr.productive;
  const st2 = propagate(p, grid, new Uint8Array(p.height).fill(1), new Uint8Array(p.width).fill(1));
  if (st2 === 'solved') return grid.slice();
  if (st2 !== 'stuck') return grid;
  const solved = search(p, grid, probeOk, 0);
  return solved ?? grid;
}

function gridText(p, grid) {
  const out = [];
  for (let y = 0; y < p.height; y++) {
    let row = '';
    for (let x = 0; x < p.width; x++) row += grid[y * p.width + x] === FILLED ? '#' : '.';
    out.push(row);
  }
  return out.join('\n') + '\n';
}

for (const id of readdirSync(INPUT).sort()) {
  const p = parsePuzzle(readFileSync(join(INPUT, id, 'puzzle.txt'), 'utf8'));
  const grid = solvePuzzle(p);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'solution.txt'), gridText(p, grid));
}
