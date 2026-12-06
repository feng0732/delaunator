// Stress test: prove the angle-bin hash never causes a hull vertex to be dropped.
import Delaunator from '../index.js';

// Standard monotonic-chain convex hull (strict: collinear boundary points excluded).
// cross(o,a,b) = (a-o) x (b-o); pop while the chain does NOT make a counter-clockwise turn.
function refHull(pts) {
    const p = pts.map((q, i) => [q[0], q[1], i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const uniq = [];
    for (const q of p) {
        const l = uniq[uniq.length - 1];
        if (!l || l[0] !== q[0] || l[1] !== q[1]) uniq.push(q);
    }
    if (uniq.length <= 1) return uniq.map(q => q[2]);
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lower = [], upper = [];
    for (const q of uniq) {
        while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
        lower.push(q);
    }
    for (let i = uniq.length - 1; i >= 0; i--) {
        const q = uniq[i];
        while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
        upper.push(q);
    }
    lower.pop(); upper.pop();
    return lower.concat(upper).map(q => q[2]); // q[2] carries the ORIGINAL point index
}

function check(name, pts, allowBoundaryExtra = false) {
    const d = Delaunator.from(pts);
    // Compare at the COORDINATE level: distinct input indices may share identical coordinates,
    // in which case the library and the reference may keep different indices at the same location.
    const keyOf = v => `${pts[v][0].toPrecision(12)}|${pts[v][1].toPrecision(12)}`;
    const got = new Set(Array.from(d.hull).map(keyOf));
    const want = new Set(refHull(pts).map(keyOf));
    let missing = 0, extra = 0;
    for (const v of want) if (!got.has(v)) missing++;
    for (const v of got) if (!want.has(v)) extra++;
    if (allowBoundaryExtra) extra = 0; // collinear boundary points may legitimately stay on the hull loop
    // every hull vertex must be incident to an outer half-edge (-1): hull loop consistency
    const outer = new Set();
    for (let i = 0; i < d.halfedges.length; i++) if (d.halfedges[i] === -1) outer.add(d.triangles[i]);
    let badEdge = 0;
    for (const v of d.hull) if (!outer.has(v)) badEdge++;
    console.log(`${name.padEnd(34)} n=${String(pts.length).padStart(7)} hull=${String(got.size).padStart(4)} ref=${String(want.size).padStart(4)} missing=${missing} extra=${extra} nonOuterHullV=${badEdge}`);
    if (missing || extra || badEdge) process.exitCode = 1;
}

let seed = 42;
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;

// 1. uniform random at several sizes (hashSize = ceil(sqrt(n)))
for (const n of [10, 100, 1000, 10000, 100000]) {
    check(`uniform ${n}`, Array.from({length: n}, () => [rnd() * 1000, rnd() * 1000]));
}
// 2. points forced onto the zero seam (exact west rays from bbox center) and cardinal rays
{
    const pts = [];
    for (let i = 0; i < 5000; i++) pts.push([-rnd() * 100 - 1, (rnd() - 0.5) * 1e-9]); // nearly west, both sides of seam
    for (let i = 0; i < 5000; i++) pts.push([(rnd() - 0.5) * 200, (rnd() - 0.5) * 200]);
    check('west-seam heavy + random', pts);
}
// 3. duplicate directions: many points on the same few rays
{
    const pts = [];
    for (let k = 0; k < 8; k++) {
        const a = k * Math.PI / 4;
        for (let r = 1; r <= 2000; r++) pts.push([r * Math.cos(a), r * Math.sin(a)]);
    }
    check('8 rays, repeated directions', pts);
}
// 4. grid (massive direction collisions + degenerate collinearities)
check('grid 200x200', Array.from({length: 200}, (_, i) => Array.from({length: 200}, (_, j) => [i, j])).flat(), true);
// 5. circle: every point is a hull vertex
check('circle 5000', Array.from({length: 5000}, (_, i) => {
    const a = 2 * Math.PI * i / 5000; return [Math.cos(a), Math.sin(a)];
}));
// 6. point at circumcenter-ish: cluster with an exact bbox-center point
{
    const pts = [[0, 0], [100, 0], [100, 100], [0, 100], [50, 50]];
    for (let i = 0; i < 5000; i++) pts.push([rnd() * 100, rnd() * 100]);
    check('with exact bbox-center point', pts);
}
// 7. exact duplicate coordinates
{
    const pts = [[0, 0], [10, 0], [10, 10], [0, 10]];
    for (let i = 0; i < 2000; i++) pts.push([rnd() * 10, rnd() * 10], [rnd() * 10, rnd() * 10]);
    check('interior + duplicates', pts);
}
