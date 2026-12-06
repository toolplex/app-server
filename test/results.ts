// A query's whole result saved to a file (POST /results), against a fake
// stream: a complete result; more rows than allowed refused with nothing
// left; a failure part-way with nothing left; the checks; the time running
// out; polling; the free-space floor; waiting for a turn at ingesting; and
// postgresCursorResults against a fake pool.
// Run: npx tsx test/results.ts
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import Fastify from "fastify";

import { FileStore, plainNumbersFromText, type IngestQueue } from "../src/files/store.js";
import { registerFileRoutes } from "../src/routes/files.js";
import { registerResultRoutes } from "../src/routes/results.js";
import { ResultRunner } from "../src/analytics/results.js";
import { postgresCursorResults, type PgLikeClient, type PgLikeField, type PgLikePool, type PgLikeQueryConfig } from "../src/analytics/postgresResults.js";
import type { AnalyticsResultsConfig, ResolvedResults, ResultBatch, ResultStream } from "../src/analytics/lookups.js";
import type { AppServerConfig } from "../src/types.js";

const root = await mkdtemp(join(process.cwd(), ".tp-test-results-"));
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const user = { "x-toolplex-user-id": "u1", "x-toolplex-user-email": "u1@example.com", "x-toolplex-org-id": "org1" };

/** What a test's stream was asked, and whether it was let go of (its finally ran). */
interface Seen { sql: string[]; closed: number; signals: AbortSignal[] }

/** A stream that hands over the given batches, then does `after` (end, throw, or hang). */
function fakeStream(batches: ResultBatch[], seen: Seen, opts: { gate?: Promise<void>; gateAfter?: number; fail?: Error; hang?: "ignore" | "honour" } = {}): ResultStream {
  return async function* (sql, { signal }) {
    seen.sql.push(sql);
    seen.signals.push(signal);
    try {
      for (const [i, b] of batches.entries()) {
        if (opts.gate && opts.gateAfter === i) await opts.gate;
        yield b;
      }
      if (opts.fail) throw opts.fail;
      if (opts.hang === "ignore") {
        // Pays no attention to the stop: the runner must not wait for it.
        await new Promise((r) => setTimeout(r, 1500));
        yield { rows: [{ late: "row" }] };
      } else if (opts.hang === "honour") {
        await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
      }
    } finally {
      seen.closed++;
    }
  };
}

let n = 0;
async function setup(opts: {
  stream: ResultStream;
  check?: AnalyticsResultsConfig["check"];
  limits?: Partial<ResolvedResults>;
  files?: { minFreeBytes?: number; maxConcurrentIngests?: number };
  answerWithinMs?: number;
}) {
  const dir = join(root, `s${++n}`);
  const store = new FileStore({ enabled: true, dir, minFreeBytes: 0, ...opts.files }, { isolate: false });
  await store.init();
  const heard: string[] = [];
  const limits: ResolvedResults = { tools: ["execute_sql"], maxRows: 1_000_000, timeoutMs: 30_000, keepMinutes: 60, ...opts.limits };
  const runner = new ResultRunner(store, { check: opts.check ?? (() => null), stream: opts.stream }, limits, (level, message) => void heard.push(`${level}: ${message}`));
  const app = Fastify();
  await app.register(async (scope) => {
    registerFileRoutes(scope, {} as AppServerConfig, store);
    registerResultRoutes(scope, runner, { answerWithinMs: opts.answerWithinMs ?? 5000 });
  });
  const post = (sql: string, tool = "execute_sql", headers: Record<string, string> = user) => app.inject({ method: "POST", url: "/results", headers, payload: { sql, tool } });
  const get = (id: string, wait: number, headers: Record<string, string> = user) => app.inject({ url: `/results/${id}?wait=${wait}`, headers });
  /** Files in the store's directory, other than the spill directory: records, databases, staged rows. */
  const leftovers = async () => (await readdir(dir)).filter((e) => !e.startsWith("."));
  const close = async () => {
    await runner.close();
    await app.close();
    await store.close();
  };
  return { store, runner, app, post, get, leftovers, heard, close };
}

try {
  // 1. A complete result: every row, in a file of its own, typed; the file is
  //    adopted as an artifact and copied into a composite, over HTTP.
  {
    const seen: Seen = { sql: [], closed: 0, signals: [] };
    const batches: ResultBatch[] = [
      { columns: [{ name: "store", type: "VARCHAR" }, { name: "day", type: "DATE" }, { name: "qty" }, { name: "amount" }, { name: "code" }, { name: "ean" }], rows: [] },
      { rows: [
        { store: "Alpha", day: "2026-10-01", qty: "12", amount: "1250.10", code: "0222", ean: "4800016644290", flag: true, n: 3, big: 9007199254740993n, at: new Date("2026-10-05T05:45:00Z") },
        { store: "Beta", day: "2026-10-02", qty: "", amount: "7", code: "1250", ean: "4800016644306", flag: false, n: 4, big: 2n, at: null },
      ] },
      { rows: [{ store: "Gamma", day: null, qty: "30", amount: "0.5", code: null, ean: null, flag: null, n: 5, big: null, at: new Date("2026-10-06T00:00:00Z"), Store: "same name, other case" }] },
    ];
    const t = await setup({ stream: fakeStream(batches, seen) });
    const sql = "SELECT store, day, qty FROM sales -- whole year\n;";
    const res = await t.post(sql);
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.status, "done");
    assert.equal(body.result.rowCount, 3);
    assert.equal(body.result.table, "data");
    assert.match(body.result.fileId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.match(body.id, /^[A-Za-z0-9_-]{1,100}$/);
    assert.ok(typeof body.result.ms === "number");
    // a workbook sheet reads the result as it is, before anything adopts it
    const sheet = await t.app.inject({ method: "POST", url: "/documents", headers: user, payload: { spec: { title: "from a result", sheets: [{ name: "Sales", source: { fileId: body.result.fileId } }] } } });
    assert.equal(sheet.statusCode, 200, sheet.body);
    assert.equal(sheet.json().manifest.tables[0].rowCount, 3);
    assert.deepEqual(seen.sql, [sql], "the stream is given the query exactly as asked: no LIMIT, nothing added");
    const types = Object.fromEntries(body.result.columns.map((c: { name: string; type: string }) => [c.name, c.type]));
    assert.deepEqual(types, {
      store: "VARCHAR", day: "DATE", qty: "BIGINT", amount: "DOUBLE", code: "VARCHAR", ean: "VARCHAR",
      flag: "BOOLEAN", n: "BIGINT", big: "BIGINT", at: "TIMESTAMP WITH TIME ZONE", Store_2: "VARCHAR",
    });
    const rows = (await t.store.query(body.result.fileId, "SELECT store, qty, amount, code, ean, big FROM data ORDER BY store", { orgId: "org1" })).rows;
    assert.deepEqual(rows.map((r) => [r.qty, r.amount, r.code, r.big]), [[12, 1250.1, "0222", "9007199254740993"], [null, 7, "1250", 2], [30, 0.5, null, null]]);
    assert.equal(rows[0].ean, "4800016644290", "a barcode stays text");
    assert.equal(seen.closed, 1);
    assert.deepEqual((await t.leftovers()).filter((e) => e.endsWith(".staged.json")), [], "the staged rows are gone");

    // adopted as an artifact, where it is
    const adopted = await t.app.inject({ method: "POST", url: "/artifacts", headers: user, payload: { adopt: { fileId: body.result.fileId, tableName: "sales" } } });
    assert.equal(adopted.statusCode, 200, adopted.body);
    assert.equal(adopted.json().manifest.fileId, body.result.fileId);
    assert.equal(adopted.json().manifest.tables[0].name, "sales");
    // and copied into a composite beside rows sent inline
    const composite = await t.app.inject({ method: "POST", url: "/artifacts", headers: user, payload: { datasets: [{ name: "summary", rows: [{ total: 3 }] }, { name: "Top Stores", fromFile: { fileId: body.result.fileId } }] } });
    assert.equal(composite.statusCode, 200, composite.body);
    assert.deepEqual(composite.json().manifest.tables.map((x: { name: string; rowCount: number }) => [x.name, x.rowCount]), [["summary", 1], ["data2", 3]]);
    // the next version carries a dataset over from this pinned artifact, by the name it was saved under
    const next = await t.app.inject({ method: "POST", url: "/artifacts", headers: user, payload: { datasets: [{ name: "summary", rows: [{ total: 4 }] }, { name: "Top Stores", fromFile: { fileId: composite.json().manifest.fileId, table: "Top Stores" } }] } });
    assert.equal(next.statusCode, 200, next.body);
    assert.deepEqual(next.json().manifest.tables.map((x: { name: string; sheetName?: string; rowCount: number }) => [x.sheetName ?? x.name, x.rowCount]), [["summary", 1], ["Top Stores", 3]]);
    assert.equal((await t.app.inject({ method: "POST", url: "/artifacts", headers: user, payload: { datasets: [{ name: "d", fromFile: {} }] } })).statusCode, 400);
    assert.equal((await t.app.inject({ method: "POST", url: "/artifacts", headers: user, payload: { adopt: {} } })).statusCode, 400);
    // rows sent inline may come in a body over the host's default 1 MB, up to 16 MB
    const wide = Array.from({ length: 20_000 }, (_, i) => ({ id: i, text: "x".repeat(80) }));
    const big = await t.app.inject({ method: "POST", url: "/artifacts", headers: user, payload: { rows: wide } });
    assert.ok(JSON.stringify({ rows: wide }).length > 1024 * 1024);
    assert.equal(big.statusCode, 200, big.body.slice(0, 200));
    const tooBig = await t.app.inject({ method: "POST", url: "/artifacts", headers: { ...user, "content-type": "application/json" }, payload: JSON.stringify({ rows: [{ text: "x".repeat(17 * 1024 * 1024) }] }) });
    assert.equal(tooBig.statusCode, 413);
    const doc = await t.app.inject({ method: "POST", url: "/documents", headers: user, payload: { spec: { title: "wide", sheets: [{ name: "S", source: { rows: wide.slice(0, 13_000) } }] } } });
    assert.ok(JSON.stringify({ rows: wide.slice(0, 13_000) }).length > 1024 * 1024);
    assert.equal(doc.statusCode, 200, doc.body.slice(0, 200));
    await t.close();
  }

  // 2. More rows than a result may have: refused, never cut, and nothing is left.
  {
    const seen: Seen = { sql: [], closed: 0, signals: [] };
    const six = Array.from({ length: 6 }, (_, i) => ({ i }));
    const t = await setup({ stream: fakeStream([{ rows: six }, { rows: six }, { rows: six }], seen), limits: { maxRows: 10 } });
    const res = await t.post("SELECT i FROM t");
    assert.equal(res.statusCode, 413);
    assert.deepEqual(res.json(), {
      status: "failed",
      id: res.json().id,
      error: "The query returns more than 10 rows, more than a report can hold. Nothing was saved. Narrow it (a period, a region) or aggregate it.",
      code: "TOO_MANY_ROWS",
    });
    assert.doesNotMatch(res.json().error, /split/i);
    await tick(20);
    assert.deepEqual(await t.leftovers(), [], "no record, no database, no staged rows");
    assert.equal(seen.closed, 1, "the stream was let go of");
    assert.ok(seen.signals[0], "the stream was handed a signal");
    await t.close();
  }

  // 3. A failure part-way through: nothing is left, and the database's own words stay in the log.
  {
    const seen: Seen = { sql: [], closed: 0, signals: [] };
    const t = await setup({ stream: fakeStream([{ rows: [{ a: 1 }, { a: 2 }] }], seen, { fail: new Error('connection to server at "10.1.2.3", port 5432 failed: server closed the connection') }) });
    const res = await t.post("SELECT a FROM t");
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().error, "The database could not run the query to its end, so nothing was saved.");
    assert.equal(res.json().code, "DATABASE_UNAVAILABLE");
    assert.ok(t.heard.some((h) => h.includes("10.1.2.3")), "said in the server's log");
    assert.deepEqual(await t.leftovers(), []);
    // a stream that is cancelled by the database's own time limit says so
    const late = await setup({ stream: fakeStream([], seen, { fail: new Error("canceling statement due to statement timeout") }) });
    const slow = await late.post("SELECT a FROM t");
    assert.equal(slow.statusCode, 408);
    assert.match(slow.json().error, /took too long.*Narrow it/);
    assert.deepEqual(await late.leftovers(), []);
    await late.close();
    // the database's error is read by its code: the query's own mistakes are answered with the database's words
    const coded = (message: string, code: string) => Object.assign(new Error(message), { code });
    for (const [err, status, code, words] of [
      [coded('column "qtyy" does not exist', "42703"), 422, "QUERY_ERROR", /^The query failed in the database: column "qtyy" does not exist\. Nothing was saved\.$/],
      [coded("division by zero", "22012"), 422, "QUERY_ERROR", /division by zero/],
      [coded("cannot execute SELECT FOR UPDATE in a read-only transaction", "25006"), 422, "QUERY_ERROR", /read-only transaction/],
      [coded("permission denied for table payroll", "42501"), 422, "QUERY_ERROR", /permission denied/],
      [coded("no such column: qtyy", "SQLITE_ERROR"), 422, "QUERY_ERROR", /no such column: qtyy/],
      [coded("no such column: qtyy", "ERR_SQLITE_ERROR"), 422, "QUERY_ERROR", /no such column/],
      [coded("canceling statement due to statement timeout", "57014"), 408, "QUERY_TIMEOUT", /took too long/],
      [coded('connection to server at "10.1.2.3" failed', "08006"), 502, "DATABASE_UNAVAILABLE", /^The database could not run the query to its end/],
      [coded("deadlock detected", "40P01"), 502, "DATABASE_UNAVAILABLE", /could not run/],
      [coded("terminating connection due to administrator command", "57P01"), 502, "DATABASE_UNAVAILABLE", /could not run/],
      [coded("out of memory", "53200"), 502, "DATABASE_UNAVAILABLE", /could not run/],
      [new Error("Connection terminated unexpectedly"), 502, "DATABASE_UNAVAILABLE", /could not run/],
    ] as const) {
      const one = await setup({ stream: fakeStream([{ rows: [{ a: 1 }] }], seen, { fail: err }) });
      const r = await one.post("SELECT a FROM t");
      assert.equal(r.statusCode, status, `${err.message}: ${r.body}`);
      assert.equal(r.json().code, code);
      assert.match(r.json().error, words);
      assert.doesNotMatch(r.json().error, /10\.1\.2\.3/);
      assert.deepEqual(await one.leftovers(), [], "nothing left");
      await one.close();
    }
    // a batch that is not one fails the result too
    const odd = await setup({ stream: (async function* () { yield { nope: true } as unknown as ResultBatch; })as ResultStream });
    const r = await odd.post("SELECT 1");
    assert.equal(r.statusCode, 500);
    // A 500 says only that it failed; what failed is for this server's log.
    assert.equal(r.json().error, "Internal server error");
    assert.ok(odd.heard.some((l) => /not a batch of rows/.test(l)), odd.heard.join("\n"));
    assert.deepEqual(await odd.leftovers(), []);
    await odd.close();
    await t.close();
  }

  // 4. The checks: the built-in one, then the organization's own; neither runs the query when it refuses.
  {
    const seen: Seen = { sql: [], closed: 0, signals: [] };
    const checked: string[] = [];
    const t = await setup({
      stream: fakeStream([{ rows: [{ a: 1 }] }], seen),
      check: (sql) => {
        checked.push(sql);
        if (/secrets/i.test(sql)) return "Table secrets is not allowed.";
        if (/explode/.test(sql)) throw new Error("guard crashed");
        if (/maybe/.test(sql)) return false as unknown as null;
        return null;
      },
    });
    const refused = async (sql: string, status: number, error: RegExp, tool?: string) => {
      const r = await t.post(sql, tool);
      assert.equal(r.statusCode, status, `${sql}: ${r.body}`);
      assert.match(r.json().error, error);
    };
    await refused("SELECT * FROM secrets", 400, /^Table secrets is not allowed\.$/);
    await refused("DELETE FROM sales", 400, /one SELECT/);
    await refused("SELECT 1; SELECT 2", 400, /single SQL statement/);
    await refused("WITH gone AS (DELETE FROM sales RETURNING *) SELECT * FROM gone", 400, /changes nothing; this one has DELETE in it/);
    await refused("SELECT * INTO copy_of_sales FROM sales", 400, /has INTO/);
    await refused("SELECT * FROM sales FOR UPDATE", 400, /has UPDATE/);
    // a $ after a name is part of the name, not the start of a string that hides a second statement
    await refused("SELECT 1 AS a$$, 2 AS b; COMMIT; DELETE FROM victim WHERE id = 1; SELECT 1 AS c$$", 400, /single SQL statement/);
    await refused("SELECT 1 AS x$y$, 2; COMMIT; DELETE FROM victim; SELECT $y$", 400, /single SQL statement/);
    // what ends a transaction or changes the session is refused as a word too
    for (const [sql, word] of [
      ["SELECT 1 FROM t WHERE COMMIT", "COMMIT"], ["SELECT 1 FROM t WHERE ROLLBACK", "ROLLBACK"], ["SELECT begin FROM t", "BEGIN"],
      ["SELECT 1 FROM t WHERE x IN (SELECT 1) SET y = 1", "SET"], ["SELECT 1 FROM t WHERE RESET", "RESET"], ["SELECT 1 FROM t WHERE LISTEN", "LISTEN"],
      ["SELECT 1 FROM t WHERE NOTIFY", "NOTIFY"], ["SELECT 1 FROM t WHERE START TRANSACTION", "START TRANSACTION"], ["SELECT 1 FROM t WHERE END TRANSACTION", "END TRANSACTION"],
      ["SELECT 1 FROM t WHERE CALL refresh_all()", "CALL REFRESH_ALL"], ["SELECT 1 FROM t WHERE DO $x$ BEGIN END $x$", "DO"], ["SELECT 1 FROM t WHERE DO LANGUAGE plpgsql", "DO LANGUAGE"],
    ] as const) {
      await refused(sql, 400, new RegExp(`this one has ${word} in it`));
    }
    await refused("SELECT 1", 400, /does not save results of "other_tool"\. It saves results of: execute_sql/, "other_tool");
    // A check that fails is a 500, said only as that; why is in this server's log.
    await refused("SELECT explode", 500, /^Internal server error$/);
    await refused("SELECT maybe", 500, /^Internal server error$/);
    await refused("", 400, /'sql'/);
    await refused(`SELECT '${"x".repeat(70 * 1024)}'`, 413, /64 KB/);
    assert.equal(seen.sql.length, 0, "the query was never run");
    assert.ok(!checked.some((s) => /DELETE|INTO|FOR UPDATE/.test(s)), "the built-in check comes first");
    // words that write, inside a string or a quoted name, are not code; ordinary uses of START, END, CALL and DO pass
    for (const sql of [
      `SELECT 'delete me' AS note, "update" FROM sales /* insert */`,
      `SELECT CASE WHEN qty > 0 THEN 'sold' ELSE 'not' END FROM sales`,
      `SELECT start, finish, call, "begin", "commit" FROM shifts`,
      `SELECT $$a; COMMIT; b$$ AS text_with_a_semicolon, a$b AS name_with_a_dollar FROM t`,
      `WITH s AS (SELECT 1 AS x) SELECT x FROM s;`,
    ]) {
      const ok = await t.post(sql);
      assert.equal(ok.statusCode, 200, `${sql}: ${ok.body}`);
    }
    await t.close();
  }

  // 5. The time runs out: refused, nothing left, whether or not the stream heeds the stop.
  for (const hang of ["ignore", "honour"] as const) {
    const seen: Seen = { sql: [], closed: 0, signals: [] };
    const t = await setup({ stream: fakeStream([{ rows: [{ a: 1 }] }], seen, { hang }), limits: { timeoutMs: 300 } });
    const started = Date.now();
    const res = await t.post("SELECT a FROM t");
    assert.equal(res.statusCode, 408, res.body);
    assert.match(res.json().error, /took longer than 0\.3 s, so nothing was saved\. Narrow it/);
    assert.ok(Date.now() - started < 1200, `answered when the time ran out, not when the stream gave up (${hang})`);
    assert.ok(seen.signals[0].aborted, "the stream was told to stop");
    await tick(hang === "ignore" ? 1700 : 50);
    assert.deepEqual(await t.leftovers(), [], `nothing left (${hang})`);
    await t.close();
  }

  // 6. Polling: a result not ready within the wait answers 202 and is asked after; only by whoever asked.
  {
    const seen: Seen = { sql: [], closed: 0, signals: [] };
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const t = await setup({ stream: fakeStream([{ rows: [{ a: 1 }, { a: 2 }] }, { rows: [{ a: 3 }] }], seen, { gate, gateAfter: 1 }), answerWithinMs: 150 });
    const first = await t.post("SELECT a FROM t");
    assert.equal(first.statusCode, 202);
    const { id } = first.json();
    assert.deepEqual(first.json(), { status: "running", id, rows: 2 });
    const again = await t.get(id, 0.05);
    assert.equal(again.statusCode, 202);
    assert.equal(again.json().rows, 2);
    assert.equal((await t.get(id, 0, { ...user, "x-toolplex-user-id": "someone-else" })).statusCode, 404, "another person cannot follow it");
    assert.equal((await t.get(id, 0, { ...user, "x-toolplex-org-id": "org2" })).statusCode, 404, "nor another organization");
    assert.equal((await t.get("00000000-0000-0000-0000-000000000000", 0)).statusCode, 404);
    open();
    const done = await t.get(id, 5);
    assert.equal(done.statusCode, 200, done.body);
    assert.equal(done.json().status, "done");
    assert.equal(done.json().result.rowCount, 3);
    // a finished job is still answered the same way
    assert.equal((await t.get(id, 0)).json().result.fileId, done.json().result.fileId);
    // the wait is capped by the route's own
    const cappedStart = Date.now();
    const gated = await setup({ stream: fakeStream([{ rows: [{ a: 1 }] }], seen, { gate: new Promise(() => {}), gateAfter: 0 }), answerWithinMs: 100 });
    const p = (await gated.post("SELECT a FROM t")).json();
    await gated.get(p.id, 60);
    assert.ok(Date.now() - cappedStart < 2000);
    await gated.close();
    await t.close();
  }

  // 7. Under the free-space floor: refused before anything runs.
  {
    const seen: Seen = { sql: [], closed: 0, signals: [] };
    const t = await setup({ stream: fakeStream([{ rows: [{ a: 1 }] }], seen), files: { minFreeBytes: 1e18 } });
    const res = await t.post("SELECT a FROM t");
    assert.equal(res.statusCode, 507);
    assert.match(res.json().error, /under its .* GB floor\. Nothing was run\./);
    assert.equal(seen.sql.length, 0);
    assert.deepEqual(await t.leftovers(), []);
    await t.close();
  }

  // 8. Every turn at ingesting taken: the result waits for one (it is not refused for being busy), then loads.
  {
    const seen: Seen = { sql: [], closed: 0, signals: [] };
    const t = await setup({ stream: fakeStream([{ rows: [{ a: 1 }, { a: 2 }] }], seen), files: { maxConcurrentIngests: 1 }, answerWithinMs: 300 });
    const ingests = (t.store as unknown as { ingests: IngestQueue }).ingests;
    const held = await ingests.acquire({ maxWaitMs: 1000, busy: "busy" });
    const res = await t.post("SELECT a FROM t");
    assert.equal(res.statusCode, 202, res.body);
    assert.equal(res.json().rows, 2, "every row was read; only the load waits");
    assert.deepEqual(ingests.state, { active: 1, queued: 0 }, "and it takes no place a request would need");
    // an upload meanwhile still waits its turn ahead of nothing it should not
    held();
    const done = await t.get(res.json().id, 5);
    assert.equal(done.statusCode, 200, done.body);
    assert.equal(done.json().result.rowCount, 2);
    assert.deepEqual(ingests.state, { active: 0, queued: 0 });
    await t.close();
  }

  // 8b. Busy: 503 only while nothing has run; once the query has run, 504 BUSY_AFTER_RUN.
  {
    const seen: Seen = { sql: [], closed: 0, signals: [] };
    const t = await setup({ stream: fakeStream([{ rows: [{ a: 1 }] }], seen), files: { maxConcurrentIngests: 1 }, limits: { timeoutMs: 400 } });
    // every turn at reading taken: the query never runs
    const turns = (t.runner as unknown as { turns: IngestQueue }).turns;
    const reading = await turns.acquire({ maxWaitMs: 1000, busy: "busy" });
    const notRun = await t.post("SELECT a FROM t");
    assert.equal(notRun.statusCode, 503, notRun.body);
    assert.equal(notRun.json().code, "BUSY");
    assert.equal(notRun.json().error, "The server was busy with other results for the 0.4 s a result may take, so the query was not run. Try again in a moment.");
    assert.equal(seen.sql.length, 0);
    reading();
    // every turn at ingesting taken: the query runs, its result cannot be saved in time
    const ingests = (t.store as unknown as { ingests: IngestQueue }).ingests;
    const loading = await ingests.acquire({ maxWaitMs: 1000, busy: "busy" });
    const ran = await t.post("SELECT a FROM t");
    assert.equal(ran.statusCode, 504, ran.body);
    assert.equal(ran.json().code, "BUSY_AFTER_RUN");
    assert.match(ran.json().error, /The query ran, but the server stayed too busy to save its result in time\. Nothing was saved\./);
    assert.equal(seen.sql.length, 1);
    loading();
    await tick(20);
    assert.deepEqual(await t.leftovers(), [], "nothing left");
    await t.close();
    // stopped by the server closing: 503, said so
    const gate = new Promise<void>(() => {});
    const closing = await setup({ stream: fakeStream([{ rows: [{ a: 1 }] }], seen, { gate, gateAfter: 0 }), answerWithinMs: 50 });
    const running = (await closing.post("SELECT a FROM t")).json();
    const stopping = closing.runner.close();
    await stopping;
    const after = closing.runner.get(running.id, { userId: "u1", orgId: "org1" });
    assert.equal(after.error?.statusCode, 503);
    assert.equal(after.error?.code, "SERVER_RESTARTING");
    await closing.close();
  }

  // 9. Several at once on a server with one turn: they take turns and all finish.
  {
    const seen: Seen = { sql: [], closed: 0, signals: [] };
    const t = await setup({ stream: fakeStream([{ rows: [{ a: 1 }] }, { rows: [{ a: 2 }] }], seen), files: { maxConcurrentIngests: 1 } });
    const all = await Promise.all([1, 2, 3].map(() => t.post("SELECT a FROM t")));
    assert.deepEqual(all.map((r) => r.statusCode), [200, 200, 200]);
    assert.equal(new Set(all.map((r) => r.json().result.fileId)).size, 3);
    await t.close();
  }

  // 11. A stream that declares no types (as a SQLite database's may not): each column gets the type
  //     the same rows get when they are saved inline, and a guess that does not fit is text, not a refusal.
  {
    const seen: Seen = { sql: [], closed: 0, signals: [] };
    const rows = [
      { store: "Alpha", day: "2026-10-01", at: "2026-10-01 08:15:00", qty: 12, amount: 1250.1, code: "0222", ean: "4800016644290", sku: "1250", flag: 1, big: 9007199254740993, mixed: "12", note: "" },
      { store: "Beta", day: "2026-10-02", at: "2026-10-02 09:00:00", qty: 0, amount: 7, code: "1250", ean: "4800016644306", sku: "3300", flag: 0, big: 2, mixed: "n/a", note: null },
      { store: "Gamma", day: null, at: null, qty: null, amount: 0.5, code: null, ean: null, sku: "77", flag: 1, big: null, mixed: 5, note: "x" },
    ];
    const t = await setup({ stream: fakeStream([{ rows: rows.map((r) => ({ ...r })) }], seen) });
    const res = await t.post("SELECT * FROM t");
    assert.equal(res.statusCode, 200, res.body);
    const byReference = Object.fromEntries(res.json().result.columns.map((c: { name: string; type: string }) => [c.name, c.type]));
    const inline = await t.store.materialize("data", plainNumbersFromText(rows.map((r) => ({ ...r }))), { orgId: "org1" });
    const inlineTypes = Object.fromEntries(inline.tables[0].columns.map((c) => [c.name, c.type]));
    assert.deepEqual(byReference, inlineTypes, "the same types by reference as inline");
    assert.equal(byReference.day, "DATE");
    assert.equal(byReference.at, "TIMESTAMP");
    assert.equal(byReference.big, "BIGINT");
    const values = (await t.store.query(res.json().result.fileId, 'SELECT CAST(day AS VARCHAR) AS day, CAST("at" AS VARCHAR) AS "at", big FROM data ORDER BY store', { orgId: "org1" })).rows;
    assert.deepEqual(values[0], { day: "2026-10-01", at: "2026-10-01 08:15:00", big: "9007199254740992" }); // past 2^53 a read gives the digits as text
    // what only looks like days or times is text, and the result is still saved
    const odd = await setup({ stream: fakeStream([{ rows: [{ day: "2026-10-01", at: "2026-10-01 08:15:00" }, { day: "2026-02-30", at: "2026-10-01 25:00:00" }] }], seen) });
    const oddRes = await odd.post("SELECT * FROM t");
    assert.equal(oddRes.statusCode, 200, oddRes.body);
    assert.deepEqual(oddRes.json().result.columns.map((c: { type: string }) => c.type), ["VARCHAR", "VARCHAR"]);
    await odd.close();
    // a guessed type the values do not fit leaves the column as text, said in a note; a declared one refuses
    const { writeFile } = await import("node:fs/promises");
    const stagedGuess = await t.store.stagingPath();
    await writeFile(stagedGuess, ['{"day":"2026-10-01"}', '{"day":"not a day"}'].join("\n") + "\n");
    const guessed = await t.store.materializeResult({ path: stagedGuess, rowCount: 2, columns: [{ name: "day", type: "DATE", inferred: true }] }, { orgId: "org1" }, { keepMs: 60_000, waitMs: 1000 });
    assert.equal(guessed.tables[0].columns[0].type, "VARCHAR");
    assert.match((guessed.notes ?? []).join(" "), /Column "day" is kept as text: its values looked like DATE but not all of them are/);
    const stagedDeclared = await t.store.stagingPath();
    await writeFile(stagedDeclared, ['{"day":"2026-10-01"}', '{"day":"not a day"}'].join("\n") + "\n");
    await assert.rejects(t.store.materializeResult({ path: stagedDeclared, rowCount: 2, columns: [{ name: "day", type: "DATE" }] }, { orgId: "org1" }, { keepMs: 60_000, waitMs: 1000 }), /Column "day" could not be held as DATE/);
    await t.close();
  }

  // 10. postgresCursorResults against a fake pool.
  {
    type Call = { text: string; config?: PgLikeQueryConfig };
    const fakePool = (fetches: Array<() => Promise<{ rows: unknown[][]; fields?: PgLikeField[] }>>, opts: { rollbackFails?: boolean; failOn?: RegExp } = {}) => {
      const calls: Call[] = [];
      const released: unknown[] = [];
      const cancels: unknown[] = [];
      let f = 0;
      const pool: PgLikePool = {
        async connect(): Promise<PgLikeClient> {
          const client: PgLikeClient = {
            async query(q) {
              const text = typeof q === "string" ? q : q.text;
              calls.push({ text, ...(typeof q === "string" ? {} : { config: q }) });
              if (text.startsWith("SELECT pg_cancel_backend")) {
                cancels.push((q as PgLikeQueryConfig).values?.[0]);
                return { rows: [{ pg_cancel_backend: true }] };
              }
              if (opts.failOn?.test(text)) throw new Error(`syntax error at or near "${text.slice(0, 10)}"`);
              if (text === "ROLLBACK" && opts.rollbackFails) throw new Error("connection lost");
              if (text.startsWith("SELECT pg_backend_pid")) return { rows: [{ pid: 4242 }] };
              if (text.startsWith("FETCH")) return fetches[f++]();
              return { rows: [] };
            },
            release(destroy) {
              released.push(destroy);
            },
          };
          return client;
        },
      };
      return { pool, calls, released, cancels };
    };
    const fields: PgLikeField[] = [
      { name: "id", dataTypeID: 23 },
      { name: "id", dataTypeID: 25 },
      { name: "amount", dataTypeID: 1700, dataTypeModifier: ((12 << 16) | 2) + 4 },
      { name: "total", dataTypeID: 1700, dataTypeModifier: -1 },
      { name: "day", dataTypeID: 1082 },
      { name: "at", dataTypeID: 1184 },
      { name: "ok", dataTypeID: 16 },
      { name: "big", dataTypeID: 20 },
      { name: "f", dataTypeID: 701 },
      { name: "old", dataTypeID: 1082 },
    ];
    const rowsA = [
      ["1", "a", "1250.10", "3", "2026-10-05", "2026-10-05 13:45:00+08", "t", "9007199254740993", "1.5", "0044-03-15 BC"],
      ["2", "b", "7.00", "4.25", "2026-10-06", "2026-10-06 01:00:00.5+08", "f", "12", "NaN", "2026-01-01"],
    ];
    const rowsB = [["3", null, null, null, null, null, null, null, null, null]];
    const collect = async (stream: ResultStream, sql: string, timeoutMs = 1234, signal = new AbortController().signal) => {
      const out: ResultBatch[] = [];
      for await (const b of stream(sql, { batchRows: 2, timeoutMs, signal })) out.push(b);
      return out;
    };

    // whole: BEGIN, read-only, the time limit, a cursor, FETCH until fewer come back than were asked, ROLLBACK
    {
      const fp = fakePool([async () => ({ rows: rowsA, fields }), async () => ({ rows: rowsB, fields })]);
      const out = await collect(postgresCursorResults(fp.pool, { timeoutMs: 60_000 }), "SELECT * FROM sales; -- all of it\n");
      assert.deepEqual(fp.calls.map((c) => c.text), [
        "BEGIN",
        "SET LOCAL transaction_read_only = on",
        "SET LOCAL statement_timeout = 1234",
        "SELECT pg_backend_pid() AS pid",
        "DECLARE toolplex_result NO SCROLL CURSOR FOR\nSELECT * FROM sales\n",
        "FETCH 2 FROM toolplex_result",
        "FETCH 2 FROM toolplex_result",
        "ROLLBACK",
      ]);
      const fetch = fp.calls.find((c) => c.text.startsWith("FETCH"))!.config!;
      assert.equal(fetch.rowMode, "array");
      assert.equal(fetch.types!.getTypeParser(1184)("2026-10-05 13:45:00+08"), "2026-10-05 13:45:00+08", "every value is taken as the text Postgres sends");
      assert.deepEqual(fp.released, [true], "closed, never handed back to the pool, once");
      const declare = fp.calls.find((c) => c.text.startsWith("DECLARE"))!;
      assert.equal(declare.config?.queryMode, "extended", "the cursor is declared by the extended protocol: one statement and no more");
      assert.deepEqual(out[0].columns, [
        { name: "id", type: "INTEGER" },
        { name: "id_2", type: "VARCHAR" },
        { name: "amount", type: "DECIMAL(12,2)" },
        { name: "total" },
        { name: "day", type: "DATE" },
        { name: "at", type: "TIMESTAMP WITH TIME ZONE" },
        { name: "ok", type: "BOOLEAN" },
        { name: "big", type: "BIGINT" },
        { name: "f", type: "DOUBLE" },
        { name: "old", type: "DATE" },
      ]);
      assert.deepEqual(out[0].rows[0], { id: 1, id_2: "a", amount: "1250.10", total: "3", day: "2026-10-05", at: "2026-10-05 13:45:00+08", ok: true, big: "9007199254740993", f: 1.5, old: "-0043-03-15" });
      assert.equal(out[0].rows[1].f, "NaN");
      assert.equal(out[0].rows[1].big, 12);
      assert.deepEqual(out[1].rows, [{ id: 3, id_2: null, amount: null, total: null, day: null, at: null, ok: null, big: null, f: null, old: null }]);
      // the shorter of the two limits is the one used
      const fp2 = fakePool([async () => ({ rows: [], fields })]);
      await collect(postgresCursorResults(fp2.pool, { timeoutMs: 500 }), "SELECT 1");
      assert.ok(fp2.calls.some((c) => c.text === "SET LOCAL statement_timeout = 500"));
    }

    // and through the runner: the types Postgres declared are the file's
    {
      const fp = fakePool([async () => ({ rows: rowsA, fields }), async () => ({ rows: rowsB, fields })]);
      const t = await setup({ stream: postgresCursorResults(fp.pool, { batchRows: 2 }) });
      const res = await t.post("SELECT * FROM sales");
      assert.equal(res.statusCode, 200, res.body);
      const types = Object.fromEntries(res.json().result.columns.map((c: { name: string; type: string }) => [c.name, c.type]));
      assert.deepEqual(types, { id: "INTEGER", id_2: "VARCHAR", amount: "DECIMAL(12,2)", total: "DOUBLE", day: "DATE", at: "TIMESTAMP WITH TIME ZONE", ok: "BOOLEAN", big: "BIGINT", f: "DOUBLE", old: "DATE" });
      const read = (await t.store.query(res.json().result.fileId, 'SELECT CAST(old AS VARCHAR) AS old, epoch("at") AS "at", CAST(big AS VARCHAR) AS big, amount FROM data ORDER BY id', { orgId: "org1" })).rows;
      assert.equal(read[0].old, "0044-03-15 (BC)", "a date before the year 1 keeps its era");
      assert.equal(read[0].at, Date.UTC(2026, 9, 5, 5, 45) / 1000, "a moment keeps its offset");
      assert.equal(read[0].big, "9007199254740993", "a whole number past 2^53 keeps every digit");
      assert.equal(read[0].amount, "1250.10");
      await t.close();
    }

    // a failure part-way: still rolled back and given back
    {
      const fp = fakePool([async () => ({ rows: rowsA, fields }), async () => { throw new Error("canceling statement due to statement timeout"); }]);
      await assert.rejects(collect(postgresCursorResults(fp.pool), "SELECT * FROM sales"), /statement timeout/);
      assert.equal(fp.calls[fp.calls.length - 1].text, "ROLLBACK");
      assert.deepEqual(fp.released, [true]);
    }
    // a statement that fails to start: rolled back too
    {
      const fp = fakePool([], { failOn: /^DECLARE/ });
      await assert.rejects(collect(postgresCursorResults(fp.pool), "SELECT oops"), /syntax error/);
      assert.deepEqual(fp.calls.map((c) => c.text).slice(-2), ["DECLARE toolplex_result NO SCROLL CURSOR FOR\nSELECT oops\n", "ROLLBACK"]);
      assert.deepEqual(fp.released, [true]);
    }
    // a connection that cannot roll back is not given back to the pool
    {
      const fp = fakePool([async () => ({ rows: [], fields })], { rollbackFails: true });
      await collect(postgresCursorResults(fp.pool), "SELECT 1");
      assert.equal(fp.released.length, 1);
      assert.ok(fp.released[0] instanceof Error, "released as broken");
    }
    // a query that matches nothing is still a table with its columns
    {
      const fp = fakePool([async () => ({ rows: [], fields })]);
      const out = await collect(postgresCursorResults(fp.pool), "SELECT * FROM sales WHERE false");
      assert.equal(out.length, 1);
      assert.equal(out[0].rows.length, 0);
      assert.equal(out[0].columns?.length, fields.length);
    }
    // a reader that stops early: rolled back and given back
    {
      const fp = fakePool([async () => ({ rows: rowsA, fields }), async () => ({ rows: rowsA, fields })]);
      for await (const b of postgresCursorResults(fp.pool)("SELECT * FROM sales", { batchRows: 2, timeoutMs: 1000, signal: new AbortController().signal })) {
        assert.ok(b.rows.length > 0);
        break;
      }
      assert.equal(fp.calls[fp.calls.length - 1].text, "ROLLBACK");
      assert.deepEqual(fp.released, [true]);
    }
    // more than one statement, or anything but one SELECT, is refused before a connection is taken
    for (const bad of ["SELECT 1 AS a$$, 2 AS b; COMMIT; DELETE FROM victim WHERE id = 1; SELECT 1 AS c$$", "DELETE FROM victim", "SELECT 1; SELECT 2"]) {
      const fp = fakePool([]);
      await assert.rejects(collect(postgresCursorResults(fp.pool), bad), /single SQL statement|one SELECT|changes nothing/);
      assert.equal(fp.calls.length, 0, bad);
      assert.equal(fp.released.length, 0);
    }
    // a lock the query takes for the session goes with the connection: it is closed, not pooled
    {
      const fp = fakePool([async () => ({ rows: [["t"]], fields: [{ name: "pg_advisory_lock", dataTypeID: 16 }] })]);
      await collect(postgresCursorResults(fp.pool), "SELECT pg_advisory_lock(4242)");
      assert.deepEqual(fp.released, [true]);
    }
    // stopped while a FETCH is running: cancelled over a second connection, rolled back, given back
    {
      const ac = new AbortController();
      let fail!: (e: Error) => void;
      const fp = fakePool([async () => ({ rows: rowsA, fields }), () => new Promise((_, reject) => (fail = reject))]);
      const it = postgresCursorResults(fp.pool)("SELECT * FROM sales", { batchRows: 2, timeoutMs: 1000, signal: ac.signal })[Symbol.asyncIterator]();
      assert.equal((await it.next()).done, false);
      const second = it.next();
      await tick(10);
      ac.abort(new Error("time is up"));
      await tick(10);
      assert.deepEqual(fp.cancels, [4242], "the running statement is cancelled by its backend's pid");
      fail(new Error("canceling statement due to user request"));
      await assert.rejects(second, /user request/);
      assert.equal(fp.calls[fp.calls.length - 1].text, "ROLLBACK");
      assert.deepEqual(fp.released, [undefined, true], "the one that only cancelled is given back; the one that ran the query is closed");
    }
  }

  console.log("results: ok");
} finally {
  await rm(root, { recursive: true, force: true });
}
