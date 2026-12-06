// A handler that fails must never hand its internal message to the caller,
// on any route, whether the server keeps files (the default) or not: a 5xx
// says only that the handler failed, and the detail goes to the log. A 4xx
// is the caller's to fix and keeps its words, and so do this server's own
// errors (records, file store, query processes), which are written for
// people, at any status.
//   npx tsx test/error-bodies.ts
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import Fastify from "fastify";
import { registerAppPages } from "../src/index.js";
import { RecordsError } from "../src/apps/records/statement.js";
import { FileStoreError } from "../src/files/values.js";
import { QueryProcessError, QueryProcesses } from "../src/sandbox/supervisor.js";
import { FileStore } from "../src/files/store.js";
import { registerFileRoutes } from "../src/routes/files.js";
import { registerResultRoutes } from "../src/routes/results.js";
import { ResultRunner } from "../src/analytics/results.js";
import type { ResultStream } from "../src/analytics/lookups.js";
import type { AppServerConfig, PageDefinition } from "../src/types.js";

const SECRET = "secret internal detail";
const GENERIC = "Internal server error in app-server handler";
const LOADING = "The records are still being loaded. Try again in a moment.";
const BUSY = "Too many queries are running. Try again in a moment.";
const FULL = "The file store is out of room.";
// A path on this machine, as a system or database error names one.
const DISK = "/srv/app-data/private";
let passed = 0;
const fail = (): never => {
  throw new Error(SECRET);
};

for (const filesOn of [true, false]) {
  const label = filesOn ? "files on" : "files off";
  const dir = await mkdtemp(join(homedir(), ".tp-error-bodies-test-"));
  // A query process whose database does not load, and says where it looked.
  const worker = join(dir, "cannot-load.mjs");
  await writeFile(worker, `process.send({ t: "failed", message: "the database could not be loaded in it: dlopen(${DISK}/libduckdb.so): no such library" }, () => process.exit(1));`);
  const processes = new QueryProcesses({ workerPath: worker });
  const logged: string[] = [];
  const server = Fastify({
    logger: {
      level: "warn",
      stream: new Writable({
        write(chunk, _enc, done) {
          logged.push(String(chunk));
          done();
        },
      }),
    },
  });
  // /pages builds the page list on the first request; a page that fails to
  // serialize then is a failure of that route.
  let armed = false;
  const failingPage = { title: "Failing", sections: [{ type: "card-row", source: "ok" }] } as unknown as PageDefinition;
  Object.defineProperty(failingPage, "description", {
    enumerable: true,
    get: () => (armed ? fail() : "fine at startup"),
  });
  const config: AppServerConfig = {
    authToken: "t",
    isolateQueries: false,
    files: filesOn ? { dir, minFreeBytes: 0 } : { enabled: false },
    pages: {
      boom: {
        title: "Boom",
        filters: [{ key: "region", type: "dropdown", multiple: true, options: ["North", "South"], max_selected: 2 }],
        context: async () => fail(),
        sections: [{ type: "table", source: "boom", rowKey: "id", downloadable: true, columns: [{ key: "id", label: "Id" }] }],
        actions: [{ label: "Boom", action: "boom" }],
      } as unknown as PageDefinition,
      failing: failingPage,
    },
    resources: {
      boom: { fetch: async () => fail(), context: async () => fail() },
      ok: { fetch: async () => ({ rows: [], total: 0 }) },
      // This server's own errors, written for people.
      loading: { fetch: async () => { throw new RecordsError(503, LOADING); } },
      busy: { fetch: async () => { throw new QueryProcessError(503, BUSY, "busy"); } },
      full: { fetch: async () => { throw new FileStoreError(507, FULL, "DISK_FULL"); } },
      // The same classes wrap an unexpected error at 500, words and all: never sent.
      wrapped: { fetch: async () => { throw new RecordsError(500, `${SECRET}: an unexpected failure`); } },
      wrappedFile: { fetch: async () => { throw new FileStoreError(500, `${SECRET}: an unexpected failure`); } },
      // Anything else that fails with a 5xx keeps its status, not its words.
      upstream: { fetch: async () => { throw Object.assign(new Error(`${SECRET}: upstream refused`), { statusCode: 503 }); } },
      // A query process that cannot be started: what the system said is for the log.
      noProcess: { fetch: async () => processes.run("say", "x", { timeoutMs: 5_000, memoryMb: 64, who: "a test", sql: "x" }) },
      // Words for the caller, at 4xx, that name a path on this machine.
      queryFailed: { fetch: async () => { throw new RecordsError(400, `Query failed: IO Error: Cannot open file "${DISK}/records.duckdb": No such file or directory`); } },
      osError: { fetch: async () => { throw Object.assign(new Error(`ENOENT: no such file or directory, open '${DISK}/a.json'`), { code: "ENOENT", statusCode: 404 }); } },
      // What a database driver throws: a code and words of its own, no status.
      database: { fetch: async () => { throw Object.assign(new Error(`relation "${SECRET}" does not exist`), { code: "42P01", severity: "ERROR", routine: "parserOpenTable" }); } },
    },
    actions: { boom: async () => fail() },
  };
  await server.register(registerAppPages, config);
  await server.ready();
  armed = true;

  const auth = { authorization: "Bearer t" };
  const requests: { what: string; send: () => Promise<{ statusCode: number; body: string; json: () => any }> }[] = [
    { what: "GET /data", send: () => server.inject({ method: "GET", url: "/data/boom", headers: auth }) },
    { what: "GET /download", send: () => server.inject({ method: "GET", url: "/download/boom", headers: auth }) },
    { what: "GET /context/:resource", send: () => server.inject({ method: "GET", url: "/context/boom", headers: auth }) },
    { what: "GET /context/page", send: () => server.inject({ method: "GET", url: "/context/page/boom", headers: auth }) },
    { what: "POST /actions", send: () => server.inject({ method: "POST", url: "/actions/boom", headers: auth, payload: { ids: [] } }) },
    { what: "GET /pages", send: () => server.inject({ method: "GET", url: "/pages", headers: auth }) },
    { what: "GET /pages/:pageId", send: () => server.inject({ method: "GET", url: "/pages/boom", headers: auth }) },
  ];
  if (filesOn) {
    requests.push(
      { what: "POST /snapshots/estimate", send: () => server.inject({ method: "POST", url: "/snapshots/estimate", headers: auth, payload: { pageId: "boom" } }) },
      { what: "POST /snapshots", send: () => server.inject({ method: "POST", url: "/snapshots", headers: auth, payload: { pageId: "boom" } }) },
    );
  }
  try {
    for (const { what, send } of requests) {
      const res = await send();
      // The estimate swallows a resource that cannot count (null), by design.
      if (what === "POST /snapshots/estimate") {
        assert.equal(res.statusCode, 200, `${label}, ${what}`);
        assert.equal(res.json().totals.boom, null, `${label}, ${what}`);
      } else {
        assert.equal(res.statusCode, 500, `${label}, ${what}: ${res.body}`);
        if (what.startsWith("POST /snapshots")) {
          // The file routes have always had a handler of their own.
          assert.deepEqual(res.json(), { error: "Internal server error" }, `${label}, ${what}: says it failed`);
        } else {
          // The shape Fastify's own replies had, with nothing of the handler's in it.
          assert.deepEqual(res.json(), { statusCode: 500, error: GENERIC, message: GENERIC }, `${label}, ${what}: says it failed`);
        }
      }
      assert.ok(!res.body.includes(SECRET), `${label}, ${what}: the body never holds the internal message: ${res.body}`);
      passed += 2;
    }
    assert.ok(logged.some((l) => l.includes(SECRET)), `${label}: the detail is in the log`);
    passed++;

    // A 4xx is the caller's to fix: its words, and its code, are sent.
    const tooMany = await server.inject({ method: "GET", url: `/data/boom?region=${encodeURIComponent('["North","South","East"]')}`, headers: auth });
    assert.equal(tooMany.statusCode, 400, label);
    // Its words in `error` and in `message`, beside `statusCode` and `code`: a
    // reader of Fastify's own { statusCode, code, error, message } finds them.
    const words = 'Filter "region" has 3 values; at most 2 may be chosen.';
    assert.deepEqual(tooMany.json(), { statusCode: 400, code: "too_many_values", error: words, message: words }, label);
    const action = await server.inject({ method: "POST", url: "/actions/boom", headers: auth, payload: { filters: { region: ["North", "South", "East"] } } });
    assert.deepEqual([action.statusCode, action.json().code], [400, "too_many_values"], `${label}: ${action.body}`);
    const badJson = await server.inject({ method: "POST", url: "/actions/boom", headers: { ...auth, "content-type": "application/json" }, payload: "{not json" });
    assert.equal(badJson.statusCode, 400, label);
    const why = badJson.json();
    assert.ok(typeof why.error === "string" && why.error.length > 0 && why.message === why.error && why.statusCode === 400 && typeof why.code === "string", `${label}: a body that is not JSON says why: ${badJson.body}`);
    // A 5xx of this server's own keeps its words and its status.
    const spoken = async (resource: string) => (await server.inject({ method: "GET", url: `/data/${resource}`, headers: auth })).json();
    assert.deepEqual(await spoken("loading"), { statusCode: 503, error: LOADING, message: LOADING }, `${label}: a records 503`);
    assert.deepEqual(await spoken("busy"), { statusCode: 503, error: BUSY, message: BUSY }, `${label}: a query-process 503`);
    assert.deepEqual(await spoken("full"), { statusCode: 507, code: "DISK_FULL", error: FULL, message: FULL }, `${label}: a file-store 507`);
    // Any other 5xx: its status, never its words or its code.
    const upstream = await server.inject({ method: "GET", url: "/data/upstream", headers: auth });
    assert.deepEqual([upstream.statusCode, upstream.json()], [503, { statusCode: 503, error: GENERIC, message: GENERIC }], `${label}: a plain 503`);
    const database = await server.inject({ method: "GET", url: "/data/database", headers: auth });
    assert.deepEqual([database.statusCode, database.json()], [500, { statusCode: 500, error: GENERIC, message: GENERIC }], `${label}: a database driver's error`);
    assert.ok(!upstream.body.includes(SECRET) && !database.body.includes(SECRET) && !database.body.includes("42P01"), `${label}: nothing of theirs is sent`);
    for (const r of ["wrapped", "wrappedFile"]) {
      const w = await server.inject({ method: "GET", url: `/data/${r}`, headers: auth });
      assert.deepEqual([w.statusCode, w.json()], [500, { statusCode: 500, error: GENERIC, message: GENERIC }], `${label}: ${r} at 500`);
      assert.ok(!w.body.includes(SECRET), `${label}: ${r} sends nothing of its own`);
    }
    passed += 8;

    // A path on this machine never reaches the body, at any status.
    const noProcess = await server.inject({ method: "GET", url: "/data/noProcess", headers: auth });
    const cannot = "A process to run queries in cannot be started.";
    assert.deepEqual([noProcess.statusCode, noProcess.json()], [503, { statusCode: 503, error: cannot, message: cannot }], `${label}: no query process`);
    assert.ok(logged.some((l) => l.includes(`${DISK}/libduckdb.so`)), `${label}: what the system said is in the log`);
    const queryFailed = await server.inject({ method: "GET", url: "/data/queryFailed", headers: auth });
    const failedWords = 'Query failed: IO Error: Cannot open file "(path)": No such file or directory';
    assert.deepEqual([queryFailed.statusCode, queryFailed.json()], [400, { statusCode: 400, error: failedWords, message: failedWords }], `${label}: a query's own error, without the path`);
    const osError = await server.inject({ method: "GET", url: "/data/osError", headers: auth });
    assert.deepEqual([osError.statusCode, osError.json().error], [404, "ENOENT: no such file or directory, open '(path)'"], `${label}: a system error at 404`);
    for (const r of [noProcess, queryFailed, osError]) assert.ok(!r.body.includes(DISK), `${label}: no path in ${r.body}`);
    passed += 5;

    if (filesOn) {
      // The file routes: the same rule, in their own shape.
      const who = { ...auth, "x-toolplex-user-id": "u1", "x-toolplex-user-email": "u1@example.com", "x-toolplex-org-id": "org1" };
      const upload = (name: string, content: Buffer) => {
        const boundary = "----tp-error-bodies";
        const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
        const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
        return server.inject({ method: "POST", url: "/files", headers: { ...who, "content-type": `multipart/form-data; boundary=${boundary}` }, payload: Buffer.concat([head, content, tail]) });
      };
      // A file the parser cannot read: what it said names the upload's place on disk.
      const unreadable = await upload("noise.csv", Buffer.from(Array.from({ length: 4000 }, (_, i) => (i * 37) % 256)));
      assert.equal(unreadable.statusCode, 422, `${label}: ${unreadable.body}`);
      assert.match(unreadable.json().error, /^Could not process file\. Check that it is a CSV, TSV or XLSX file/, label);
      assert.ok(!unreadable.body.includes(dir) && !unreadable.body.includes("/"), `${label}: no path in ${unreadable.body}`);
      assert.ok(logged.some((l) => l.includes(dir)), `${label}: what the parser said is in the log`);
      // A query's own error keeps its words, without a path on this machine.
      const ok = await upload("ok.csv", Buffer.from("a,b\n1,2\n"));
      const fileId = ok.json().manifest.fileId as string;
      const query = await server.inject({ method: "POST", url: `/files/${fileId}/query`, headers: who, payload: { sql: `SELECT CAST('${DISK}/x.txt' AS INTEGER)` } });
      assert.equal(query.statusCode, 400, `${label}: ${query.body}`);
      assert.match(query.json().error, /^Query failed: Conversion Error: Could not convert string '\(path\)' to INT32/, label);
      // A record that cannot be read: a 500, said only as that.
      await chmod(join(dir, `${fileId}.json`), 0o000);
      const record = await server.inject({ method: "GET", url: `/files/${fileId}/manifest`, headers: who });
      await chmod(join(dir, `${fileId}.json`), 0o644);
      assert.deepEqual([record.statusCode, record.json()], [500, { error: "Internal server error" }], `${label}: ${record.body}`);
      for (const r of [query, record]) assert.ok(!r.body.includes(DISK) && !r.body.includes(dir), `${label}: no path in ${r.body}`);
      passed += 8;
    }

    // Routes that answer for themselves are unchanged.
    const missing = await server.inject({ method: "GET", url: "/data/nope", headers: auth });
    assert.deepEqual([missing.statusCode, missing.json()], [404, { error: 'Resource "nope" not found' }], label);
    passed += 7;
  } finally {
    await processes.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}
// The results routes: a job that fails says what the plugin would say.
{
  const dir = await mkdtemp(join(homedir(), ".tp-error-bodies-results-"));
  const store = new FileStore({ enabled: true, dir, minFreeBytes: 0 }, { isolate: false });
  await store.init();
  const heard: string[] = [];
  let fails: Error = new Error("unset");
  // eslint-disable-next-line require-yield
  const stream: ResultStream = async function* () {
    throw fails;
  };
  const runner = new ResultRunner(store, { check: () => null, stream }, { tools: ["execute_sql"], maxRows: 1_000, timeoutMs: 10_000, keepMinutes: 5 }, (level, message) => void heard.push(`${level}: ${message}`));
  const app = Fastify();
  await app.register(async (scope) => {
    registerFileRoutes(scope, {} as AppServerConfig, store);
    registerResultRoutes(scope, runner, { answerWithinMs: 5_000 });
  });
  const who = { "x-toolplex-user-id": "u1", "x-toolplex-user-email": "u1@example.com", "x-toolplex-org-id": "org1" };
  const result = async (err: Error) => {
    fails = err;
    const res = await app.inject({ method: "POST", url: "/results", headers: who, payload: { sql: "SELECT 1", tool: "execute_sql" } });
    assert.ok(!res.body.includes(DISK), `results: no path in ${res.body}`);
    const { status, error, code } = res.json();
    return [res.statusCode, status, error, code];
  };
  try {
    assert.deepEqual(
      await result(new FileStoreError(500, `Could not read the file record: EACCES: permission denied, open '${DISK}/x.json'`)),
      [500, "failed", "Internal server error", undefined],
      "results: a store failure at 500",
    );
    assert.ok(heard.some((l) => l.includes(`${DISK}/x.json`)), "results: the detail is in the log");
    assert.deepEqual(
      await result(Object.assign(new Error(`invalid input syntax for type integer: "${DISK}/x"`), { code: "22P02" })),
      [422, "failed", 'The query failed in the database: invalid input syntax for type integer: "(path)". Nothing was saved.', "QUERY_ERROR"],
      "results: the query's own error, without the path",
    );
    assert.deepEqual(
      await result(new FileStoreError(422, `Column "a" could not be held as INTEGER: Could not convert string '${DISK}/x' to INT32. Nothing was saved.`)),
      [422, "failed", "Column \"a\" could not be held as INTEGER: Could not convert string '(path)' to INT32. Nothing was saved.", undefined],
      "results: a refusal's words, without the path",
    );
    passed += 7;
  } finally {
    await runner.close();
    await app.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
console.log(`error-bodies: ok — ${passed} checks passed`);
