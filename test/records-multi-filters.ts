// A filter declared `multiple` on a page that shows an app's records: a list
// on a column is any of its values, each compared as one value would be (a
// month on a date column is the whole month); a list cannot bound a range or
// be searched for; and the values are always bound, never written into SQL.
//   npx tsx test/records-multi-filters.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { RecordsDatabase, conditions, type RecordFilters } from "../src/apps/records/database.js";
import { bindAppRecords, appRecords, type RunningRecords } from "../src/apps/records/resource.js";
import type { RecordProjection, RecordsSource } from "../src/apps/records/types.js";

const dir = await mkdtemp(join(homedir(), ".tp-records-multi-filters-test-"));
let passed = 0;
const same = (actual: unknown, expected: unknown, label: string): void => {
  assert.deepEqual(actual, expected, label);
  passed++;
};

// Twelve orders, one a month through 2026, across three regions.
const REGIONS = ["North", "South", "East"];
const orders = Array.from({ length: 12 }, (_, i) => ({
  record_id: `o${String(i + 1).padStart(2, "0")}`,
  region: REGIONS[i % 3],
  amount: (i + 1) * 100,
  due: `2026-${String(i + 1).padStart(2, "0")}-15`,
}));
const source: RecordsSource = {
  tables: [
    {
      name: "orders",
      label: "Orders",
      grain: "record",
      key: "record_id",
      columns: [
        { name: "record_id", type: "text", label: "Order", system: true },
        { name: "region", type: "text", label: "Region" },
        { name: "amount", type: "number", label: "Amount" },
        { name: "due", type: "date", label: "Due" },
      ],
    },
  ],
  version: "1",
  about: "orders, for a test",
  noun: { one: "order", many: "orders" },
  identity: () => "test",
  expected: () => orders.map((o) => ({ id: o.record_id, signature: "1" })),
  signature: () => "1",
  project: async (id): Promise<RecordProjection | null> => {
    const o = orders.find((x) => x.record_id === id);
    return o ? { id, signature: "1", rows: { orders: [o] } } : null;
  },
  changedAt: () => new Date().toISOString(),
  changes: () => [],
  mark: () => ({ run: "only", high: 0 }),
  continues: () => true,
};

const db = new RecordsDatabase(source, { dir, timezone: "UTC", log: () => {}, retryMs: 150, reopenMs: 150 });
const total = async (filters: RecordFilters): Promise<number> => (await db.page("orders", { page: 1, pageSize: 50, filters })).total;
const byRegion = (r: string): number => orders.filter((o) => o.region === r).length;

try {
  same(await total({}), 12, "every order");

  // A list on a column: any of its values.
  same(await total({ region: ["North", "South"] }), byRegion("North") + byRegion("South"), "two regions");
  same(await total({ region: ["North"] }), await total({ region: "North" }), "a list of one is that value");
  same(await total({ region: [] }), 12, "an empty list is no filter");
  same(await total({ region: ["", " "] }), 12, "a list of blanks is no filter");
  same(await total({ region: ["north", "SOUTH"] }), byRegion("North") + byRegion("South"), "each value compared as one value is (case and spaces aside)");
  same(await total({ amount: ["100", "1200", "not a number"] }), 2, "numbers; a value that cannot be a number matches nothing");
  same(await total({ region: ["North", "South"], amount: ["100", "200", "300"] }), 2, "two lists: both hold");

  // Months on a date column are whole months; days are days.
  same(await total({ due: ["2026-03", "2026-06", "2026-09"] }), 3, "three months");
  same(await total({ due: ["2026-03", "2026-06-15"] }), 2, "a month and a day");
  same(await total({ due: ["2026-03", "2025-03"] }), 1, "the same month in two years");
  same(await total({ due: ["2026-02-14", "2026-06-01"] }), 0, "days with no orders");

  // A list cannot bound a range or be searched for.
  same(await total({ due_from: ["2026-01", "2026-06"] }), 0, "a list on _from matches nothing");
  same(await total({ due_to: ["2026-01", "2026-06"] }), 0, "a list on _to matches nothing");
  same(await total({ q: ["North", "South"] }), 0, "a list on q matches nothing");
  same(await total({ due_from: ["2026-06"] }), 7, "a list of one on _from is that value");
  same(conditions(db.relation("orders")!, { due_from: ["2026-01", "2026-06"] }, undefined).where, "WHERE FALSE", "_from: FALSE");
  same(conditions(db.relation("orders")!, { q: ["a", "b"] }, undefined).where, "WHERE FALSE", "q: FALSE");
  same(await total({ elsewhere: ["a", "b"] }), 12, "a list on a key that is not a column here belongs to another section");

  // Injection: values are bound parameters, so SQL in a value is a value.
  const hostile = ["x' OR '1'='1", "North'); DROP TABLE orders; --", "\" OR 1=1 --", "North\\' OR 1=1"];
  same(await total({ region: hostile }), 0, "values that look like SQL match nothing");
  const built = conditions(db.relation("orders")!, { region: hostile }, undefined);
  for (const bad of ["'1'='1", "DROP", "1=1", "--"]) assert.ok(!built.where.includes(bad), `"${bad}" is not in the SQL: ${built.where}`);
  passed++;
  same(built.where.match(/\?/g)?.length, built.values.length, "one ? per bound value");
  same(built.values, hostile.map((v) => v.trim()), "the values are bound as they were sent");
  same(await total({}), 12, "the table is all still there");

  // count() reads the same lists.
  same((await db.count("orders", { region: ["North", "South"] })).rows, byRegion("North") + byRegion("South"), "count");

  // Through a page's resource: a key declared multiple is decoded; one that
  // is not stays one literal value.
  const running: RunningRecords = {
    title: "Orders",
    noun: { one: "order", many: "orders" },
    runtime: { database: db, changedAt: async () => new Date().toISOString() } as unknown as RunningRecords["runtime"],
    relation: () => db.relation("orders")!,
  };
  const declared = bindAppRecords({ orders: appRecords("sales") }, () => running, new Map([["region", 50]]));
  const undeclared = bindAppRecords({ orders: appRecords("sales") }, () => running);
  const list = '["North","South"]';
  same((await declared.orders.fetch({ page: 1, pageSize: 50, filters: { region: list } })).total, byRegion("North") + byRegion("South"), "declared: both regions");
  same((await undeclared.orders.fetch({ page: 1, pageSize: 50, filters: { region: list } })).total, 0, "not declared: the string is one value");
  same((await declared.orders.fetch({ page: 1, pageSize: 50, filters: { region: "[draft" } })).total, 0, "a value that is not a list is one value");
  same((await declared.orders.context!({ filters: { region: list } })).summary.startsWith(`${byRegion("North") + byRegion("South")} orders`), true, "context counts with the list");

  console.log(`records-multi-filters: ok — ${passed} checks passed`);
} catch (err) {
  console.error("TEST FAILED", err);
  process.exitCode = 1;
} finally {
  await db.close().catch(() => {});
  await rm(dir, { recursive: true, force: true });
}
