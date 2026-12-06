// A handler that fails must never hand its internal message to the caller,
// on any route, whether the server keeps files (the default) or not: a 5xx
// says only that the handler failed, and the detail goes to the log. A 4xx
// is the caller's to fix and keeps its words, and so do this server's own
// errors (records, file store, query processes), which are written for
// people, at any status.
//   npx tsx test/error-bodies.ts
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import Fastify from "fastify";
import { registerAppPages } from "../src/index.js";
import { RecordsError } from "../src/apps/records/statement.js";
import { FileStoreError } from "../src/files/values.js";
import { QueryProcessError, QueryProcesses } from "../src/sandbox/supervisor.js";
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
      level: "error",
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
console.log(`error-bodies: ok — ${passed} checks passed`);
