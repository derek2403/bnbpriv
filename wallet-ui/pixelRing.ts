// Coordinates are in grid cells. Recharts scales the resulting paths as one ring.
export const radius = 38;
const inner = radius * (60 / 95);
const turn = Math.PI * 2;

type Segment = { start: number; share: number };

export function pixelPaths(slices: Segment[]) {
  const paths = slices.map(() => "");
  if (!slices.length) return paths;

  // Classify cell centers clockwise from noon. Every ring cell belongs to a
  // slice, so neighbors meet edge to edge with no divider. Combine each run
  // into a single rectangle so each slice is one hit target, with no seams
  // between cells.
  for (let y = -radius; y < radius; y++) {
    let previous = -1;
    let left = -radius;
    for (let x = -radius; x <= radius; x++) {
      const r = Math.hypot(x + 0.5, y + 0.5);
      let index = -1;
      if (r >= inner && r < radius) {
        const angle = (Math.atan2(x + 0.5, -y - 0.5) + turn) % turn;
        index = slices.findIndex((s) => angle < (s.start + s.share) * turn);
        // Rounding can leave the last slice a hair short of a full turn.
        if (index < 0) index = slices.length - 1;
      }
      if (index === previous) continue;
      if (previous >= 0) paths[previous] += `M${left} ${y}H${x}v1H${left}Z`;
      previous = index;
      left = x;
    }
  }
  return paths;
}
