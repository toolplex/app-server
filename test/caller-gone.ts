// What a request makes after its caller has gone is not kept. Over a real
// connection the caller hangs up while the server is still working; when the
// work is done, the workbook, artifact or upload it made is deleted, and a
// result adopted in place is a result again. An upload with its own id is
// kept, for the retry that names it.
// Run: npx tsx test/caller-gone.ts
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import Fastify from "fastify";
import multipart from "@fastify/multipart";

import { FileStore } from "../src/files/store.js";
import { registerFileRoutes } from "../src/routes/files.js";
import type { AppServerConfig } from "../src/types.js";

const dir = await mkdtemp(join(process.cwd(), ".tp-test-caller-gone-"));
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const who = { "x-toolplex-user-id": "u1", "x-toolplex-user-email": "u1@example.com", "x-toolplex-org-id": "org1" };

try {
  const store = new FileStore({ enabled: true, dir, minFreeBytes: 0 }, { isolate: false });
  await store.init();
  // Each method below waits, once it has done its work, until the test lets it answer.
  let gate: Promise<void> = Promise.resolve();
  let open: () => void = () => {};
  const hold = () => {
    gate = new Promise<void>((r) => (open = r));
  };
  const patched = store as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  for (const name of ["renderXlsx", "materialize", "materializeDatasets", "adopt", "ingest"]) {
    const inner = patched[name].bind(store);
    patched[name] = async (...args: unknown[]) => {
      const out = await inner(...args);
      await gate;
      return out;
    };
  }
  const app = Fastify();
  await app.register(multipart);
  await app.register(async (scope) => registerFileRoutes(scope, {} as AppServerConfig, store));
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as AddressInfo;
  const records = async () => (await readdir(dir)).filter((e) => /^[0-9a-f-]{36}\.json$/.test(e)).sort();

  /** Send a request, hang up while the server works, then let the server finish. */
  const hangUp = async (path: string, body: string, headers: Record<string, string>) => {
    hold();
    const req = http.request({ port, host: "127.0.0.1", method: "POST", path, headers: { ...who, ...headers, "content-length": String(Buffer.byteLength(body)) } });
    req.on("error", () => {});
    req.end(body);
    await tick(300); // the work is done and waits to answer
    req.destroy(); // the caller gives up
    await tick(100);
    open();
    await tick(300);
  };
  const json = { "content-type": "application/json" };

  const start = await records();
  await hangUp("/documents", JSON.stringify({ spec: { title: "late", sheets: [{ name: "S", source: { rows: [{ a: 1 }] } }] } }), json);
  assert.deepEqual(await records(), start, "a workbook built for no one is not kept");
  await hangUp("/artifacts", JSON.stringify({ rows: [{ a: 1 }, { a: 2 }] }), json);
  assert.deepEqual(await records(), start, "nor an artifact");
  await hangUp("/artifacts", JSON.stringify({ datasets: [{ name: "d", rows: [{ a: 1 }] }] }), json);
  assert.deepEqual(await records(), start, "nor a composite");
  await hangUp("/files/raw", JSON.stringify({ filename: "note.pdf", mimeType: "application/octet-stream", dataBase64: Buffer.from("not really a pdf").toString("base64") }), json);
  assert.deepEqual(await records(), start, "nor an upload without an id of its own");
  const uploadId = "0f8fad5b-d9cb-469f-a165-70867728950e";
  await hangUp("/files/raw", JSON.stringify({ filename: "note.pdf", mimeType: "application/octet-stream", dataBase64: Buffer.from("not really a pdf").toString("base64") }), { ...json, "x-upload-id": uploadId });
  assert.deepEqual(await records(), [...start, `${uploadId}.json`].sort(), "an upload with its own id is kept for the retry that names it");

  // a result adopted in place for no one is a result again: removed in its time, adopted again if asked
  const staged = await store.stagingPath();
  await writeFile(staged, '{"a":"1"}\n');
  const result = await store.materializeResult({ path: staged, rowCount: 1, columns: [{ name: "a", type: "BIGINT" }] }, { userId: "u1", orgId: "org1" }, { keepMs: 60_000, waitMs: 1000 });
  await hangUp("/artifacts", JSON.stringify({ adopt: { fileId: result.fileId, tableName: "sales" } }), json);
  assert.equal(await store.sweepExpiredResults(Date.now() + 2 * 60_000), 1, "not pinned: removed in its time");

  // and an answer that someone is waiting for is still kept
  const kept = await app.inject({ method: "POST", url: "/documents", headers: who, payload: { spec: { title: "wanted", sheets: [{ name: "S", source: { rows: [{ a: 1 }] } }] } } });
  assert.equal(kept.statusCode, 200);
  assert.ok((await records()).includes(`${kept.json().manifest.fileId}.json`));

  await app.close();
  await store.close();
  console.log("caller-gone: ok");
} finally {
  await rm(dir, { recursive: true, force: true });
}
