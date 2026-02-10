// Universe edges (V0): build lightweight line segments for "graph" visualization.

export type UniverseEdgesBuildInput = {
  mode: "topk" | "threshold";
  // Node positions: length = nodeCount * 3
  positions: Float32Array;
  // Optional group ids per node (used to restrict edges within the same group).
  groups?: Uint32Array;
  // When true (default), only connect nodes within the same group id.
  sameGroupOnly?: boolean;
  // For each node, connect to up to K nearest neighbors found in nearby spatial buckets.
  topK?: number;
  // Threshold distance (world units). Used when mode="threshold".
  distance?: number;
  // Hard cap for total edges.
  maxEdges: number;
  // Spatial hashing cell size (world units).
  cellSize?: number;
};

export type UniverseEdgesBuildResult = {
  // Line segments positions: length = edgeCount * 2 * 3
  positions: Float32Array;
  edgeCount: number;
};

function clamp(n: number, a: number, b: number) {
  return Math.max(a, Math.min(b, n));
}

type BestK = { j: number; d2: number };

function insertBest(best: BestK[], k: number, j: number, d2: number) {
  // Keep `best` sorted by d2 ascending, at most k items.
  let pos = best.length;
  for (let t = 0; t < best.length; t++) {
    if (d2 < best[t].d2) {
      pos = t;
      break;
    }
  }
  if (pos >= k) return;
  best.splice(pos, 0, { j, d2 });
  if (best.length > k) best.length = k;
}

export function buildEdgesSegments(input: UniverseEdgesBuildInput): UniverseEdgesBuildResult {
  const positions = input.positions;
  const nodeCount = Math.floor(positions.length / 3);
  const maxEdges = clamp(Math.floor(input.maxEdges), 0, 400_000);
  const mode = input.mode === "threshold" ? "threshold" : "topk";
  const topK = clamp(Math.floor(input.topK ?? 0), 0, 32);
  const dist = clamp(Number(input.distance ?? 0), 0, 2000);
  const cellSize = clamp(Number(input.cellSize) || (dist > 0 ? dist : 55), 5, 600);
  const sameGroupOnly = input.sameGroupOnly !== false;
  const groups = sameGroupOnly && input.groups && input.groups.length >= nodeCount ? input.groups : null;

  if (nodeCount <= 1 || maxEdges <= 0) {
    return { positions: new Float32Array(0), edgeCount: 0 };
  }
  if (mode === "topk" && topK <= 0) {
    return { positions: new Float32Array(0), edgeCount: 0 };
  }
  if (mode === "threshold" && dist <= 0) {
    return { positions: new Float32Array(0), edgeCount: 0 };
  }

  // Spatial hashing buckets.
  const buckets = new Map<string, number[]>();
  const cellOf = (x: number) => Math.floor(x / cellSize);
  for (let i = 0; i < nodeCount; i++) {
    const x = positions[i * 3 + 0];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    const cx = cellOf(x);
    const cy = cellOf(y);
    const cz = cellOf(z);
    const key = `${cx},${cy},${cz}`;
    const arr = buckets.get(key);
    if (arr) arr.push(i);
    else buckets.set(key, [i]);
  }

  const aIdx = new Uint32Array(maxEdges);
  const bIdx = new Uint32Array(maxEdges);
  let edgeCount = 0;

  if (mode === "topk") {
    const seen = new Set<string>();
    for (let i = 0; i < nodeCount; i++) {
      if (edgeCount >= maxEdges) break;
      const x0 = positions[i * 3 + 0];
      const y0 = positions[i * 3 + 1];
      const z0 = positions[i * 3 + 2];
      const cx0 = cellOf(x0);
      const cy0 = cellOf(y0);
      const cz0 = cellOf(z0);
      const gi = groups ? groups[i] : 0;

      const best: BestK[] = [];

      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            const key = `${cx0 + dx},${cy0 + dy},${cz0 + dz}`;
            const arr = buckets.get(key);
            if (!arr) continue;
            for (let t = 0; t < arr.length; t++) {
              const j = arr[t];
              if (j === i) continue;
              if (groups && groups[j] !== gi) continue;

              const x1 = positions[j * 3 + 0];
              const y1 = positions[j * 3 + 1];
              const z1 = positions[j * 3 + 2];
              const dx1 = x1 - x0;
              const dy1 = y1 - y0;
              const dz1 = z1 - z0;
              const d2 = dx1 * dx1 + dy1 * dy1 + dz1 * dz1;
              insertBest(best, topK, j, d2);
            }
          }
        }
      }

      for (let bi = 0; bi < best.length; bi++) {
        if (edgeCount >= maxEdges) break;
        const j = best[bi].j;
        let a = i;
        let b = j;
        if (a > b) {
          const tmp = a;
          a = b;
          b = tmp;
        }
        const key = `${a}|${b}`;
        if (seen.has(key)) continue;
        seen.add(key);
        aIdx[edgeCount] = a;
        bIdx[edgeCount] = b;
        edgeCount++;
      }
    }
  } else {
    const dist2 = dist * dist;
    const r = Math.max(1, Math.ceil(dist / cellSize));
    outer: for (let i = 0; i < nodeCount; i++) {
      if (edgeCount >= maxEdges) break;
      const x0 = positions[i * 3 + 0];
      const y0 = positions[i * 3 + 1];
      const z0 = positions[i * 3 + 2];
      const cx0 = cellOf(x0);
      const cy0 = cellOf(y0);
      const cz0 = cellOf(z0);
      const gi = groups ? groups[i] : 0;

      for (let dx = -r; dx <= r; dx++) {
        for (let dy = -r; dy <= r; dy++) {
          for (let dz = -r; dz <= r; dz++) {
            const key = `${cx0 + dx},${cy0 + dy},${cz0 + dz}`;
            const arr = buckets.get(key);
            if (!arr) continue;
            for (let t = 0; t < arr.length; t++) {
              const j = arr[t];
              if (j <= i) continue;
              if (groups && groups[j] !== gi) continue;

              const x1 = positions[j * 3 + 0];
              const y1 = positions[j * 3 + 1];
              const z1 = positions[j * 3 + 2];
              const dx1 = x1 - x0;
              const dy1 = y1 - y0;
              const dz1 = z1 - z0;
              const d2 = dx1 * dx1 + dy1 * dy1 + dz1 * dz1;
              if (d2 > dist2) continue;
              aIdx[edgeCount] = i;
              bIdx[edgeCount] = j;
              edgeCount++;
              if (edgeCount >= maxEdges) break outer;
            }
          }
        }
      }
    }
  }

  const seg = new Float32Array(edgeCount * 6);
  for (let e = 0; e < edgeCount; e++) {
    const a = aIdx[e];
    const b = bIdx[e];
    seg[e * 6 + 0] = positions[a * 3 + 0];
    seg[e * 6 + 1] = positions[a * 3 + 1];
    seg[e * 6 + 2] = positions[a * 3 + 2];
    seg[e * 6 + 3] = positions[b * 3 + 0];
    seg[e * 6 + 4] = positions[b * 3 + 1];
    seg[e * 6 + 5] = positions[b * 3 + 2];
  }

  return { positions: seg, edgeCount };
}
