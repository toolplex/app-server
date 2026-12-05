// A query's whole result from Postgres, a batch at a time, for
// `analytics.results.stream` (see ./results.ts).
//
//   BEGIN
//   SET LOCAL transaction_read_only = on
//   SET LOCAL statement_timeout = <ms>
//   DECLARE … NO SCROLL CURSOR FOR <the query>
//   FETCH 5000 … until no rows come back
//   ROLLBACK, always, whatever happened
//
// One connection from the pool for the length of the result, inside one
// read-only transaction: every row comes from the same snapshot of the data,
// and nothing the query does can be kept. Nothing is read ahead: the next
// batch is fetched when the one before it has been written.
//
// The cursor is declared by the extended protocol, which runs one statement
// whatever the text says, and the text is checked to be one SELECT before
// that. The connection is closed afterwards, never handed back to the pool:
// what a query can leave on a connection outside its transaction (an
// advisory lock taken with pg_advisory_lock, for one) goes with it.
//
// The pool is whatever the server already has (node-postgres's Pool, or
// anything with the same `connect()`/`query()`/`release()`): this package
// does not depend on a Postgres client.
//
// Values come over as Postgres writes them as text and are turned into what
// a file can hold exactly: whole numbers that fit stay numbers, the rest is
// handed on as text with the column's type, so no date moves by the
// server's own time zone and no figure loses a digit on the way.

import { stripComments, validateResultSql } from "../files/sqlGuard.js";
import type { ResultBatch, ResultColumn, ResultStream } from "./lookups.js";

/** A column as node-postgres describes it. */
export interface PgLikeField {
  name: string;
  dataTypeID: number;
  dataTypeModifier?: number;
}

export interface PgLikeQueryConfig {
  text: string;
  values?: unknown[];
  /** node-postgres 8.11 and later: send the query by the extended protocol, which runs one statement and no more. */
  queryMode?: "extended";
  rowMode?: "array";
  types?: { getTypeParser: (oid: number, format?: string) => (value: string) => unknown };
}

/** One connection: node-postgres's PoolClient, or anything shaped like it. */
export interface PgLikeClient {
  query(query: string | PgLikeQueryConfig): Promise<{ rows: unknown[]; fields?: PgLikeField[] }>;
  /** `true` (or an error) destroys the connection instead of returning it to the pool. */
  release(destroy?: boolean | Error): void;
}

export interface PgLikePool {
  connect(): Promise<PgLikeClient>;
}

const CURSOR = "toolplex_result";
const DEFAULT_BATCH_ROWS = 5000;
/** Every value as the text Postgres sends: nothing is parsed on the way in. */
const AS_TEXT = { getTypeParser: () => (value: string) => value };

/**
 * Postgres types by OID, and how each is held: the DuckDB type it becomes,
 * and how its text is read. A type not listed has no declared type: it is
 * kept as text, and a column of plain numbers then becomes numbers by the
 * same rule as any other text (see results.ts).
 */
const PG_TYPES: Record<number, { duck: string; read?: "bool" | "int" | "int8" | "float" | "dated" }> = {
  16: { duck: "BOOLEAN", read: "bool" },
  20: { duck: "BIGINT", read: "int8" },
  21: { duck: "SMALLINT", read: "int" },
  23: { duck: "INTEGER", read: "int" },
  26: { duck: "BIGINT", read: "int" }, // oid
  700: { duck: "FLOAT", read: "float" },
  701: { duck: "DOUBLE", read: "float" },
  1082: { duck: "DATE", read: "dated" },
  1083: { duck: "TIME" },
  1114: { duck: "TIMESTAMP", read: "dated" },
  1184: { duck: "TIMESTAMP WITH TIME ZONE", read: "dated" },
  18: { duck: "VARCHAR" }, // "char"
  19: { duck: "VARCHAR" }, // name
  25: { duck: "VARCHAR" }, // text
  1042: { duck: "VARCHAR" }, // char(n)
  1043: { duck: "VARCHAR" }, // varchar
  2950: { duck: "VARCHAR" }, // uuid
  114: { duck: "VARCHAR" }, // json, as its text
  3802: { duck: "VARCHAR" }, // jsonb, as its text
};
const NUMERIC = 1700;

/** The DuckDB type of a Postgres column, or undefined when it is kept as text and decided by its values. */
export function duckTypeOfPg(oid: number, modifier?: number): string | undefined {
  if (oid === NUMERIC) {
    // numeric(p, s) is held as DECIMAL(p, s) when DuckDB can (p ≤ 38). A bare
    // numeric has no fixed scale: it is text, and plain figures become numbers.
    if (typeof modifier !== "number" || modifier < 4) return undefined;
    const precision = ((modifier - 4) >> 16) & 0xffff;
    const scale = (modifier - 4) & 0xffff;
    return precision >= 1 && precision <= 38 && scale <= precision ? `DECIMAL(${precision},${scale})` : undefined;
  }
  return PG_TYPES[oid]?.duck;
}

/**
 * A date before the year 1 as Postgres writes it ("0044-03-15 BC") in the
 * form DuckDB reads (the year before 1 is 0): DuckDB would read the first as
 * the year 44 of our era, without a word.
 */
function bcToSigned(text: string): string {
  const m = /^(\d+)(.*) BC$/.exec(text);
  if (!m) return text;
  const year = Number(m[1]) - 1;
  return `-${String(year).padStart(4, "0")}${m[2]}`;
}

function readValue(text: unknown, read: (typeof PG_TYPES)[number]["read"]): unknown {
  if (text === null || text === undefined) return null;
  const s = String(text);
  switch (read) {
    case "bool":
      return s === "t" ? true : s === "f" ? false : s;
    case "int":
      return Number(s);
    case "int8": {
      const n = Number(s);
      return Number.isSafeInteger(n) ? n : s;
    }
    case "float": {
      const n = Number(s);
      // NaN and Infinity have no JSON number; their text reads as the same value.
      return Number.isFinite(n) ? n : s;
    }
    case "dated":
      return s.endsWith(" BC") ? bcToSigned(s) : s;
    default:
      return s;
  }
}

/** Column names made unique (case does not tell two apart in DuckDB): `id`, `id_2`. */
function uniqueNames(fields: PgLikeField[]): string[] {
  const used = new Set<string>();
  return fields.map((f, i) => {
    const base = String(f.name ?? "").trim() || `column${i + 1}`;
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}_${n}`;
    used.add(name.toLowerCase());
    return name;
  });
}

/** The query as one statement a cursor can be declared for: comments out, no trailing semicolon. */
function asCursorQuery(sql: string): string {
  return stripComments(sql).trim().replace(/(;\s*)+$/, "");
}

/**
 * `analytics.results.stream` for a Postgres database, from the server's own
 * pool. `timeoutMs` (if given) is the longest any one statement may run; the
 * result's own limit, handed over on each call, is used when it is shorter.
 * When the result is stopped (its time is up, or the server is closing) the
 * statement running at that moment is cancelled over a second connection.
 *
 * The SQL must already have passed the organization's own check: this reads
 * what it is given, inside a transaction that cannot write.
 */
export function postgresCursorResults(pool: PgLikePool, options: { timeoutMs?: number; batchRows?: number } = {}): ResultStream {
  return async function* stream(sql, call): AsyncGenerator<ResultBatch> {
    // Checked here too: this may be handed SQL by a caller other than the runner.
    const guard = validateResultSql(sql);
    if (!guard.ok) throw new Error(guard.error);
    const batchRows = Math.max(1, Math.min(50_000, Math.floor(options.batchRows ?? call?.batchRows ?? DEFAULT_BATCH_ROWS)));
    const limits = [options.timeoutMs, call?.timeoutMs].filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0);
    const timeoutMs = limits.length > 0 ? Math.max(1, Math.floor(Math.min(...limits))) : 300_000;
    const signal = call?.signal;
    const client = await pool.connect();
    let broken: Error | null = null;
    let pid: unknown = null;
    let running = false;
    // A statement in flight when the result is stopped is cancelled from
    // another connection; the one running it then fails, and the loop ends.
    const cancel = (): void => {
      if (!running || pid === null) return;
      void (async () => {
        const other = await pool.connect();
        try {
          await other.query({ text: "SELECT pg_cancel_backend($1)", values: [pid] });
        } finally {
          other.release();
        }
      })().catch(() => {});
    };
    signal?.addEventListener("abort", cancel);
    const run = async (q: string | PgLikeQueryConfig) => {
      running = true;
      try {
        return await client.query(q);
      } finally {
        running = false;
      }
    };
    try {
      await run("BEGIN");
      await run("SET LOCAL transaction_read_only = on");
      await run(`SET LOCAL statement_timeout = ${timeoutMs}`);
      pid = ((await run("SELECT pg_backend_pid() AS pid")).rows[0] as { pid?: unknown } | undefined)?.pid ?? null;
      await run({ text: `DECLARE ${CURSOR} NO SCROLL CURSOR FOR\n${asCursorQuery(sql)}\n`, queryMode: "extended" });
      let columns: ResultColumn[] | null = null;
      let names: string[] = [];
      let reads: Array<(typeof PG_TYPES)[number]["read"]> = [];
      for (;;) {
        if (signal?.aborted) throw signal.reason ?? new Error("stopped");
        const res = await run({ text: `FETCH ${batchRows} FROM ${CURSOR}`, rowMode: "array", types: AS_TEXT });
        if (signal?.aborted) throw signal.reason ?? new Error("stopped");
        if (!columns) {
          const fields = res.fields ?? [];
          names = uniqueNames(fields);
          reads = fields.map((f) => (f.dataTypeID === NUMERIC ? undefined : PG_TYPES[f.dataTypeID]?.read));
          columns = fields.map((f, i) => {
            const type = duckTypeOfPg(f.dataTypeID, f.dataTypeModifier);
            return type ? { name: names[i], type } : { name: names[i] };
          });
          // The columns go out with the first batch, even an empty one: a
          // query that matches nothing is still a table with its columns.
          if (res.rows.length === 0) {
            yield { columns, rows: [] };
            break;
          }
        }
        if (res.rows.length === 0) break;
        const rows = (res.rows as unknown[][]).map((values) => {
          const row: Record<string, unknown> = {};
          for (let i = 0; i < names.length; i++) row[names[i]] = readValue(values[i], reads[i]);
          return row;
        });
        yield { columns, rows };
        if (res.rows.length < batchRows) break;
      }
    } finally {
      signal?.removeEventListener("abort", cancel);
      try {
        await client.query("ROLLBACK");
      } catch (err) {
        broken = err instanceof Error ? err : new Error(String(err));
      }
      // Closed, not given back: nothing the query left on the session
      // outlives it. (A connection that could not roll back says why.)
      client.release(broken ?? true);
    }
  };
}
