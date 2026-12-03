[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/HayaMax27/makefun-nonogram-solver/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/HayaMax27/makefun-nonogram-solver/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

# Nonogram solver — make.fun bounty

A nonogram solver for the [make.fun nonogram-solver-01-run-20261202 bounty](https://make.fun/bounty/nonogram-solver-01-run-20261202): one program answers all 10 instances of a set in a single run, writing `/output/<id>/solution.txt` for each.

## How it works

- **Exact DP line solver**: for one line (cells + block clues) it computes, via forward/backward feasibility tables, every cell forced by *all* consistent placements, and reports contradiction when no placement fits. The DP tables live in one reused workspace, so a line solve allocates nothing.
- **Propagation to a fixed point** over rows and columns with dirty-line queues.
- **Adaptive probing**: each unknown cell tried both ways; a contradicting value is ruled out and cells both trials agree on are set. Probing cracks the mid-size random puzzles almost on its own, so it runs in work-bounded chunks and stops as soon as a chunk settles almost nothing — on the big loose puzzles single-cell trials never contradict.
- **Line-placement branching**: at a stuck node it branches on the row/column with the fewest consistent placements (capped DP count) and tries each placement in turn, ordered by a column-density log-likelihood. A placement fixes a whole line at once, which is what makes the loose puzzles collapse where single-cell guessing wanders.
- **Deterministic by construction**: work is budgeted by counting line solves (600k for the whole set, per-puzzle caps by size), never by the wall clock, so two executions write the same bytes. A puzzle that exhausts its budget is answered with its best partial grid, always in the stated format.

## Practice-set result (kit `grade-local` scorer, run locally)

| Instance | Size | Result | Time | Work (line solves) |
|---|---|---|---|---|
| i001 | 22×17 | solved | 16 ms | 128 |
| i002 | 23×20 | solved | 11 ms | 669 |
| i003 | 30×24 | solved | 64 ms | 265 |
| i004 | 26×21 | solved | 4 ms | 252 |
| i005 | 44×43 | solved | 1,517 ms | 75,659 |
| i006 | 49×40 | solved | 177 ms | 8,599 |
| i007 | 61×66 | unsolved | 2,412 ms | 80,000 (cap) |
| i008 | 60×67 | unsolved | 2,424 ms | 80,000 (cap) |
| i009 | 65×69 | unsolved | 2,694 ms | 80,000 (cap) |
| i010 | 65×68 | unsolved | 2,479 ms | 80,000 (cap) |

**Score 600,000** (6/10, passed 10/10), house baseline line-guess 1.0.0 scores **200,000** (2/10) on the same practice set. Whole run ≈ 12 s of the 60 s wall; two runs write byte-identical outputs.

Honest limit, measured on a second set drawn fresh from the same kit generator: 4/10 there (the 40–50 tier is unreliable — it solved both practice mid puzzles but neither fresh one, even at a 2M work budget — and the 60–70 tier stays unsolved), against the baseline's 3/10 on that set. Expected final score is therefore 400,000–600,000 rather than the practice 600,000, still above the baseline on both sets tested.

## Run

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Plain JavaScript in `main.ts` (Node 22 runs it as-is); only `node:fs` and `node:path`, no dependencies, no network, no clock.
