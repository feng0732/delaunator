import {describe, test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import Delaunator from '../index.js';

/*
 * Contract tests for deriving adjacent triangles and dual adjacency from a
 * Delaunator half-edge index.
 *
 * The library publishes only the flat `triangles` / `halfedges` typed arrays
 * and documents a single sentinel convention (see README and index.d.ts):
 * `halfedges[h]` is the slot index of the twin half-edge in the adjacent
 * triangle, or `-1` for an outer half-edge on the convex hull. Slot `h` is the
 * half-edge coming from `triangles[h]`, and each triangle owns the three
 * consecutive slots `3t, 3t + 1, 3t + 2`.
 *
 * A triangle-mesh consumer therefore maps a half-edge slot to dual adjacency
 * with the arithmetic encoded below. The helpers are that consumer mapping
 * under test; every result is cross-checked against the triangulated
 * endpoints and the cyclic hull ordering, so the suite protects the indexing
 * contract itself rather than any fixed sample count.
 */

/** The library's documented sentinel for convex-hull outer half-edges. */
const BOUNDARY = -1;

const SQUARE = [[0, 0], [1, 0], [1, 1], [0, 1]];
const TRIANGLE = [[0, 0], [1, 0], [0, 1]];
// Four points where the fourth is almost coincident with point 0; the
// triangulator keeps a small sliver mesh instead of collapsing it.
const SLIVER = [[0, 0], [1, 0], [0, 1], [1e-16, 1e-16]];

const ukraine = JSON.parse(readFileSync(new URL('./fixtures/ukraine.json', import.meta.url), 'utf8'));

/**
 * Original (owning) triangle index of half-edge slot `h`.
 * @param {number} h half-edge slot index
 * @returns {number} triangle index `t` such that `h` is one of `3t..3t+2`
 */
function triangleOfHalfedge(h) {
    return Math.floor(h / 3);
}

/**
 * Resolve a half-edge slot to its owning triangle and its dual neighbor.
 *
 * - `internal`:   `halfedges[h]` is a twin slot in another triangle;
 *                 `neighbor` is that triangle's original index.
 * - `boundary`:   `halfedges[h] === -1` (convex hull); `neighbor` is the
 *                 `-1` sentinel, never a real triangle id.
 * - `out-of-range`: `h` is not an existing integer slot (negative,
 *                 non-integer, or past `halfedges.length`). This mirrors the
 *                 platform convention for reading a typed array outside its
 *                 length (`undefined`); the resolver reports it instead of
 *                 fabricating a neighbor.
 *
 * @param {Delaunator} d triangulation produced by the library
 * @param {number} h half-edge slot index
 * @returns {{status: 'out-of-range', h: number} |
 *           {status: 'boundary', h: number, triangle: number, neighbor: -1} |
 *           {status: 'internal', h: number, triangle: number, twin: number, neighbor: number}}
 */
function resolveDual(d, h) {
    const halfedges = d.halfedges;
    if (!Number.isInteger(h) || h < 0 || h >= halfedges.length) {
        return {status: 'out-of-range', h};
    }

    const twin = halfedges[h];
    const triangle = triangleOfHalfedge(h);

    if (twin === BOUNDARY) {
        return {status: 'boundary', h, triangle, neighbor: BOUNDARY};
    }

    return {
        status: 'internal',
        h,
        triangle,
        twin,
        neighbor: triangleOfHalfedge(twin)
    };
}

/**
 * Triangle-level dual neighbor across half-edge `h`.
 * @param {Delaunator} d triangulation
 * @param {number} h half-edge slot index
 * @returns {number | undefined} adjacent original triangle index, `-1` for a
 *   hull boundary half-edge, or `undefined` for a non-existent slot
 */
function adjacentTriangle(d, h) {
    const result = resolveDual(d, h);
    return result.status === 'out-of-range' ? undefined : result.neighbor;
}

/**
 * Endpoint point indices of the directed edge represented by slot `h`.
 * The half-edge originates at `triangles[h]` and ends at the next vertex in
 * its triangle's cyclic order.
 * @param {Delaunator} d triangulation
 * @param {number} h half-edge slot index
 * @returns {[number, number]} `[originPointIndex, destinationPointIndex]`
 */
function edgeEndpoints(d, h) {
    const base = h - (h % 3);
    const offset = h % 3;
    return [d.triangles[h], d.triangles[base + (offset + 1) % 3]];
}

/** Stable unordered key for an edge between two point indices. */
function edgeKey(a, b) {
    return a < b ? `${a}:${b}` : `${b}:${a}`;
}

/** Map each cyclic convex-hull edge key to its ordinal in `d.hull`. */
function hullEdgeOrdinals(d) {
    const ordinals = new Map();
    const hull = d.hull;
    for (let i = 0; i < hull.length; i++) {
        ordinals.set(edgeKey(hull[i], hull[(i + 1) % hull.length]), i);
    }
    return ordinals;
}

/** Deterministic small PRNG so generated coverage is reproducible. */
function mulberry32(seed) {
    return function () {
        let t = seed += 0x6D2B79F5;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Build a varied point cloud (uniform / grid / near-collinear / radial). */
function randomCloud(seed) {
    const rnd = mulberry32(seed);
    const n = 3 + Math.floor(rnd() * 30);
    const mode = seed % 4;
    const points = [];

    for (let i = 0; i < n; i++) {
        if (mode === 0) {
            points.push([rnd() * 100, rnd() * 100]);
        } else if (mode === 1) {
            points.push([Math.round(rnd() * 12), Math.round(rnd() * 12)]);
        } else if (mode === 2) {
            // Near-collinear rows with tiny jitter: exercises degenerate geometry.
            points.push([rnd() * 100, (rnd() * 5 | 0) * 1e-3 + rnd() * 1e-9]);
        } else {
            const angle = rnd() * Math.PI * 2;
            const radius = rnd() * 50;
            points.push([Math.cos(angle) * radius, Math.sin(angle) * radius]);
        }
    }

    if (seed % 7 === 0 && points.length > 0) {
        points.push(points[0].slice()); // duplicate point
    }
    return points;
}

/**
 * Validate the complete half-edge -> dual contract on one triangulation.
 *
 * Checks, for every slot:
 *  - slot ownership arithmetic (`floor(h / 3)`) and the flat 3-slot groups;
 *  - internal links are reciprocal, join distinct triangles, and encode
 *    reversed endpoint directions;
 *  - triangle-level dual adjacency is symmetric;
 *  - every `-1` boundary slot names an edge that is a cyclic hull edge and
 *    boundary slots biject with hull edges whenever a mesh exists;
 *  - the `-1` neighbor sentinel never coincides with an owning triangle id.
 *
 * @returns {{triangleCount: number, boundarySlots: number[], internalSlots: number[], neighbors: Set<number>[]}}
 */
function assertDualContract(d, label) {
    const {triangles, halfedges, hull} = d;

    assert.equal(triangles.length, halfedges.length,
        `${label}: triangles and halfedges must span the same slots`);
    assert.equal(halfedges.length % 3, 0, `${label}: three half-edge slots per triangle`);

    const triangleCount = halfedges.length / 3;
    const hullEdges = hullEdgeOrdinals(d);
    const boundarySlots = [];
    const internalSlots = [];
    const neighbors = Array.from({length: triangleCount}, () => new Set());

    for (let h = 0; h < halfedges.length; h++) {
        const owner = triangleOfHalfedge(h);
        const [origin, destination] = edgeEndpoints(d, h);
        const result = resolveDual(d, h);
        const twin = halfedges[h];

        assert.ok(Number.isInteger(owner) && owner >= 0 && owner < triangleCount,
            `${label}: slot ${h} must map to an existing original triangle`);
        assert.equal(owner * 3 + (h % 3), h,
            `${label}: slot ${h} belongs to flat triangle group ${owner}`);
        assert.equal(origin, triangles[h],
            `${label}: half-edge ${h} originates at triangles[${h}]`);
        assert.equal(result.triangle, owner,
            `${label}: resolver owner must match floor(h / 3)`);

        if (twin === BOUNDARY) {
            boundarySlots.push(h);

            assert.equal(result.status, 'boundary', `${label}: slot ${h} is a boundary half-edge`);
            assert.equal(result.neighbor, BOUNDARY,
                `${label}: boundary dual neighbor must stay the -1 sentinel`);
            assert.ok(result.triangle >= 0 && result.triangle < triangleCount,
                `${label}: boundary slot ${h} still owns real triangle ${result.triangle}`);
            // The sentinel lives in neighbor space and must not be read as the
            // original triangle index (which is always non-negative).
            assert.notEqual(result.neighbor, result.triangle,
                `${label}: boundary sentinel -1 must be distinguishable from owning triangle`);
            assert.equal(adjacentTriangle(d, h), BOUNDARY);

            const ordinal = hullEdges.get(edgeKey(origin, destination));
            assert.notEqual(ordinal, undefined,
                `${label}: boundary half-edge ${h} (points ${origin}->${destination}) must lie on the convex hull`);
        } else {
            internalSlots.push(h);

            assert.equal(result.status, 'internal', `${label}: slot ${h} is an internal half-edge`);
            assert.equal(result.twin, twin, `${label}: resolver reports the raw twin slot`);
            assert.ok(Number.isInteger(twin) && twin >= 0 && twin < halfedges.length,
                `${label}: twin of internal slot ${h} is a valid slot (got ${twin})`);
            assert.equal(result.neighbor, triangleOfHalfedge(twin),
                `${label}: dual triangle is the twin slot's original triangle`);
            assert.equal(adjacentTriangle(d, h), result.neighbor);

            // Adjacency symmetry at the half-edge level.
            assert.equal(halfedges[twin], h,
                `${label}: half-edge link must be reciprocal: ${h} <-> ${twin}`);

            const neighborTriangle = triangleOfHalfedge(twin);
            assert.notEqual(owner, neighborTriangle,
                `${label}: twin ${twin} of slot ${h} must belong to a different triangle`);

            // The twin is the same geometric edge traversed in the opposite direction.
            const [twinOrigin, twinDestination] = edgeEndpoints(d, twin);
            assert.equal(twinOrigin, destination,
                `${label}: twin ${twin} must start where slot ${h} ends`);
            assert.equal(twinDestination, origin,
                `${label}: twin ${twin} must end where slot ${h} starts`);

            neighbors[owner].add(neighborTriangle);
        }
    }

    if (triangleCount > 0) {
        // Every cyclic hull edge has exactly one outer half-edge.
        assert.equal(boundarySlots.length, hull.length,
            `${label}: one boundary half-edge per convex-hull edge`);

        const matchedHullEdges = new Set();
        for (const h of boundarySlots) {
            const [a, b] = edgeEndpoints(d, h);
            const key = edgeKey(a, b);
            assert.ok(hullEdges.has(key), `${label}: boundary slot ${h} edge ${key} is a hull edge`);
            assert.ok(!matchedHullEdges.has(key),
                `${label}: hull edge ${key} is claimed by more than one boundary slot`);
            matchedHullEdges.add(key);
        }
        assert.equal(matchedHullEdges.size, hull.length,
            `${label}: every cyclic hull edge must correspond to one boundary half-edge`);
    }

    // Triangle-level dual adjacency must be symmetric.
    for (let t = 0; t < triangleCount; t++) {
        for (const neighbor of neighbors[t]) {
            assert.ok(neighbors[neighbor].has(t),
                `${label}: dual adjacency asymmetry between triangles ${t} and ${neighbor}`);
        }
    }

    // Internal slots come in reciprocal pairs; each slot is one directed dual ref.
    assert.equal(internalSlots.length % 2, 0, `${label}: internal half-edges pair up`);
    const directedDualRefs = neighbors.reduce((total, set) => total + set.size, 0);
    assert.equal(directedDualRefs, internalSlots.length,
        `${label}: one directed dual reference per internal half-edge`);

    return {triangleCount, boundarySlots, internalSlots, neighbors};
}

describe('half-edge index to original triangle index', () => {
    test('maps each slot group to its triangle via floor(h / 3)', () => {
        const d = Delaunator.from(SQUARE);

        assert.deepEqual(Array.from(d.triangles), [0, 2, 1, 0, 3, 2]);
        assert.deepEqual(Array.from(d.halfedges), [5, -1, -1, -1, -1, 0]);

        assert.deepEqual(
            Array.from({length: d.halfedges.length}, (_, h) => triangleOfHalfedge(h)),
            [0, 0, 0, 1, 1, 1]);

        for (let t = 0; t < d.triangles.length / 3; t++) {
            for (let offset = 0; offset < 3; offset++) {
                assert.equal(triangleOfHalfedge(3 * t + offset), t);
            }
        }
    });
});

describe('internal shared edges map to symmetric dual adjacency', () => {
    test('square diagonal: slots 0 and 5 are twins linking original triangles 0 and 1', () => {
        const d = Delaunator.from(SQUARE);

        // Pin the current public output for this hand-built fixture.
        assert.deepEqual(Array.from(d.halfedges), [5, -1, -1, -1, -1, 0]);

        assert.deepEqual(resolveDual(d, 0), {
            status: 'internal', h: 0, triangle: 0, twin: 5, neighbor: 1
        });
        assert.deepEqual(resolveDual(d, 5), {
            status: 'internal', h: 5, triangle: 1, twin: 0, neighbor: 0
        });

        assert.equal(adjacentTriangle(d, 0), 1);
        assert.equal(adjacentTriangle(d, 5), 0);
        assert.equal(d.halfedges[d.halfedges[0]], 0);

        // The shared edge is the diagonal between point indices 0 and 2,
        // traversed in opposite directions by the two half-edges.
        assert.deepEqual(edgeEndpoints(d, 0), [0, 2]);
        assert.deepEqual(edgeEndpoints(d, 5), [2, 0]);

        const summary = assertDualContract(d, 'square');
        assert.equal(summary.triangleCount, 2);
        assert.deepEqual([...summary.neighbors[0]], [1]);
        assert.deepEqual([...summary.neighbors[1]], [0]);
        assert.deepEqual(summary.internalSlots, [0, 5]);
    });

    test('interior point produces a symmetric dual cycle around the inserted point', () => {
        const d = Delaunator.from([[0, 0], [10, 0], [10, 10], [0, 10], [5, 5]]);
        const summary = assertDualContract(d, 'square-with-center');

        assert.equal(summary.triangleCount, 4);
        assert.equal(summary.internalSlots.length, 8);
        // Triangles 0..3 form a dual 4-cycle; each has exactly two neighbors.
        assert.deepEqual([...summary.neighbors[0]].sort((a, b) => a - b), [1, 2]);
        assert.deepEqual([...summary.neighbors[1]].sort((a, b) => a - b), [0, 3]);
        assert.deepEqual([...summary.neighbors[2]].sort((a, b) => a - b), [0, 3]);
        assert.deepEqual([...summary.neighbors[3]].sort((a, b) => a - b), [1, 2]);
    });

    test('large real-world fixture preserves reciprocal and triangle-level symmetry', () => {
        const d = Delaunator.from(ukraine);
        const summary = assertDualContract(d, 'ukraine');

        // Bound only the scale; the exact triangle count is not the contract.
        assert.ok(summary.triangleCount > 1000);
        assert.ok(summary.internalSlots.length > 0);
        assert.equal(summary.boundarySlots.length, d.hull.length);
    });
});

describe('convex-hull boundary half-edges keep the -1 sentinel and original triangle correspondence', () => {
    test('single triangle: every slot is boundary yet belongs to original triangle 0', () => {
        const d = Delaunator.from(TRIANGLE);

        assert.deepEqual(Array.from(d.triangles), [0, 2, 1]);
        assert.deepEqual(Array.from(d.halfedges), [-1, -1, -1]);
        assert.deepEqual(Array.from(d.hull), [0, 2, 1]);

        // Slot h -> cyclic hull edge ordinal for this fixture.
        const hullOrdinalBySlot = new Map([[0, 0], [1, 1], [2, 2]]);

        for (const h of [0, 1, 2]) {
            const result = resolveDual(d, h);

            assert.equal(result.status, 'boundary');
            assert.equal(result.neighbor, BOUNDARY,
                'boundary dual adjacency uses the library -1 sentinel');
            assert.equal(result.triangle, 0,
                'the boundary half-edge still corresponds to its original triangle index 0');
            assert.equal(adjacentTriangle(d, h), -1);

            const [origin, destination] = edgeEndpoints(d, h);
            const ordinal = hullEdgeOrdinals(d).get(edgeKey(origin, destination));
            assert.equal(ordinal, hullOrdinalBySlot.get(h),
                `boundary slot ${h} corresponds to hull edge ${h}`);
        }

        const summary = assertDualContract(d, 'single-triangle');
        assert.deepEqual(summary.boundarySlots, [0, 1, 2]);
        assert.deepEqual(summary.internalSlots, []);
    });

    test('square: each hull edge maps to exactly one boundary slot and its owning triangle', () => {
        const d = Delaunator.from(SQUARE);
        const ordinals = hullEdgeOrdinals(d);

        // Cyclic hull edges of hull [0, 3, 2, 1]:
        //   ordinal 0: points 0-3 (slot h=3, owned by triangle 1)
        //   ordinal 1: points 3-2 (slot h=4, owned by triangle 1)
        //   ordinal 2: points 2-1 (slot h=1, owned by triangle 0)
        //   ordinal 3: points 1-0 (slot h=2, owned by triangle 0)
        const expectedByHullOrdinal = new Map([
            [0, {slot: 3, triangle: 1}],
            [1, {slot: 4, triangle: 1}],
            [2, {slot: 1, triangle: 0}],
            [3, {slot: 2, triangle: 0}]
        ]);

        const slotByHullOrdinal = new Map();
        for (let h = 0; h < d.halfedges.length; h++) {
            if (d.halfedges[h] !== BOUNDARY) continue;
            const [a, b] = edgeEndpoints(d, h);
            slotByHullOrdinal.set(ordinals.get(edgeKey(a, b)), h);
        }

        assert.equal(slotByHullOrdinal.size, d.hull.length);

        for (const [ordinal, expected] of expectedByHullOrdinal) {
            const h = slotByHullOrdinal.get(ordinal);
            assert.equal(h, expected.slot, `hull edge ordinal ${ordinal} has boundary slot ${expected.slot}`);
            assert.equal(triangleOfHalfedge(h), expected.triangle,
                `hull edge ordinal ${ordinal} corresponds to original triangle ${expected.triangle}`);

            const result = resolveDual(d, h);
            assert.equal(result.status, 'boundary');
            assert.equal(result.neighbor, -1);
            assert.equal(result.triangle, expected.triangle);
        }

        // Internal slots must never be reported as the boundary sentinel.
        for (const h of [0, 5]) {
            const result = resolveDual(d, h);
            assert.equal(result.status, 'internal');
            assert.notEqual(result.neighbor, BOUNDARY);
        }

        assertDualContract(d, 'square-boundary');
    });
});

describe('degenerate and tiny meshes', () => {
    const emptyCases = [
        ['no points', []],
        ['single point', [[0, 0]]],
        ['two points', [[0, 0], [1, 1]]],
        ['all identical points', [[2, 2], [2, 2], [2, 2]]],
        ['collinear horizontal', [[0, 0], [1, 0], [3, 0], [2, 0]]],
        ['collinear vertical', [[5, 0], [5, 3], [5, 1], [5, 2]]]
    ];

    for (const [label, points] of emptyCases) {
        test(`no half-edge space for ${label} (all indices out of range)`, () => {
            const d = Delaunator.from(points);

            assert.equal(d.triangles.length, 0);
            assert.equal(d.halfedges.length, 0);

            for (const h of [0, 1, 2, -1, -100, 99]) {
                // Public typed-array convention: reads outside the array return
                // undefined rather than throwing.
                assert.equal(d.halfedges[h], undefined, `raw read of slot ${h}`);
                assert.equal(resolveDual(d, h).status, 'out-of-range', `resolve slot ${h}`);
                assert.equal(adjacentTriangle(d, h), undefined);
            }
        });
    }

    test('minimal non-degenerate mesh (one triangle) passes the full contract', () => {
        const summary = assertDualContract(Delaunator.from(TRIANGLE), 'minimal-triangle');
        assert.equal(summary.triangleCount, 1);
        assert.equal(summary.boundarySlots.length, 3);
        assert.equal(summary.internalSlots.length, 0);
    });

    test('near-coincident sliver mesh keeps symmetry and hull correspondence', () => {
        const d = Delaunator.from(SLIVER);
        const summary = assertDualContract(d, 'near-coincident-sliver');

        assert.ok(summary.triangleCount >= 2, 'the sliver input still produces a small mesh');
        assert.ok(summary.internalSlots.length >= 2, 'sliver mesh contains shared internal edges');
        assert.equal(summary.boundarySlots.length, d.hull.length);
    });

    test('extreme coordinate scales and thin triangles pass the contract', () => {
        assertDualContract(Delaunator.from([[0, 0], [1, 0], [0, 1e-12]]), 'skinny-triangle');
        assertDualContract(
            Delaunator.from([[0, 0], [1e-9, 0], [0, 1e-9], [1e-9, 1e-9], [5e-10, 5e-10]]),
            'tiny-scale');
        assertDualContract(
            Delaunator.from([[0, 0], [1e9, 0], [0, 1e9], [1e9, 1e9], [5e8, 5e8]]),
            'large-scale');
    });

    test('reproducible generated clouds of varied size and shape pass the contract', () => {
        for (let seed = 1; seed <= 24; seed++) {
            const d = Delaunator.from(randomCloud(seed));
            assertDualContract(d, `generated-cloud-seed-${seed}`);
        }
    });
});

describe('out-of-range half-edge indices', () => {
    const invalidIndices = [
        -1, -2, -100, 1.5, -0.25, NaN, Infinity, -Infinity,
        6, 7, 100, Number.MAX_SAFE_INTEGER, 2 ** 32
    ];

    test('populated mesh: invalid slots return the out-of-range convention without throwing', () => {
        const d = Delaunator.from(SQUARE); // halfedges.length === 6

        for (const h of invalidIndices) {
            assert.equal(d.halfedges[h], undefined, `public array read for h=${String(h)}`);
            assert.equal(resolveDual(d, h).status, 'out-of-range', `resolver for h=${String(h)}`);
            assert.equal(adjacentTriangle(d, h), undefined, `adjacentTriangle for h=${String(h)}`);
        }

        // The first index past the end and the last valid index bracket the range.
        assert.equal(d.halfedges[d.halfedges.length], undefined);
        assert.equal(resolveDual(d, d.halfedges.length).status, 'out-of-range');
        assert.equal(d.halfedges[d.halfedges.length - 1], 0); // square slot 5 is twin of 0
        assert.equal(resolveDual(d, d.halfedges.length - 1).status, 'internal');
    });

    test('empty mesh: index 0 and every other index are out of range', () => {
        const d = Delaunator.from([[0, 0], [1, 0], [3, 0], [2, 0]]);
        assert.equal(d.halfedges.length, 0);

        for (const h of [0, 1, 2, ...invalidIndices]) {
            assert.equal(d.halfedges[h], undefined);
            assert.equal(resolveDual(d, h).status, 'out-of-range');
            assert.equal(adjacentTriangle(d, h), undefined);
        }
    });

    test('the -1 stored sentinel is not the same as -1 used as a slot key', () => {
        const d = Delaunator.from(SQUARE);

        // Negative slot keys never address a typed-array element.
        assert.equal(d.halfedges[-1], undefined);
        assert.equal(resolveDual(d, -1).status, 'out-of-range');
        assert.equal(adjacentTriangle(d, -1), undefined);

        // But -1 stored IN a real slot is precisely the boundary marker.
        const boundarySlot = 1; // square half-edge h=1 is on the hull
        assert.equal(d.halfedges[boundarySlot], BOUNDARY);
        const result = resolveDual(d, boundarySlot);
        assert.equal(result.status, 'boundary');
        assert.equal(result.neighbor, BOUNDARY);
        assert.equal(result.triangle, 0);
    });

    test('resolver treats non-integer or non-number slot arguments as out of range', () => {
        const d = Delaunator.from(SQUARE);

        for (const h of [1.5, '5', null, undefined, {}]) {
            assert.equal(resolveDual(d, h).status, 'out-of-range', `h=${String(h)}`);
            assert.equal(adjacentTriangle(d, h), undefined);
        }

        // Canonical integer slots still resolve normally.
        assert.equal(resolveDual(d, 5).status, 'internal');
        assert.equal(resolveDual(d, 1).status, 'boundary');
    });
});
