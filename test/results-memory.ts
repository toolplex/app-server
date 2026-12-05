// A finished query result keeps none of its rows in memory, though the job
// itself is remembered for ten minutes: 300,000 rows streamed, and the heap
// afterwards within a few MB of where it began.
// Run: npx tsx test/results-memory.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import v8 from "node:v8";
import vm from "node:vm";

import { FileStore } from "../src/files/store.js";
import { ResultRunner } from "../src/analytics/results.js";
import type { ResultBatch } from "../src/analytics/lookups.js";

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;
const heapMb = (): number => {
  gc();
  gc();
  return process.memoryUsage().heapUsed / 1e6;
};

const dir = await mkdtemp(join(process.cwd(), ".tp-test-results-memory-"));
try {
  const store = new FileStore({ enabled: true, dir, minFreeBytes: 0 }, { isolate: false });
  await store.init();
  const batches = (count: number) =>
    async function* (): AsyncGenerator<ResultBatch> {
      for (let b = 0; b < count; b++) {
        const rows: Record<string, unknown>[] = [];
        for (let i = 0; i < 5000; i++) {
          const g = b * 5000 + i;
          rows.push({ id: g, store: `Store ${g % 5000}`, code: String(g % 10000).padStart(5, "0"), h: `${g}-abcdefghijklmnopqrstuvwxyz` });
        }
        yield { rows };
      }
    };
  const who = { userId: "u1", orgId: "o1" };
  const run = async (count: number) => {
    const runner = new ResultRunner(store, { check: () => null, stream: batches(count) }, { tools: ["execute_sql"], maxRows: 2_000_000, timeoutMs: 300_000, keepMinutes: 60 });
    const job = await runner.start("SELECT 1", "execute_sql", who);
    const done = await runner.wait(job.id, who, 300_000);
    assert.equal(done.status, "done", JSON.stringify(done.error));
    return { runner, done };
  };
  await run(2); // warm: the database library, the first file
  const before = heapMb();
  const { runner, done } = await run(60);
  assert.equal(done.result?.rowCount, 300_000);
  const after = heapMb();
  const grew = after - before;
  console.log(`heap before ${before.toFixed(1)} MB, after a 300,000-row result whose job is still known ${after.toFixed(1)} MB (+${grew.toFixed(1)} MB)`);
  assert.ok(grew < 15, `a finished result keeps ${grew.toFixed(1)} MB of its rows in memory`);
  assert.equal(runner.get(done.id, who).status, "done", "and the job is still remembered");
  await store.close();
  console.log("results-memory: ok");
} finally {
  await rm(dir, { recursive: true, force: true });
}
