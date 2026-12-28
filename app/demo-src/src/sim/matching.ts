/** Fixed-part matching. Infinity denotes a forbidden pair; rows and columns are stable. */
export type CostMatrix = ReadonlyArray<ReadonlyArray<number>>;
export type Match = { readonly row: number; readonly column: number; readonly cost: number };

function matrixShape(costs: CostMatrix): { rows: number; columns: number; max: number } {
  const rows = costs.length;
  const columns = costs[0]?.length ?? 0;
  let max = 0;
  for (const row of costs) {
    if (row.length !== columns) throw new RangeError('Assignment costs must be rectangular');
    for (const cost of row) {
      if (cost === Infinity) continue;
      if (!Number.isSafeInteger(cost) || cost < 0) throw new RangeError('Assignment cost must be non-negative integer or Infinity');
      max = Math.max(max, cost);
    }
  }
  return { rows, columns, max };
}

/** The next row takes its cheapest still-free column, ties by column position. */
export function greedyMatch(costs: CostMatrix): Match[] {
  const { columns } = matrixShape(costs);
  const taken = new Uint8Array(columns);
  const matches: Match[] = [];
  for (const [row, costsTo] of costs.entries()) {
    let best = -1;
    let min = Infinity;
    for (let column = 0; column < columns; column++) {
      if (!taken[column] && costsTo[column] < min) {
        best = column;
        min = costsTo[column];
      }
    }
    if (best >= 0) {
      taken[best] = 1;
      matches.push({ row, column: best, cost: min });
    }
  }
  return matches;
}

/**
 * Rectangular Hungarian algorithm (shortest augmenting paths).
 * Maximize the number of real pairs, then minimize their total cost. A private
 * dummy per row lets it remain unmatched at a penalty above any possible sum of
 * real pairs. Forbidden pairs are never relaxed. Ties use fixed row/column order.
 */
export function hungarianMatch(costs: CostMatrix): Match[] {
  const { rows, columns, max } = matrixShape(costs);
  if (!rows || !columns) return [];
  const dummy = (rows + 1) * (max + 1);
  if (!Number.isSafeInteger((rows + 1) * dummy)) throw new RangeError('Assignment cost exceeds integer precision');
  const width = columns + rows;
  const rowPotential = new Float64Array(rows + 1);
  const columnPotential = new Float64Array(width + 1);
  const matchedRow = new Int32Array(width + 1);
  const predecessor = new Int32Array(width + 1);

  for (let row = 1; row <= rows; row++) {
    matchedRow[0] = row;
    let column = 0;
    const slack = new Float64Array(width + 1).fill(Infinity);
    const used = new Uint8Array(width + 1);
    do {
      used[column] = 1;
      const active = matchedRow[column];
      let next = -1;
      let delta = Infinity;
      for (let j = 1; j <= width; j++) {
        if (used[j]) continue;
        const cost = j <= columns ? costs[active - 1][j - 1] : j === columns + active ? dummy : Infinity;
        const reduced = cost - rowPotential[active] - columnPotential[j];
        if (reduced < slack[j]) {
          slack[j] = reduced;
          predecessor[j] = column;
        }
        if (slack[j] < delta) {
          delta = slack[j];
          next = j;
        }
      }
      if (next < 0) throw new Error('No assignment augmenting path');
      for (let j = 0; j <= width; j++) {
        if (used[j]) {
          rowPotential[matchedRow[j]] += delta;
          columnPotential[j] -= delta;
        } else {
          slack[j] -= delta;
        }
      }
      column = next;
    } while (matchedRow[column] !== 0);

    do {
      const prior = predecessor[column];
      matchedRow[column] = matchedRow[prior];
      column = prior;
    } while (column !== 0);
  }

  const result: Match[] = [];
  for (let j = 1; j <= columns; j++) {
    const row = matchedRow[j] - 1;
    if (row >= 0) result.push({ row, column: j - 1, cost: costs[row][j - 1] });
  }
  return result.sort((a, b) => a.row - b.row);
}

type StockQuote = { readonly units: number; readonly cost: number };
export type Coverage = { readonly missingUnits: number; readonly cost: number; readonly trips: number };

/** Maximize useful units, then minimize total cost of distinct visits for a line. */
export function estimateCoverage(need: number, stock: readonly StockQuote[]): Coverage {
  const scores = new Array<{ cost: number; trips: number } | undefined>(need + 1);
  scores[0] = { cost: 0, trips: 0 };
  for (const { units, cost } of stock) {
    // Decreasing coverage prevents counting the same pallet more than once.
    for (let had = need - 1; had >= 0; had--) {
      const prior = scores[had];
      if (!prior) continue;
      const covered = Math.min(need, had + units);
      const next = { cost: prior.cost + cost, trips: prior.trips + 1 };
      const current = scores[covered];
      if (!current || next.cost < current.cost || (next.cost === current.cost && next.trips < current.trips)) scores[covered] = next;
    }
  }
  for (let had = need; had >= 0; had--) {
    if (scores[had]) return { missingUnits: need - had, ...scores[had]! };
  }
  return { missingUnits: need, cost: 0, trips: 0 };
}
