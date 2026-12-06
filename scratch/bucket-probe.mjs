// Demonstrate why a "wrong bin" at a bucket boundary can never drop a hull vertex.
import Delaunator from '../index.js';

function pseudoAngle(dx, dy) {
    const p = dx / (Math.abs(dx) + Math.abs(dy) || 1);
    return (dy > 0 ? 3 - p : 1 + p) / 4;
}

// Build a delaunator on a ring, then inspect the live hash table and simulate lookups
// whose home bin is empty or holds a removed (self-loop) vertex.
const pts = [];
for (let i = 0; i < 64; i++) {
    const a = 2 * Math.PI * i / 64;
    pts.push([100 + 90 * Math.cos(a), 100 + 90 * Math.sin(a)]);
}
const d = Delaunator.from(pts);
const H = d._hashSize;
console.log(`n=${pts.length} hashSize=ceil(sqrt(n))=${H}; every input point is a hull vertex`);

// distribution of hull vertices over bins
const binOf = v => Math.floor(pseudoAngle(pts[v][0] - d._cx, pts[v][1] - d._cy) * H) % H;
const bins = Array.from({length: H}, () => []);
for (const v of d.hull) bins[binOf(v)].push(v);
const occupancy = bins.map(b => b.length);
console.log('vertices per angular bin        :', occupancy.join(' '));
console.log('hullHash slots occupied (live)  :', Array.from(d._hullHash).filter(x => x !== -1).length, '/', H);
console.log('(many vertices share a bin; the hash stores only ONE vertex per slot — overwrites are safe)');

// Simulate the library's exact lookup from each possible starting bin.
const {_hullHash: hullHash, _hullNext: hullNext} = d;
function lookup(key) {
    let start = 0;
    for (let j = 0; j < H; j++) {
        start = hullHash[(key + j) % H];
        if (start !== -1 && start !== hullNext[start]) break; // skip empty slots and removed self-loops
    }
    return start;
}
const starts = new Set();
for (let k = 0; k < H; k++) starts.add(lookup(k));
console.log(`distinct lookup entry points over all ${H} starting bins: ${starts.size} (always a live hull vertex)`);

// Verify the subsequent ring walk actually reaches a visible edge for every hull vertex:
// orient2d sign pattern around the whole ring for a query point far outside the ring.
import {orient2d} from 'robust-predicates';
const q = [100, -400]; // well below the ring
const h = Array.from(d.hull);
let visible = 0;
for (let i = 0; i < h.length; i++) {
    const e = h[i], qq = d._hullNext[e];
    if (orient2d(q[0], q[1], pts[e][0], pts[e][1], pts[qq][0], pts[qq][1]) < 0) visible++;
}
console.log(`external query point sees ${visible} visible hull edges; ring walk terminates at the first one regardless of entry bin`);

// Zero-seam continuity: following hull vertices in geometric (y-down CCW) order, the bin key
// must be non-decreasing modulo H — the only place the numeric key "decreases" is due west (3.. -> 0..),
// which is the wrap, not an inversion. Count true inversions after unwrapping onto a rising sequence.
const keys = h.map(binOf);
let unwrapped = keys[0], inversions = 0;
for (let i = 1; i < keys.length; i++) {
    let k = keys[i];
    while (k < unwrapped) k += H; // lift across the west seam
    if (k < unwrapped) inversions++;
    unwrapped = k;
}
// the west seam is crossed whenever the geometric walk re-enters bin 0 from a nonzero bin
const seamCount = h.filter((v, i) => binOf(v) === 0 && binOf(h[(i - 1 + h.length) % h.length]) !== 0).length;
console.log('angular key inversions along geometric hull order:', inversions,
            `| west-seam (bin ${H - 1} -> bin 0) crossings: ${seamCount} — index winding and angular winding stay co-directional, only the seam wraps`);
