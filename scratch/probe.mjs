// Numeric probes for the angle-binning logic in index.js (not part of the library).
import Delaunator from '../index.js';

const hashSize = Math.ceil(Math.sqrt(16)); // n=16 -> 4 bins

function pseudoAngle(dx, dy) {
    const p = dx / (Math.abs(dx) + Math.abs(dy) || 1);
    return (dy > 0 ? 3 - p : 1 + p) / 4; // [0..1]
}
function key(cx, cy, x, y) {
    return Math.floor(pseudoAngle(x - cx, y - cy) * hashSize) % hashSize;
}

console.log('=== 1. pseudoAngle / bin table around the full circle (cx=cy=0), y-DOWN screen coords ===');
const probes = [
    ['W  (-1,0) dy=0', -1, 0],
    ['just S of W   (-1,-1e-9)', -1, -1e-9],
    ['just N of W   (-1,+1e-9)', -1, 1e-9],
    ['S  (0,-1)', 0, -1],
    ['E  (+1,0) dy=0', 1, 0],
    ['N  (0,+1)', 0, 1],
    ['SE ( 1,-1)', 1, -1],
    ['NE ( 1, 1)', 1, 1],
    ['NW (-1, 1)', -1, 1],
    ['SW (-1,-1)', -1, -1],
];
for (const [name, dx, dy] of probes) {
    const a = pseudoAngle(dx, dy);
    console.log(`${name.padEnd(26)} pseudo=${a.toFixed(6)} bin=${Math.floor(a * hashSize) % hashSize}`);
}

console.log('\n=== 2. same ray / repeated directions (all dx=dy=1 scaled) -> identical key ===');
for (const s of [1, 2, 1000, 1e-12]) {
    console.log(`scale ${String(s).padEnd(7)} key=${key(0, 0, s, s)}`);
}

console.log('\n=== 3. degenerate radius: point AT the circumcenter (dx=dy=0) ===');
console.log('pseudoAngle(0,0) =', pseudoAngle(0, 0), ' (denominator guarded by ||1; no NaN)');
console.log('key at center     =', key(5, 5, 5, 5));

console.log('\n=== 4. zero seam: two rays bracketing west, bins wrap 3 <- -> 0 ===');
console.log('W dy<0:', key(0, 0, -10, -1e-12), ' W dy=0:', key(0, 0, -10, 0),
            ' W dy>0:', key(0, 0, -10, 1e-12));

console.log('\n=== 5. open-addressing hash emulation (overwrite + linear probe + removed self-loop) ===');
const hullHash = new Int32Array(hashSize).fill(-1);
const hullNext = new Uint32Array(16);
// pretend vertices 10 then 11 hash to the same slot (collision); insertion overwrites, no chaining
hullHash[2] = 10;
hullHash[2] = 11;                 // overwrite: 10 is no longer reachable through the hash
hullNext[10] = 10;                // then 10 gets removed -> self-loop marker hullNext[e]===e
hullNext[11] = 12;
function lookup(k) {
    let start = 0;
    for (let j = 0; j < hashSize; j++) {
        start = hullHash[(k + j) % hashSize];
        if (start !== -1 && start !== hullNext[start]) break;
    }
    return start;
}
console.log('lookup from slot 2 returns live vertex:', lookup(2), '(10 skipped: self-loop / overwritten)');
console.log('probe from empty slot 0 still finds a live vertex:', lookup(0));

console.log('\n=== 6. end-to-end winding: hull & triangle orientation (y-down CCW) ===');
const pts = [[0, 0], [10, 0], [10, 10], [0, 10], [5, 5]];
const d = Delaunator.from(pts);
console.log('hull indices:', Array.from(d.hull));
function cross(ax, ay, bx, by, cx, cy) { return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax); }
const h = Array.from(d.hull);
const turns = h.map((v, i) => {
    const a = pts[h[(i - 1 + h.length) % h.length]], b = pts[v], c = pts[h[(i + 1) % h.length]];
    return Math.sign(cross(a[0], a[1], b[0], b[1], c[0], c[1]));
});
console.log('hull turn signs (shoelace-style cross at each vertex, y-down):', turns.join(' '));
let area = 0;
for (let i = 0, j = h.length - 1; i < h.length; j = i++) area += (pts[h[j]][0] - pts[h[i]][0]) * (pts[h[j]][1] + pts[h[i]][1]);
console.log('signed hull area (y-down convention, >0 = CCW):', area);
const triSigns = [];
for (let i = 0; i < d.triangles.length; i += 3) {
    const [a, b, c] = [d.triangles[i], d.triangles[i + 1], d.triangles[i + 2]];
    triSigns.push(Math.sign(cross(pts[a][0], pts[a][1], pts[b][0], pts[b][1], pts[c][0], pts[c][1])));
}
console.log('triangle vertex-order signs:', triSigns.join(' '));

console.log('\n=== 7. near-duplicate / interior point => full ring walk finds no visible edge => e=-1 skip ===');
const dup = Delaunator.from([[0, 0], [10, 0], [10, 10], [0, 10], [5, 5.000000000000001]]);
console.log('hull with near-duplicate interior point:', Array.from(dup.hull), 'triangles:', dup.triangles.length / 3);

console.log('\n=== 8. collinear-only input (degenerate, no seed triangle, hash path not used) ===');
const col = Delaunator.from([[0, 0], [1, 0], [3, 0], [2, 0]]);
console.log('hull:', Array.from(col.hull), 'triangles:', Array.from(col.triangles));
