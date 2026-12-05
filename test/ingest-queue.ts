// Turns at ingesting, over HTTP: a workbook build that finds every turn
// taken waits in a short line instead of being refused at once; a full line
// and a wait that runs out are still answered 503 "busy".
// Run: npx tsx test/ingest-queue.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import Fastify from "fastify";

import { FileStore, IngestQueue } from "../src/files/store.js";
import { registerFileRoutes } from "../src/routes/files.js";
import type { AppServerConfig } from "../src/types.js";

// The store refuses a dir under the OS temp dir, so the scratch lives under cwd.
const dir = await mkdtemp(join(process.cwd(), ".tp-test-ingest-queue-"));

/** A store whose workbook builds wait, while holding their turn, until the test lets each one go. */
function gatedStore(sub: string, files: { ingestWaitMs?: number; maxQueuedIngests?: number }) {
  const store = new FileStore({ enabled: true, dir: join(dir, sub), minFreeBytes: 0, maxConcurrentIngests: 1, ...files }, { isolate: false });
  const gates: Array<() => void> = [];
  const held: Promise<void>[] = [];
  const inner = (store as unknown as { resolveSource: (...a: unknown[]) => Promise<unknown> }).resolveSource.bind(store);
  (store as unknown as { resolveSource: (...a: unknown[]) => Promise<unknown> }).resolveSource = async (...args: unknown[]) => {
    held.push(new Promise<void>((open) => gates.push(open)));
    await held[held.length - 1];
    return inner(...args);
  };
  return { store, gates };
}

async function serve(store: FileStore) {
  await store.init();
  const app = Fastify();
  await app.register(async (scope) => registerFileRoutes(scope, {} as AppServerConfig, store));
  return app;
}

const spec = (title: string) => ({ spec: { title, sheets: [{ name: "Sheet", source: { rows: [{ item: "a", qty: 1 }] } }] } });
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

try {
  // 1. One turn, two builds at once: the second waits for the first and succeeds.
  {
    const { store, gates } = gatedStore("one", { ingestWaitMs: 10_000 });
    const app = await serve(store);
    const first = app.inject({ method: "POST", url: "/documents", payload: spec("first") });
    await tick(50);
    assert.equal(gates.length, 1, "the first build is running");
    let secondDone = false;
    const second = app.inject({ method: "POST", url: "/documents", payload: spec("second") }).then((r) => ((secondDone = true), r));
    await tick(150);
    assert.equal(secondDone, false, "the second waits while the first holds the only turn");
    assert.equal(gates.length, 1, "and has not started building");
    assert.deepEqual((store as unknown as { ingests: IngestQueue }).ingests.state, { active: 1, queued: 1 });
    gates[0]();
    assert.equal((await first).statusCode, 200);
    await tick(50);
    assert.equal(gates.length, 2, "the second starts when the first ends");
    gates[1]();
    const r2 = await second;
    assert.equal(r2.statusCode, 200, r2.body);
    assert.equal(r2.json().manifest.filename, "second.xlsx");
    assert.deepEqual((store as unknown as { ingests: IngestQueue }).ingests.state, { active: 0, queued: 0 });
    await app.close();
    await store.close();
  }

  // 2. The line is full: one more is answered busy at once, without waiting.
  {
    const { store, gates } = gatedStore("full", { ingestWaitMs: 10_000, maxQueuedIngests: 1 });
    const app = await serve(store);
    const first = app.inject({ method: "POST", url: "/documents", payload: spec("first") });
    await tick(50);
    const second = app.inject({ method: "POST", url: "/documents", payload: spec("second") });
    await tick(50);
    const started = Date.now();
    const third = await app.inject({ method: "POST", url: "/documents", payload: spec("third") });
    assert.equal(third.statusCode, 503);
    assert.match(third.json().error, /busy/);
    assert.ok(Date.now() - started < 1000, "refused at once");
    gates[0]();
    await first;
    await tick(50);
    gates[1]();
    assert.equal((await second).statusCode, 200);
    await app.close();
    await store.close();
  }

  // 3. The wait runs out: busy, and the turn is still served to the next in line afterwards.
  {
    const { store, gates } = gatedStore("expiry", { ingestWaitMs: 200 });
    const app = await serve(store);
    const first = app.inject({ method: "POST", url: "/documents", payload: spec("first") });
    await tick(50);
    const started = Date.now();
    const second = await app.inject({ method: "POST", url: "/documents", payload: spec("second") });
    const waited = Date.now() - started;
    assert.equal(second.statusCode, 503);
    assert.equal(second.json().error, "Server is busy processing other work. Please retry in a moment.");
    assert.ok(waited >= 180 && waited < 2000, `waited ${waited} ms`);
    assert.deepEqual((store as unknown as { ingests: IngestQueue }).ingests.state, { active: 1, queued: 0 }, "the one that gave up has left the line");
    gates[0]();
    assert.equal((await first).statusCode, 200);
    const third = app.inject({ method: "POST", url: "/documents", payload: spec("third") });
    await tick(50);
    gates[1]();
    assert.equal((await third).statusCode, 200, "a turn given up is not lost");
    await app.close();
    await store.close();
  }

  // 4. The line itself: first come first served, and a newcomer never takes a turn handed on.
  {
    const q = new IngestQueue(1, 5);
    const order: string[] = [];
    const a = await q.acquire({ maxWaitMs: 1000, busy: "busy" });
    const b = q.acquire({ maxWaitMs: 1000, busy: "busy" }).then((r) => (order.push("b"), r));
    const c = q.acquire({ maxWaitMs: 1000, busy: "busy" }).then((r) => (order.push("c"), r));
    a();
    const d = q.acquire({ maxWaitMs: 1000, busy: "busy" }).then((r) => (order.push("d"), r));
    (await b)();
    (await c)();
    (await d)();
    assert.deepEqual(order, ["b", "c", "d"]);
    assert.deepEqual(q.state, { active: 0, queued: 0 });
    // 0 ms of waiting answers busy at once, as before there was a line.
    const held = await q.acquire({ maxWaitMs: 0, busy: "busy" });
    await assert.rejects(q.acquire({ maxWaitMs: 0, busy: "now busy" }), /now busy/);
    // a waiter that is not counted does not take a place in the line
    const small = new IngestQueue(1, 0);
    const h = await small.acquire({ maxWaitMs: 1000, busy: "busy" });
    await assert.rejects(small.acquire({ maxWaitMs: 1000, busy: "full" }), /full/);
    const uncounted = small.acquire({ maxWaitMs: 1000, busy: "busy", counted: false });
    h();
    (await uncounted)();
    // an abort leaves the line with its reason
    const ac = new AbortController();
    const aborted = q.acquire({ maxWaitMs: 5000, busy: "busy", signal: ac.signal });
    ac.abort(new Error("stopped"));
    await assert.rejects(aborted, /stopped/);
    assert.deepEqual(q.state, { active: 1, queued: 0 });
    held();
  }
  console.log("ingest-queue: ok");
} finally {
  await rm(dir, { recursive: true, force: true });
}
