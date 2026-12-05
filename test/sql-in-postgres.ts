// sqlIn against a real Postgres, through node-postgres: the list is one
// array parameter that Postgres reads in the column's own type, so text,
// integer, numeric and date columns all compare as what they are; a value
// that is not valid for the column is a query error; and values that look
// like SQL, or like an array literal, are only ever values.
//   npx tsx test/sql-in-postgres.ts
// Uses APP_SERVER_TEST_POSTGRES_URL when it is set. Otherwise it starts a
// throwaway cluster with initdb and pg_ctl from PATH, and removes it after.
// With neither, it says it was skipped.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { sqlIn } from "../src/index.js";

const run = promisify(execFile);
function skip(why: string): never {
  console.log(`sql-in-postgres: skipped — ${why}`);
  process.exit(0);
}

type Client = { connect(): Promise<void>; query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> };
let Pg: { Client: new (config: { connectionString: string }) => Client };
try {
  Pg = (await import("pg")).default as unknown as typeof Pg;
} catch {
  skip("node-postgres (pg) is not installed");
}

const freePort = async (): Promise<number> => {
  const s = createServer();
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const { port } = s.address() as AddressInfo;
  await new Promise((resolve) => s.close(resolve));
  return port;
};

let url = process.env.APP_SERVER_TEST_POSTGRES_URL;
let cluster: string | null = null;
const stopCluster = async (): Promise<void> => {
  if (!cluster) return;
  await run("pg_ctl", ["-D", cluster, "-m", "immediate", "-w", "stop"]).catch(() => {});
  await rm(cluster, { recursive: true, force: true });
  cluster = null;
};
if (!url) {
  try {
    cluster = await mkdtemp(join(tmpdir(), "tp-sql-in-pg-"));
    await run("initdb", ["-D", cluster, "-U", "postgres", "--auth=trust", "-E", "UTF8", "--locale=C"]);
    const port = await freePort();
    await run("pg_ctl", ["-D", cluster, "-w", "-l", join(cluster, "server.log"), "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=''`, "start"]);
    url = `postgres://postgres@127.0.0.1:${port}/postgres`;
  } catch (err) {
    await stopCluster();
    skip(`no Postgres (set APP_SERVER_TEST_POSTGRES_URL, or put initdb and pg_ctl on PATH): ${(err as Error).message.split("\n")[0]}`);
  }
}

let passed = 0;
const client = new Pg.Client({ connectionString: url! });
try {
  await client.connect();
  await client.query("DROP TABLE IF EXISTS sql_in_test");
  await client.query("CREATE TABLE sql_in_test (id serial PRIMARY KEY, region text, qty integer, due date, amount numeric)");
  // One region holds every character an array literal treats specially.
  const special = `a,"b"{c}\\d'e NULL`;
  await client.query(
    `INSERT INTO sql_in_test (region, qty, due, amount) VALUES
      ('North', 1, '2026-03-15', 10.5), ('South', 2, '2026-06-15', 20), ('East', 3, '2026-09-15', 30),
      ('North', 4, '2026-03-20', 40), ($1, 5, '2026-12-01', 50)`,
    [special],
  );
  await client.query("CREATE INDEX sql_in_test_qty ON sql_in_test (qty)");
  const count = async (column: string, values: string[], extra?: { sql: string; params: unknown[] }): Promise<number> => {
    const where = sqlIn(column, values, "postgres", (extra?.params.length ?? 0) + 1);
    const sql = `SELECT count(*)::int AS n FROM sql_in_test WHERE ${extra ? `${extra.sql} AND ` : ""}${where.sql}`;
    return Number((await client.query(sql, [...(extra?.params ?? []), ...where.params])).rows[0].n);
  };
  const same = (actual: unknown, expected: unknown, label: string): void => {
    assert.deepEqual(actual, expected, label);
    passed++;
  };
  const queryError = async (work: Promise<unknown>, code: string, label: string): Promise<void> => {
    await assert.rejects(work, (err: { code?: string }) => err.code === code, label);
    passed++;
  };
  const rowsLeft = async (): Promise<number> => Number((await client.query("SELECT count(*)::int AS n FROM sql_in_test")).rows[0].n);

  // Text.
  same(await count("region", ["North", "South"]), 3, "text: two values");
  same(await count("region", ["North"]), 2, "text: one value");
  same(await count("region", []), 5, "text: no values is All (1=1)");
  same(await count("region", [special]), 1, "text: a value full of array-literal characters matches itself");
  same(await count("region", ["NULL"]), 0, "text: the word NULL is a value, not null");
  const hostile = ["x' OR '1'='1", "North'); DROP TABLE sql_in_test; --", '"} OR 1=1 --', "{North,South}", "\\", "', '"];
  same(await count("region", hostile), 0, "text: values that look like SQL match nothing");
  same(await count("region", ["North", ...hostile]), 2, "text: and change nothing about the values beside them");
  same(await rowsLeft(), 5, "text: the table is all still there");

  // Integer: read as integers, using the column's index.
  same(await count("qty", ["1", "3"]), 2, "integer: two values");
  same(await count("qty", ["4"]), 1, "integer: one value");
  await queryError(count("qty", ["abc"]), "22P02", "integer: a value that is not a number is a query error");
  await queryError(count("qty", ["1; DROP TABLE sql_in_test"]), "22P02", "integer: SQL in a value is a query error");
  same(await rowsLeft(), 5, "integer: the table is all still there");
  await client.query("SET enable_seqscan = off");
  const plan = (await client.query(`EXPLAIN SELECT * FROM sql_in_test WHERE ${sqlIn("qty", ["1", "3"], "postgres").sql}`, sqlIn("qty", ["1", "3"], "postgres").params)).rows.map((r) => String(r["QUERY PLAN"])).join("\n");
  assert.match(plan, /Index|Bitmap/, `integer: the index is used:\n${plan}`);
  passed++;
  await client.query("SET enable_seqscan = on");
  // What the cast used to do: an integer column cannot be compared with text.
  await queryError(client.query("SELECT count(*) FROM sql_in_test WHERE qty = ANY($1::text[])", [["1"]]), "42883", "the old ::text[] form fails on an integer column");

  // Numeric and date.
  same(await count("amount", ["10.5", "20"]), 2, "numeric: 20 equals 20.0");
  same(await count("due", ["2026-03-15", "2026-06-15"]), 2, "date: two days");
  await queryError(count("due", ["2026-03"]), "22007", "date: a month is not a date, and says so");

  // A later parameter number, after the caller's own.
  same(await count("region", ["North", "South"], { sql: "qty > $1", params: [1] }), 2, "firstParam follows the caller's parameters");

  console.log(`sql-in-postgres: ok — ${passed} checks passed`);
} catch (err) {
  console.error("TEST FAILED", err);
  process.exitCode = 1;
} finally {
  await client.query("DROP TABLE IF EXISTS sql_in_test").catch(() => {});
  await client.end().catch(() => {});
  await stopCluster();
}
