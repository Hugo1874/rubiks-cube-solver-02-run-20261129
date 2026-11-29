// Rubik's Cube solver for make.fun's rubiks-cube-solver-01 (program/v1, Node 22).
//
// Reads /input/<id>/cube.txt (54 facelets, Kociemba's order U,R,F,D,L,B) and writes
// /output/<id>/solution.txt with a solving move string in the half-turn metric.
// MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override the mounts, as in the kit's starter.
//
// Method: a Kociemba-style two-phase solver. Phase 1 (orientation + slice
// coordinates, BFS pruning tables) reaches the G1 subgroup; phase 2 finishes
// inside G1 with an IDA* guided by combined (permutation x slice-permutation)
// pruning tables, which is optimal for each phase-1 exit. The search runs on
// the cube, on its inverse, and on six whole-cube rotations (the phase-1
// subgroup depends on which axis is vertical), keeping the shortest verified
// solution; improvement rounds re-run with a strictly tighter length cap.
// A full-cube IDA* with pattern-database heuristics (corner permutation,
// orientation x slice, four 5-edge permutation tables) remains as a fallback.
// All pruning/move tables are generated at start-up by BFS from the move
// tables. Everything is budgeted by node counts, never by the clock, so two
// executions on the same input write identical bytes.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Cubie model. Corners: URF UFL ULB UBR DFR DLF DBL DRB. Edges:
// UR UF UL UB DR DF DL DB FR FL BL BR. Faces: U R F D L B (0..5).
// A move is face*3 + power (0 quarter, 1 half, 2 counter-quarter).
// ---------------------------------------------------------------------------

const BASIC = [
  // U
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // R
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // F
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  // D
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // L
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // B
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

function multiply(a, b) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { const f = b.cp[i]; cp[i] = a.cp[f]; co[i] = (a.co[f] + b.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { const f = b.ep[i]; ep[i] = a.ep[f]; eo[i] = (a.eo[f] + b.eo[i]) & 1; }
  return { cp, co, ep, eo };
}

const IDENTITY = { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };

/** MOVES[m] for m in 0..17: cubie tables of each of the 18 moves. */
const MOVES = [];
for (let face = 0; face < 6; face++) {
  let cur = IDENTITY;
  for (let power = 0; power < 3; power++) {
    cur = multiply(cur, BASIC[face]);
    MOVES.push({
      cp: Uint8Array.from(cur.cp), co: Uint8Array.from(cur.co),
      ep: Uint8Array.from(cur.ep), eo: Uint8Array.from(cur.eo),
    });
  }
}
/** Inverse edge permutation of each move: MINV_EP[m][p] = position whose occupant move m brings to p's cubie. */
const MEP = MOVES.map((m) => m.ep);

// ---------------------------------------------------------------------------
// Facelet string -> cubie cube (Kociemba's facelet order).
// ---------------------------------------------------------------------------

const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

function fromFacelets(s) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    for (let n = 0; n < 3; n++) {
      const c = s[CORNER_FACELET[i][n]];
      if (c === 'U' || c === 'D') { ori = n; break; }
    }
    const a = s[CORNER_FACELET[i][ori]];
    const b = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const c = s[CORNER_FACELET[i][(ori + 2) % 3]];
    cp[i] = CORNER_COLOR.indexOf(a + b + c);
    co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.indexOf(a + b);
    if (j >= 0) { ep[i] = j; eo[i] = 0; }
    else { ep[i] = EDGE_COLOR.indexOf(b + a); eo[i] = 1; }
  }
  return { cp, co, ep, eo };
}

// ---------------------------------------------------------------------------
// Coordinates and their move tables.
// ---------------------------------------------------------------------------

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const BINOM = [];
for (let n = 0; n <= 12; n++) {
  BINOM.push([]);
  for (let k = 0; k <= 12; k++) {
    BINOM[n].push(k === 0 ? 1 : k > n ? 0 : BINOM[n - 1][k - 1] + BINOM[n - 1][k]);
  }
}

function twistCoord(co) {
  let t = 0;
  for (let i = 0; i < 7; i++) t = 3 * t + co[i];
  return t;
}
function flipCoord(eo) {
  let f = 0;
  for (let i = 0; i < 11; i++) f = 2 * f + eo[i];
  return f;
}
/** Colex index of the set of positions holding the four slice cubies (edges 8..11). */
function sliceCoord(ep) {
  let idx = 0, k = 0;
  for (let s = 0; s < 12; s++) if (ep[s] >= 8) { idx += BINOM[s][k + 1]; k++; }
  return idx;
}
const SLICE_SOLVED = 494; // positions {8,9,10,11}
function cornerPermCoord(cp) {
  let rank = 0;
  for (let i = 0; i < 8; i++) {
    let cnt = 0;
    for (let j = i + 1; j < 8; j++) if (cp[j] < cp[i]) cnt++;
    rank += cnt * FACT[7 - i];
  }
  return rank;
}
/** Partial-permutation coordinate of the positions of the edge cubies in `set`. */
function edgeSetCoord(ep, set) {
  const pos = new Array(12);
  for (let i = 0; i < 12; i++) pos[ep[i]] = i;
  const used = new Array(12).fill(false);
  let coord = 0;
  for (let k = 0; k < set.length; k++) {
    const p = pos[set[k]];
    let rank = 0;
    for (let q = 0; q < p; q++) if (!used[q]) rank++;
    coord = coord * (12 - k) + rank;
    used[p] = true;
  }
  return coord;
}

function decodeTwist(t, co) {
  let sum = 0;
  for (let i = 6; i >= 0; i--) { co[i] = t % 3; sum += co[i]; t = (t / 3) | 0; }
  co[7] = (3 - (sum % 3)) % 3;
}
function decodeFlip(f, eo) {
  let sum = 0;
  for (let i = 10; i >= 0; i--) { eo[i] = f & 1; sum += eo[i]; f >>= 1; }
  eo[11] = sum & 1;
}
function decodeSlice(idx, isSlice) {
  isSlice.fill(false);
  let k = 4;
  for (let s = 11; s >= 0 && k > 0; s--) {
    if (BINOM[s][k] <= idx) { isSlice[s] = true; idx -= BINOM[s][k]; k--; }
  }
}
function decodePerm(coord, n, out) {
  // factorial-rank decode into a permutation of 0..n-1
  const avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const k = (coord / f) | 0;
    coord -= k * f;
    out[i] = avail.splice(k, 1)[0];
  }
}
function encodePerm(p, n) {
  let rank = 0;
  for (let i = 0; i < n; i++) {
    let cnt = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) cnt++;
    rank += cnt * FACT[n - 1 - i];
  }
  return rank;
}

// Coordinate move tables, indexed [coord * 18 + move].
function buildTwistMove() {
  const tab = new Int32Array(2187 * 18);
  const co = new Array(8), nco = new Array(8);
  for (let t = 0; t < 2187; t++) {
    decodeTwist(t, co);
    for (let m = 0; m < 18; m++) {
      const M = MOVES[m];
      for (let i = 0; i < 8; i++) nco[i] = (co[M.cp[i]] + M.co[i]) % 3;
      tab[t * 18 + m] = twistCoord(nco);
    }
  }
  return tab;
}
function buildFlipMove() {
  const tab = new Int32Array(2048 * 18);
  const eo = new Array(12), neo = new Array(12);
  for (let t = 0; t < 2048; t++) {
    decodeFlip(t, eo);
    for (let m = 0; m < 18; m++) {
      const M = MOVES[m];
      for (let i = 0; i < 12; i++) neo[i] = (eo[M.ep[i]] + M.eo[i]) & 1;
      tab[t * 18 + m] = flipCoord(neo);
    }
  }
  return tab;
}
function buildSliceMove() {
  const tab = new Int32Array(495 * 18);
  const isS = new Array(12).fill(false), nIs = new Array(12).fill(false);
  const ep = new Array(12);
  for (let t = 0; t < 495; t++) {
    decodeSlice(t, isS);
    for (let m = 0; m < 18; m++) {
      const mep = MEP[m];
      for (let p = 0; p < 12; p++) nIs[p] = isS[mep[p]];
      // encode nIs as a slice coordinate
      let idx = 0, k = 0;
      for (let s = 0; s < 12; s++) if (nIs[s]) { idx += BINOM[s][k + 1]; k++; }
      tab[t * 18 + m] = idx;
    }
  }
  return tab;
}
function buildCornerPermMove() {
  const tab = new Int32Array(40320 * 18);
  const cp = new Array(8), ncp = new Array(8);
  for (let t = 0; t < 40320; t++) {
    decodePerm(t, 8, cp);
    for (let m = 0; m < 18; m++) {
      const M = MOVES[m];
      for (let i = 0; i < 8; i++) ncp[i] = cp[M.cp[i]];
      tab[t * 18 + m] = encodePerm(ncp, 8);
    }
  }
  return tab;
}
/** Move table for a partial edge-permutation coordinate (positions of `set` cubies). */
function buildEdgeSetMove(set) {
  const size = 12 * 11 * 10 * 9 * 8; // 12P5, set.length is 5
  const tab = new Int32Array(size * 18);
  // inverse move perms: after move m, cubie at old position q sits at position inv[q]
  const inv = MOVES.map((M) => {
    const a = new Array(12);
    for (let p = 0; p < 12; p++) a[M.ep[p]] = p;
    return a;
  });
  const ep = new Array(12);
  for (let coord = 0; coord < size; coord++) {
    // decode coord into positions of the set cubies
    const posOf = new Array(set.length);
    {
      let c = coord;
      const used = new Array(12).fill(false);
      const ranks = new Array(set.length);
      for (let k = set.length - 1; k >= 0; k--) { ranks[k] = c % (12 - k); c = (c / (12 - k)) | 0; }
      for (let k = 0; k < set.length; k++) {
        let r = ranks[k], p = -1;
        for (let q = 0; q < 12; q++) if (!used[q]) { if (r === 0) { p = q; break; } r--; }
        posOf[k] = p;
        used[p] = true;
      }
    }
    for (let m = 0; m < 18; m++) {
      const iv = inv[m];
      const used = new Array(12).fill(false);
      let nc = 0;
      for (let k = 0; k < set.length; k++) {
        const p = iv[posOf[k]];
        let rank = 0;
        for (let q = 0; q < p; q++) if (!used[q]) rank++;
        nc = nc * (12 - k) + rank;
        used[p] = true;
      }
      tab[coord * 18 + m] = nc;
    }
  }
  return tab;
}

function bfsTable(size, start, neighbors) {
  const dist = new Uint8Array(size).fill(255);
  dist[start] = 0;
  const queue = new Int32Array(size);
  let head = 0, tail = 0;
  queue[tail++] = start;
  while (head < tail) {
    const cur = queue[head++];
    const d = dist[cur] + 1;
    for (let m = 0; m < neighbors.moves; m++) {
      const nx = neighbors.next(cur, m);
      if (dist[nx] === 255) { dist[nx] = d; queue[tail++] = nx; }
    }
  }
  return dist;
}

// Build all tables (deterministic, a second or so).
const twistMove = buildTwistMove();
const flipMove = buildFlipMove();
const sliceMove = buildSliceMove();
const cornerPermMove = buildCornerPermMove();
const EDGE_SET_A = [0, 1, 2, 3, 4];
const EDGE_SET_B = [5, 6, 7, 8, 9];
const EDGE_SET_C = [10, 11, 0, 1, 2];
const EDGE_SET_D = [10, 11, 3, 4, 5];
const edgeSetMoveA = buildEdgeSetMove(EDGE_SET_A);
const edgeSetMoveB = buildEdgeSetMove(EDGE_SET_B);
const edgeSetMoveC = buildEdgeSetMove(EDGE_SET_C);
const edgeSetMoveD = buildEdgeSetMove(EDGE_SET_D);
const EDGE_SET_SIZE = 12 * 11 * 10 * 9 * 8;
const IDENTITY_EP = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const EA_GOAL = edgeSetCoord(IDENTITY_EP, EDGE_SET_A);
const EB_GOAL = edgeSetCoord(IDENTITY_EP, EDGE_SET_B);
const EC_GOAL = edgeSetCoord(IDENTITY_EP, EDGE_SET_C);
const ED_GOAL = edgeSetCoord(IDENTITY_EP, EDGE_SET_D);

const pruneTS = bfsTable(2187 * 495, SLICE_SOLVED, {
  moves: 18,
  next: (s, m) => twistMove[((s / 495) | 0) * 18 + m] * 495 + sliceMove[(s % 495) * 18 + m],
});
const pruneFS = bfsTable(2048 * 495, SLICE_SOLVED, {
  moves: 18,
  next: (s, m) => flipMove[((s / 495) | 0) * 18 + m] * 495 + sliceMove[(s % 495) * 18 + m],
});
const pruneCP = bfsTable(40320, 0, { moves: 18, next: (s, m) => cornerPermMove[s * 18 + m] });
const pruneEA = bfsTable(EDGE_SET_SIZE, EA_GOAL, {
  moves: 18, next: (s, m) => edgeSetMoveA[s * 18 + m],
});
const pruneEB = bfsTable(EDGE_SET_SIZE, EB_GOAL, {
  moves: 18, next: (s, m) => edgeSetMoveB[s * 18 + m],
});
const pruneEC = bfsTable(EDGE_SET_SIZE, EC_GOAL, {
  moves: 18, next: (s, m) => edgeSetMoveC[s * 18 + m],
});
const pruneED = bfsTable(EDGE_SET_SIZE, ED_GOAL, {
  moves: 18, next: (s, m) => edgeSetMoveD[s * 18 + m],
});

// ---------------------------------------------------------------------------
// Search state: per-depth coordinate buffers.
// ---------------------------------------------------------------------------

const MAXD = 44;

// ---------------------------------------------------------------------------
// IDA* over the full cube, coordinate-only state (fast node expansion).
// The seven pattern tables together pin the solved state exactly: corner
// permutation + twist fix the corners, flip fixes edge orientation, the slice
// coordinate plus the four 5-edge permutation coordinates fix every edge
// cubie's position up to a possible swap of the last two, which permutation
// parity (corner permutation is the identity) rules out. So h == 0 in all
// tables iff the cube is solved. Budgets are node counts, never the clock.
// ---------------------------------------------------------------------------

const C_TW = new Int32Array(MAXD + 1);
const C_FL = new Int32Array(MAXD + 1);
const C_SL = new Int32Array(MAXD + 1);
const C_CPR = new Int32Array(MAXD + 1);
const C_EA = new Int32Array(MAXD + 1);
const C_EB = new Int32Array(MAXD + 1);
const C_EC = new Int32Array(MAXD + 1);
const C_ED = new Int32Array(MAXD + 1);

function coordHeuristic(d) {
  const sl = C_SL[d];
  let h = pruneTS[C_TW[d] * 495 + sl];
  const h2 = pruneFS[C_FL[d] * 495 + sl];
  if (h2 > h) h = h2;
  const h3 = pruneCP[C_CPR[d]];
  if (h3 > h) h = h3;
  const h4 = pruneEA[C_EA[d]];
  if (h4 > h) h = h4;
  const h5 = pruneEB[C_EB[d]];
  if (h5 > h) h = h5;
  const h6 = pruneEC[C_EC[d]];
  if (h6 > h) h = h6;
  const h7 = pruneED[C_ED[d]];
  if (h7 > h) h = h7;
  return h;
}

const path = new Int32Array(MAXD);
let idaNodes = 0;
let idaBudget = 0;
let idaFound = false;
let idaFoundDepth = -1;

function idaDfs(d, bound, prevFace) {
  const h = coordHeuristic(d);
  const f = d + h;
  if (f > bound) return f;
  if (h === 0) { idaFound = true; idaFoundDepth = d; return -1; }
  if (++idaNodes > idaBudget) return -2;
  let minNext = Infinity;
  const tw = C_TW[d], fl = C_FL[d], sl = C_SL[d], cpr = C_CPR[d];
  const ea = C_EA[d], eb = C_EB[d], ec = C_EC[d], ed = C_ED[d];
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (face === prevFace || face === prevFace - 3) continue;
    C_TW[d + 1] = twistMove[tw * 18 + m];
    C_FL[d + 1] = flipMove[fl * 18 + m];
    C_SL[d + 1] = sliceMove[sl * 18 + m];
    C_CPR[d + 1] = cornerPermMove[cpr * 18 + m];
    C_EA[d + 1] = edgeSetMoveA[ea * 18 + m];
    C_EB[d + 1] = edgeSetMoveB[eb * 18 + m];
    C_EC[d + 1] = edgeSetMoveC[ec * 18 + m];
    C_ED[d + 1] = edgeSetMoveD[ed * 18 + m];
    path[d] = m;
    const t = idaDfs(d + 1, bound, face);
    if (idaFound) return -1;
    if (t === -2) return -2;
    if (t < minNext) minNext = t;
  }
  return minNext;
}

/** Optimal solution if one of length <= maxBound is found within the node budget, else null. */
function idaStar(cube, maxBound, budget) {
  C_TW[0] = twistCoord(cube.co);
  C_FL[0] = flipCoord(cube.eo);
  C_SL[0] = sliceCoord(cube.ep);
  C_CPR[0] = cornerPermCoord(cube.cp);
  C_EA[0] = edgeSetCoord(cube.ep, EDGE_SET_A);
  C_EB[0] = edgeSetCoord(cube.ep, EDGE_SET_B);
  C_EC[0] = edgeSetCoord(cube.ep, EDGE_SET_C);
  C_ED[0] = edgeSetCoord(cube.ep, EDGE_SET_D);
  idaNodes = 0;
  idaBudget = budget;
  idaFound = false;
  let bound = coordHeuristic(0);
  if (bound === 0) return [];
  while (bound <= maxBound) {
    const t = idaDfs(0, bound, -1);
    if (idaFound) return Array.from(path.slice(0, idaFoundDepth));
    if (t === -2 || t === Infinity) return null;
    bound = t;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Two-phase fallback: phase 1 (orientations + slice) in coordinate space,
// phase 2 in the G1 subgroup with its own coordinates and tables.
// ---------------------------------------------------------------------------

const G1 = [0, 1, 2, 9, 10, 11, 4, 7, 13, 16]; // U U2 U' D D2 D' R2 F2 L2 B2
const G1_INDEX = new Int32Array(18).fill(-1);
G1.forEach((m, i) => { G1_INDEX[m] = i; });

function udCoord(ep) {
  return encodePerm(ep.slice(0, 8), 8);
}
function slicePermCoord(ep) {
  return encodePerm([ep[8] - 8, ep[9] - 8, ep[10] - 8, ep[11] - 8], 4);
}
// For slice permutations the permutation lives on slice positions 8..11 with
// cubies offset by 8; decodePerm gives values 0..3 standing for cubies 8..11.
function buildSlicePermMove() {
  const tab = new Int32Array(24 * G1.length);
  const p = new Array(4), np = new Array(4);
  for (let t = 0; t < 24; t++) {
    decodePerm(t, 4, p);
    for (let gi = 0; gi < G1.length; gi++) {
      const M = MOVES[G1[gi]];
      for (let i = 0; i < 4; i++) np[i] = p[M.ep[8 + i] - 8];
      tab[t * G1.length + gi] = encodePerm(np, 4);
    }
  }
  return tab;
}
const udMove = (() => {
  const tab = new Int32Array(40320 * G1.length);
  const p = new Array(8), np = new Array(8);
  for (let t = 0; t < 40320; t++) {
    decodePerm(t, 8, p);
    for (let gi = 0; gi < G1.length; gi++) {
      const M = MOVES[G1[gi]];
      for (let i = 0; i < 8; i++) np[i] = p[M.ep[i]];
      tab[t * G1.length + gi] = encodePerm(np, 8);
    }
  }
  return tab;
})();
const slicePermMove = buildSlicePermMove();
const pruneUD = bfsTable(40320, 0, { moves: G1.length, next: (s, gi) => udMove[s * G1.length + gi] });
const pruneSP = bfsTable(24, 0, { moves: G1.length, next: (s, gi) => slicePermMove[s * G1.length + gi] });
// Combined phase-2 tables: joint (permutation x slice-permutation) distances in G1.
// These are far stronger than the max of the separate tables.
const pruneCPSP = bfsTable(40320 * 24, 0, {
  moves: G1.length,
  next: (s, gi) => cornerPermMove[((s / 24) | 0) * 18 + G1[gi]] * 24 + slicePermMove[(s % 24) * G1.length + gi],
});
const pruneUDSP = bfsTable(40320 * 24, 0, {
  moves: G1.length,
  next: (s, gi) => udMove[((s / 24) | 0) * G1.length + gi] * 24 + slicePermMove[(s % 24) * G1.length + gi],
});

// Phase-1 search in (twist, flip, slice) coordinate space.
const P1_TW = new Int32Array(MAXD + 1);
const P1_FL = new Int32Array(MAXD + 1);
const P1_SL = new Int32Array(MAXD + 1);
const p1Path = new Int32Array(MAXD);
let p1Nodes = 0;
let p1Budget = 0;

function p1Heuristic(d) {
  const a = pruneTS[P1_TW[d] * 495 + P1_SL[d]];
  const b = pruneFS[P1_FL[d] * 495 + P1_SL[d]];
  return a > b ? a : b;
}

/** Collect up to `want` phase-1 solutions of length <= bound; returns list of move arrays. */
function p1Collect(tw, fl, sl, bound, want, budget) {
  P1_TW[0] = tw; P1_FL[0] = fl; P1_SL[0] = sl;
  p1Nodes = 0;
  p1Budget = budget;
  const out = [];
  const dfs = (d, prevFace) => {
    if (out.length >= want || p1Nodes > p1Budget) return;
    const h = p1Heuristic(d);
    if (d + h > bound) return;
    if (h === 0) { out.push(Array.from(p1Path.slice(0, d))); return; }
    p1Nodes++;
    for (let m = 0; m < 18; m++) {
      const face = (m / 3) | 0;
      if (face === prevFace || face === prevFace - 3) continue;
      P1_TW[d + 1] = twistMove[P1_TW[d] * 18 + m];
      P1_FL[d + 1] = flipMove[P1_FL[d] * 18 + m];
      P1_SL[d + 1] = sliceMove[P1_SL[d] * 18 + m];
      p1Path[d] = m;
      dfs(d + 1, face);
      if (out.length >= want || p1Nodes > p1Budget) return;
    }
  };
  dfs(0, -1);
  return out;
}

// Phase-2 search in G1, coordinate-only (corner perm, UD-edge perm, slice perm).
const P2_CPR = new Int32Array(MAXD + 1);
const P2_UD = new Int32Array(MAXD + 1);
const P2_SP = new Int32Array(MAXD + 1);
let p2Nodes = 0;
let p2Budget = 0;
let p2Found = false;
let p2FoundDepth = -1;
const p2Path = new Int32Array(MAXD);

function p2Heuristic(d) {
  let h = pruneCP[P2_CPR[d]];
  const a = pruneUD[P2_UD[d]];
  if (a > h) h = a;
  const b = pruneSP[P2_SP[d]];
  if (b > h) h = b;
  const c = pruneCPSP[P2_CPR[d] * 24 + P2_SP[d]];
  if (c > h) h = c;
  const e = pruneUDSP[P2_UD[d] * 24 + P2_SP[d]];
  if (e > h) h = e;
  return h;
}
/** Phase-2 lower bound for a cubie cube already in G1 (used to skip hopeless phase-1 exits). */
function phase2LowerBound(cube) {
  const cpr = cornerPermCoord(cube.cp), ud = udCoord(cube.ep), sp = slicePermCoord(cube.ep);
  let h = pruneCP[cpr];
  const a = pruneUD[ud];
  if (a > h) h = a;
  const b = pruneSP[sp];
  if (b > h) h = b;
  const c = pruneCPSP[cpr * 24 + sp];
  if (c > h) h = c;
  const e = pruneUDSP[ud * 24 + sp];
  if (e > h) h = e;
  return h;
}
function p2Dfs(d, bound, prevFace) {
  const h = p2Heuristic(d);
  const f = d + h;
  if (f > bound) return f;
  if (h === 0) { p2Found = true; p2FoundDepth = d; return -1; }
  if (++p2Nodes > p2Budget) return -2;
  let minNext = Infinity;
  const cpr = P2_CPR[d], ud = P2_UD[d], sp = P2_SP[d];
  for (let gi = 0; gi < G1.length; gi++) {
    const m = G1[gi];
    const face = (m / 3) | 0;
    if (face === prevFace || face === prevFace - 3) continue;
    P2_CPR[d + 1] = cornerPermMove[cpr * 18 + m];
    P2_UD[d + 1] = udMove[ud * G1.length + gi];
    P2_SP[d + 1] = slicePermMove[sp * G1.length + gi];
    p2Path[d] = m;
    const t = p2Dfs(d + 1, bound, face);
    if (p2Found) return -1;
    if (t === -2) return -2;
    if (t < minNext) minNext = t;
  }
  return minNext;
}
function phase2(cube, budget, maxDepth = 24) {
  P2_CPR[0] = cornerPermCoord(cube.cp);
  P2_UD[0] = udCoord(cube.ep);
  P2_SP[0] = slicePermCoord(cube.ep);
  p2Nodes = 0;
  p2Budget = budget;
  p2Found = false;
  let bound = p2Heuristic(0);
  while (bound <= maxDepth) {
    const t = p2Dfs(0, bound, -1);
    if (p2Found) return Array.from(p2Path.slice(0, p2FoundDepth));
    if (t === -2 || t === Infinity) return null;
    bound = t;
  }
  return null;
}

function applyMovesToCube(cube, moves) {
  let cur = {
    cp: cube.cp.slice(), co: cube.co.slice(), ep: cube.ep.slice(), eo: cube.eo.slice(),
  };
  for (const m of moves) cur = multiply(cur, MOVES[m]);
  return cur;
}

/**
 * Two-phase search: enumerate phase-1 solutions by increasing depth and finish
 * each with a phase-2 IDA*, keeping the shortest total found under maxTotal.
 */
function twoPhaseSearch(cube, maxTotal, want, p1Budget, p2Budget, extraMax) {
  const tw = twistCoord(cube.co), fl = flipCoord(cube.eo), sl = sliceCoord(cube.ep);
  const h0 = Math.max(pruneTS[tw * 495 + sl], pruneFS[fl * 495 + sl]);
  let best = null;
  let cap0 = maxTotal;
  for (let extra = 0; extra <= extraMax; extra++) {
    const d1 = h0 + extra;
    if (d1 >= cap0) break;
    const sols = p1Collect(tw, fl, sl, d1, want, p1Budget);
    for (const s1 of sols) {
      const cap = cap0 - s1.length - (best ? 1 : 0);
      if (cap < 0) continue;
      const mid = applyMovesToCube(cube, s1);
      if (phase2LowerBound(mid) > cap) continue; // cannot beat the incumbent
      const s2 = phase2(mid, p2Budget, cap);
      if (s2) {
        const total = s1.concat(s2);
        if (!best || total.length < best.length) {
          best = total;
          cap0 = best.length;
        }
      }
    }
    if (best && best.length <= 18) break;
  }
  return best;
}

/** Inverse of a cubie cube: multiply(cube, inverseCube(cube)) is the identity. */
function inverseCube(cube) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  const pinv = new Array(8), einv = new Array(12);
  for (let i = 0; i < 8; i++) pinv[cube.cp[i]] = i;
  for (let i = 0; i < 12; i++) einv[cube.ep[i]] = i;
  for (let i = 0; i < 8; i++) { cp[i] = pinv[i]; co[i] = (3 - cube.co[pinv[i]]) % 3; }
  for (let i = 0; i < 12; i++) { ep[i] = einv[i]; eo[i] = cube.eo[einv[i]]; }
  return { cp, co, ep, eo };
}

/** If `moves` solves cube C^-1, the reversed, per-move-inverted sequence solves C. */
function invertSequence(moves) {
  const out = [];
  for (let i = moves.length - 1; i >= 0; i--) {
    const m = moves[i], face = (m / 3) | 0, power = m % 3;
    out.push(face * 3 + (power === 0 ? 2 : power === 2 ? 0 : 1));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Top-level solve: two-phase incumbent, then IDA* improvement to optimal.
// ---------------------------------------------------------------------------

/** Ground-truth check: apply the moves to the cubie cube and compare with the identity. */
function verify(cube, moves) {
  const v = applyMovesToCube(cube, moves);
  for (let i = 0; i < 8; i++) if (v.cp[i] !== i || v.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (v.ep[i] !== i || v.eo[i] !== 0) return false;
  return true;
}

/** Best two-phase solution of length <= cap for a cube, trying the cube and its inverse. */
function twoPhaseBest(cube, cap) {
  let best = twoPhaseSearch(cube, cap, 12, 800000, 800000, 6);
  const inv = inverseCube(cube);
  const invSol = twoPhaseSearch(inv, best ? best.length - 1 : cap, 12, 800000, 800000, 6);
  if (invSol) {
    const cand = invertSequence(invSol);
    if (!best || cand.length < best.length) best = cand;
  }
  // Improvement rounds with a strictly tighter cap and wider enumeration.
  for (let round = 0; round < 8 && best; round++) {
    const target = round % 2 === 0 ? cube : inv;
    const found = twoPhaseSearch(target, best.length - 1, 48, 4000000, 4000000, 9);
    if (!found) continue;
    const cand = round % 2 === 0 ? found : invertSequence(found);
    if (cand.length < best.length) best = cand;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Whole-cube rotations of the facelet string. The two-phase subgroup depends
// on which axis is vertical, so solving rotated copies of the same cube (and
// mapping the moves back) explores genuinely different phase-1/phase-2 splits.
// Facelet geometry: index = face*9 + row*3 + col, coordinates x right,
// y up, z front, per the Kociemba layout used by CORNER_FACELET/EDGE_FACELET.
// ---------------------------------------------------------------------------

const FACELET_GEO = [];
for (let face = 0; face < 6; face++) {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      let n, p;
      if (face === 0) { n = [0, 1, 0]; p = [c - 1, 1, r - 1]; }
      else if (face === 1) { n = [1, 0, 0]; p = [1, 1 - r, 1 - c]; }
      else if (face === 2) { n = [0, 0, 1]; p = [c - 1, 1 - r, 1]; }
      else if (face === 3) { n = [0, -1, 0]; p = [c - 1, -1, 1 - r]; }
      else if (face === 4) { n = [-1, 0, 0]; p = [-1, 1 - r, c - 1]; }
      else { n = [0, 0, -1]; p = [1 - c, 1 - r, -1]; }
      FACELET_GEO.push([...n, ...p]);
    }
  }
}
const FACE_NORMALS = [[0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1]];

function buildRotation(fn) {
  const lookup = new Map();
  FACELET_GEO.forEach((g, i) => lookup.set(g.join(','), i));
  const perm = new Array(54);
  for (let i = 0; i < 54; i++) {
    const g = FACELET_GEO[i];
    const nn = fn(g[0], g[1], g[2]);
    const pp = fn(g[3], g[4], g[5]);
    perm[i] = lookup.get([...nn, ...pp].join(','));
  }
  // backFace[g] = original face that a rotated-frame move on face g acts on.
  const backFace = new Array(6);
  for (let f = 0; f < 6; f++) {
    const rn = fn(...FACE_NORMALS[f]);
    const g = FACE_NORMALS.findIndex((n) => n[0] === rn[0] && n[1] === rn[1] && n[2] === rn[2]);
    backFace[g] = f;
  }
  return { perm, backFace };
}
const ROTATIONS = [
  buildRotation((x, y, z) => [x, -z, y]), // about the R-L axis: F/B axis becomes vertical
  buildRotation((x, y, z) => [-y, x, z]), // about the F-B axis: R/L axis becomes vertical
  buildRotation((x, y, z) => [x, -y, -z]), // 180 about R-L: main axis, U/D swapped
  buildRotation((x, y, z) => [-x, -y, z]), // 180 about F-B: main axis, U/D swapped
  buildRotation((x, y, z) => [x, z, -y]), // 270 about R-L: F/B axis vertical, flipped
  buildRotation((x, y, z) => [y, -x, z]), // 270 about F-B: R/L axis vertical, flipped
];
function rotateFacelets(s, perm) {
  const out = new Array(54);
  for (let i = 0; i < 54; i++) out[perm[i]] = s[i];
  return out.join('');
}
function mapMoveBack(m, backFace) {
  return backFace[(m / 3) | 0] * 3 + (m % 3);
}

function solveCube(cube, faceletStr) {
  if (verify(cube, [])) return [];
  let best = twoPhaseBest(cube, 24);
  if (best && !verify(cube, best)) best = null;
  // Axis variants: solve rotated copies, map the moves back, keep the best.
  // The rotated string's centers are permuted, so its colors are relabelled
  // back to the standard scheme first (the center letter of each face becomes
  // that face's letter); without this the parsed state is not a legal cube.
  if (faceletStr) {
    for (const rot of ROTATIONS) {
      if (best && best.length <= 16) break;
      const rs = rotateFacelets(faceletStr, rot.perm);
      const relabel = {};
      for (let f = 0; f < 6; f++) relabel[rs[f * 9 + 4]] = FACE_LETTERS[f];
      const rs2 = rs.split('').map((ch) => relabel[ch]).join('');
      const rcube = fromFacelets(rs2);
      const rsol = twoPhaseBest(rcube, best ? best.length - 1 : 24);
      if (rsol) {
        const cand = rsol.map((m) => mapMoveBack(m, rot.backFace));
        if (verify(cube, cand) && (!best || cand.length < best.length)) best = cand;
      }
    }
  }
  if (best) return best;
  // Last resort (two-phase found nothing): a deep IDA* with a larger budget.
  const deep = idaStar(cube, 30, 3000000);
  if (deep && verify(cube, deep)) return deep;
  return [];
}

const FACE_LETTERS = 'URFDLB';
function moveName(m) {
  const face = FACE_LETTERS[(m / 3) | 0];
  const power = m % 3;
  return power === 0 ? face : power === 1 ? face + '2' : face + "'";
}

// ---------------------------------------------------------------------------
// Entry point.
// ---------------------------------------------------------------------------

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const raw = readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8').trim();
  const cube = fromFacelets(raw);
  const solution = solveCube(cube, raw);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), solution.map(moveName).join(' ') + '\n');
}
