// Counts what a piece of work costs D1: queries sent, rows read and rows written, from the `meta`
// D1 itself returns. For the resource budget tests (workers/*/tests/budget.test.ts), which fail
// when a hot path starts costing more.
interface D1Cost {
  /** Round trips: a batch is one. */
  trips: number;
  rowsRead: number;
  /** Each index a write touches counts as a row too, as D1 bills it. */
  rowsWritten: number;
}

interface MeteredStatement extends D1PreparedStatement {
  [INNER]: D1PreparedStatement;
}

const INNER = Symbol('inner statement');

/** `db` with every query counted into `cost`. Pass it wherever the code under test takes a DB. */
function meterD1(db: D1Database): { db: D1Database; cost: D1Cost } {
  const cost: D1Cost = { trips: 0, rowsRead: 0, rowsWritten: 0 };
  const count = <T>(result: D1Result<T>): D1Result<T> => {
    cost.rowsRead += result.meta.rows_read;
    cost.rowsWritten += result.meta.rows_written;
    return result;
  };
  const statement = (inner: D1PreparedStatement): D1PreparedStatement =>
    ({
      [INNER]: inner,
      bind: (...values: unknown[]) => statement(inner.bind(...values)),
      run: async () => {
        cost.trips++;
        return count(await inner.run());
      },
      all: async () => {
        cost.trips++;
        return count(await inner.all());
      },
      // first() returns no meta, so it is read through all(): the same statement, the same cost.
      first: async (column?: string) => {
        cost.trips++;
        const row = count(await inner.all<Record<string, unknown>>()).results[0] ?? null;
        return column === undefined || row === null ? row : (row[column] ?? null);
      },
      raw: (() => {
        throw new Error('raw() returns no meta, so it cannot be metered');
      }) as unknown as D1PreparedStatement['raw'],
    }) as MeteredStatement;
  const metered = {
    prepare: (sql: string) => statement(db.prepare(sql)),
    batch: async <T>(statements: D1PreparedStatement[]) => {
      cost.trips++;
      const results = await db.batch<T>(statements.map((s) => (s as MeteredStatement)[INNER] ?? s));
      return results.map(count);
    },
    exec: (sql: string) => db.exec(sql),
    dump: () => db.dump(),
    withSession: (constraint?: string) => db.withSession(constraint),
  };
  return { db: metered as unknown as D1Database, cost };
}

/**
 * What went over its budget, as text ("rowsRead 516 > 20"). Empty when all of it is within:
 * `expect(overBudget(cost, { … })).toEqual([])`. The numbers in the tests are what the path costs
 * now plus a little room, so raise one only when the extra cost is meant.
 */
export function overBudget(cost: D1Cost, budget: D1Cost): string[] {
  return (Object.keys(budget) as (keyof D1Cost)[])
    .filter((key) => cost[key] > budget[key])
    .map((key) => `${key} ${cost[key]} > ${budget[key]}`);
}

/** What `work` costs D1. */
export async function costOf(
  db: D1Database,
  work: (db: D1Database) => Promise<unknown>,
): Promise<D1Cost> {
  const meter = meterD1(db);
  await work(meter.db);
  return { ...meter.cost };
}
