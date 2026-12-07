import assert from "node:assert/strict";
import { test } from "node:test";
import {
  commitOrthogonalClick, dragOrthogonalSegment, finishOrthogonalWire, nearestSegment,
  orthogonalPath, previewOrthogonal, routeOrthogonal, segmentAxis, segmentsOf, simplifyOrthogonal,
  type Pt, type WireSegment,
} from "../src/wire-route.ts";

function assertAllOrthogonal(pts: readonly Pt[]): void {
  assert.ok(pts.length >= 2, "route must have at least 2 points");
  for (let i = 0; i < pts.length - 1; i++) {
    const dx = Math.abs(pts[i + 1].x - pts[i].x);
    const dy = Math.abs(pts[i + 1].y - pts[i].y);
    assert.ok(dx < 0.05 || dy < 0.05, `segment ${i} (${pts[i].x},${pts[i].y})->(${pts[i + 1].x},${pts[i + 1].y}) is not 90°`);
  }
}

test("routeOrthogonal produces strictly 90-degree paths and routes around board obstacles", () => {
  const board = { x: 20, y: 20, w: 120, h: 200 };
  // Left pin (3V3) to right side OLED pin — must go around top/bottom of board, not through middle
  const pts = routeOrthogonal(
    { x: 20, y: 40 },
    { x: 200, y: 40 },
    { x: -1, y: 0 },
    { x: 0, y: -1 },
    { obstacles: [board] },
  );
  assertAllOrthogonal(pts);
  assert.deepEqual(pts[0], { x: 20, y: 40 });
  assert.deepEqual(pts[pts.length - 1], { x: 200, y: 40 });
  // Ensure no interior segment crosses y=40 inside board x=[22..138]
  for (let i = 0; i < pts.length - 1; i++) {
    const p1 = pts[i], p2 = pts[i + 1];
    if (Math.abs(p1.y - p2.y) < 0.1 && p1.y > 22 && p1.y < 218) {
      const minX = Math.min(p1.x, p2.x);
      const maxX = Math.max(p1.x, p2.x);
      assert.ok(maxX <= 22 || minX >= 138, `horizontal segment at y=${p1.y} crossed board body [${minX}..${maxX}]`);
    }
  }
});

test("routeOrthogonal spreads parallel wires with laneOffset", () => {
  const a = { x: 120, y: 60 };
  const b = { x: 240, y: 140 };
  const p0 = routeOrthogonal(a, b, { x: 1, y: 0 }, { x: -1, y: 0 }, { laneOffset: 0 });
  const p1 = routeOrthogonal(a, b, { x: 1, y: 0 }, { x: -1, y: 0 }, { laneOffset: 12 });
  assertAllOrthogonal(p0);
  assertAllOrthogonal(p1);
  assert.notDeepEqual(p0, p1);
});

test("interactive 90-degree wiring preview, click commit, flip, and finish", () => {
  const a = { x: 100, y: 100 };
  const outA = { x: 1, y: 0 };

  const prevDefault = previewOrthogonal(a, outA, [], { x: 180, y: 160 }, false);
  assertAllOrthogonal(prevDefault);
  assert.deepEqual(prevDefault, [{ x: 100, y: 100 }, { x: 180, y: 100 }, { x: 180, y: 160 }]);

  const prevFlipped = previewOrthogonal(a, outA, [], { x: 180, y: 160 }, true);
  assertAllOrthogonal(prevFlipped);
  assert.deepEqual(prevFlipped, [{ x: 100, y: 100 }, { x: 100, y: 160 }, { x: 180, y: 160 }]);

  const via1 = commitOrthogonalClick(a, outA, [], { x: 180, y: 160 }, false);
  assert.deepEqual(via1, [{ x: 180, y: 100 }, { x: 180, y: 160 }]);

  const finalVia = finishOrthogonalWire(a, outA, via1, { x: 240, y: 200 }, false);
  assert.ok(finalVia && finalVia.length >= 2);
  assertAllOrthogonal([a, ...finalVia, { x: 240, y: 200 }]);
});

test("dragOrthogonalSegment slides interior and pin-adjacent segments while keeping pins fixed", () => {
  const pts: Pt[] = [
    { x: 0, y: 0 },
    { x: 60, y: 0 },
    { x: 60, y: 80 },
    { x: 120, y: 80 },
  ];
  assert.equal(segmentAxis(pts, 1), "v");
  assert.equal(nearestSegment(pts, { x: 61, y: 40 }), 1);

  // Slide middle vertical segment from x=60 to x=90
  const viaMoved = dragOrthogonalSegment(pts, 1, 90);
  assert.deepEqual(viaMoved, [{ x: 90, y: 0 }, { x: 90, y: 80 }]);
  assertAllOrthogonal([pts[0], ...viaMoved!, pts[pts.length - 1]]);

  // Slide first horizontal segment (adjacent to start pin) from y=0 to y=30
  const viaEdge = dragOrthogonalSegment(pts, 0, 30);
  assert.ok(viaEdge);
  const fullEdge = [pts[0], ...viaEdge, pts[pts.length - 1]];
  assertAllOrthogonal(fullEdge);
  assert.deepEqual(fullEdge[0], { x: 0, y: 0 });
  assert.deepEqual(fullEdge[fullEdge.length - 1], { x: 120, y: 80 });
});

test("simplifyOrthogonal and orthogonalPath produce clean rounded SVG paths", () => {
  const clean = simplifyOrthogonal([
    { x: 0, y: 0 },
    { x: 50, y: 0 },
    { x: 100, y: 0 },
    { x: 100, y: 50 },
    { x: 100, y: 50 },
    { x: 100, y: 100 },
  ]);
  assert.deepEqual(clean, [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }]);
  const d = orthogonalPath(clean, 4);
  assert.match(d, /^M0 0L96\.0 0\.0Q100 0 100\.0 4\.0L100 100$/);
});

function assertNoParallelOverlap(routes: readonly (readonly Pt[])[]): void {
  const byWire = routes.map((r) => segmentsOf(r));
  for (let i = 0; i < byWire.length; i++) {
    for (let j = i + 1; j < byWire.length; j++) {
      for (const a of byWire[i]) {
        for (const b of byWire[j]) {
          if (a.axis !== b.axis) continue;
          const gap = Math.abs(a.pos - b.pos);
          const ov = Math.min(a.to, b.to) - Math.max(a.from, b.from);
          assert.ok(
            gap >= 5 || ov <= 2,
            `wires ${i} and ${j} overlap in parallel (${a.axis} at ${a.pos} vs ${b.pos}, overlap=${ov.toFixed(1)}px)`,
          );
        }
      }
    }
  }
}

test("routeOrthogonal with occupied segments separates parallel bus wires around obstacles", () => {
  const board = { x: -250, y: 40, w: 110, h: 276 };
  const amp = { x: 480, y: 360, w: 90, h: 122 };
  const obstacles = [board, amp];
  const occupied: WireSegment[] = [];
  const routes: Pt[][] = [];

  // 5 parallel wires leaving the left side of ESP32-S3 going around the top to a breadboard on the right
  const pairs: [Pt, Pt, Pt, Pt][] = [
    [{ x: -240, y: 70 }, { x: 175, y: 55 }, { x: -1, y: 0 }, { x: 0, y: -1 }],
    [{ x: -240, y: 100 }, { x: 185, y: 85 }, { x: -1, y: 0 }, { x: 0, y: -1 }],
    [{ x: -240, y: 110 }, { x: 195, y: 85 }, { x: -1, y: 0 }, { x: 0, y: -1 }],
    [{ x: -240, y: 120 }, { x: 205, y: 85 }, { x: -1, y: 0 }, { x: 0, y: -1 }],
    // Plus 3 parallel wires from the bottom pins of MAX98357A up to breadboard columns
    [{ x: 495, y: 474 }, { x: 205, y: 220 }, { x: 0, y: 1 }, { x: 0, y: 1 }],
    [{ x: 505, y: 474 }, { x: 215, y: 220 }, { x: 0, y: 1 }, { x: 0, y: 1 }],
    [{ x: 515, y: 474 }, { x: 225, y: 220 }, { x: 0, y: 1 }, { x: 0, y: 1 }],
  ];

  for (const [a, b, outA, outB] of pairs) {
    const pts = routeOrthogonal(a, b, outA, outB, { obstacles, occupied });
    assertAllOrthogonal(pts);
    routes.push(pts);
    occupied.push(...segmentsOf(pts));
  }
  assertNoParallelOverlap(routes);
});
