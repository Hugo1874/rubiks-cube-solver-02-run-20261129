// Seeded random-scramble test for the rubiks-cube-solver-01 entry.
//
// Generates instances with the official kit's own generator (same scramble
// distribution as the scored set: 16-18 random face turns, no cancelling
// neighbours), runs ../main.ts on them as a subprocess exactly the way the
// harness does (MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR), and verifies every
// solution with the kit's own cube implementation: applying the solution to
// the scrambled cube must restore the solved state. Scores use the official
// formula: 200 + 800 * min(1, par / moves)^2 per solved instance, par = L - 2.
//
// Usage: KIT_DIR=<path to the unpacked official kit> node tests/random-test.mjs [count] [seed]

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const kitDir = process.env.KIT_DIR;
if (!kitDir) {
  console.error('Set KIT_DIR to the unpacked official kit directory (it contains program/generator/subject/).');
  process.exit(2);
}
const subject = join(kitDir, 'program', 'generator', 'subject');
const { Cube, parseMoves } = await import(pathToFileURL(join(subject, 'cube.mjs')));
const { generate } = await import(pathToFileURL(join(subject, 'generate.mjs')));

const COUNT = Number(process.argv[2] ?? 40);
const SEED = Number(process.argv[3] ?? 20261129);

// mulberry32: small deterministic PRNG; generate() expects rng.int(a, b) inclusive.
function mulberry32(seed) {
  let a = seed >>> 0;
  const next = () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)) };
}
const rng = mulberry32(SEED);

const root = mkdtempSync(join(tmpdir(), 'rubiks-test-'));
const inputDir = join(root, 'input');
const outputDir = join(root, 'output');
const cases = [];
for (let k = 0; k < COUNT; k++) {
  const id = 't' + String(k + 1).padStart(3, '0');
  const { files, key } = generate(rng);
  mkdirSync(join(inputDir, id), { recursive: true });
  writeFileSync(join(inputDir, id, 'cube.txt'), files['cube.txt']);
  cases.push({ id, facelets: files['cube.txt'].trim(), par: key.par });
}

const mainTs = join(dirname(fileURLToPath(import.meta.url)), '..', 'main.ts');
const t0 = Date.now();
execFileSync('node', [mainTs], {
  env: { ...process.env, MAKEFUN_INPUT_DIR: inputDir, MAKEFUN_OUTPUT_DIR: outputDir },
  stdio: 'inherit',
});
const wallMs = Date.now() - t0;

let solved = 0, totalMoves = 0, maxMoves = 0, totalPoints = 0;
for (const { id, facelets, par } of cases) {
  const text = readFileSync(join(outputDir, id, 'solution.txt'), 'utf8');
  const moves = parseMoves(text);
  if (moves === null) throw new Error(`${id}: solution has an invalid move token`);
  const cube = Cube.fromFacelets(facelets);
  cube.apply(moves);
  const ok = cube.isSolved();
  if (!ok) throw new Error(`${id}: solution does not solve the cube`);
  solved++;
  totalMoves += moves.length;
  if (moves.length > maxMoves) maxMoves = moves.length;
  totalPoints += 200 + 800 * Math.min(1, par / moves.length) ** 2;
}
console.log(`instances: ${cases.length}, solved: ${solved}`);
console.log(`avg moves: ${(totalMoves / cases.length).toFixed(2)}, max moves: ${maxMoves}`);
console.log(`avg points per instance: ${(totalPoints / cases.length).toFixed(1)} (score total ${(totalPoints * 1000 / cases.length).toFixed(0)} per 1000)`);
console.log(`wall time for all ${cases.length} cubes (incl. table generation): ${(wallMs / 1000).toFixed(1)}s, avg ${(wallMs / cases.length).toFixed(0)}ms/cube`);
