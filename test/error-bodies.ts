// A handler that fails must never hand its internal message to the caller,
// on any route, whether the server keeps files (the default) or not: a 5xx
// says only that the handler failed, and the detail goes to the log. A 4xx
// is the caller's to fix and keeps its words.
//   npx tsx test/error-bodies.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import Fastify from "fastify";
import { registerAppPages } from "../src/index.js";
import type { AppServerConfig, PageDefinition } from "../src/types.js";

const SECRET = "secret internal detail";
const GENERIC = "Internal server error in app-server handler";
let passed = 0;
const fail = (): never => {
  throw new Error(SECRET);
};

for (const filesOn of [true, false]) {
  const label = filesOn ? "files on" : "files off";
  const dir = await mkdtemp(join(homedir(), ".tp-error-bodies-test-"));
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
    // Routes that answer for themselves are unchanged.
    const missing = await server.inject({ method: "GET", url: "/data/nope", headers: auth });
    assert.deepEqual([missing.statusCode, missing.json()], [404, { error: 'Resource "nope" not found' }], label);
    passed += 7;
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}
console.log(`error-bodies: ok — ${passed} checks passed`);
