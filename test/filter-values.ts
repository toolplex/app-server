// Several values for one filter key (a dropdown with `multiple: true`): the
// codec against the shared vectors, sqlIn, the startup rules, how a page's
// filters are sent, and every route a filter reaches (/data, /download,
// /context, /actions as JSON and multipart, /snapshots and its estimate).
// A page without `multiple` must see nothing change.
//   npx tsx test/filter-values.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import Fastify from "fastify";
import { DuckDBInstance } from "@duckdb/node-api";
import {
  FILTER_VALUE_LIMITS,
  FilterValueError,
  decodeFilterValues,
  encodeFilterValues,
  filterList,
  multiValueKeys,
  normalizeFilterBag,
  normalizeFilterValue,
  registerAppPages,
  sqlIn,
} from "../src/index.js";
import { serializeFilter } from "../src/routes/pages.js";
import { validateConfig } from "../src/validation.js";
import type { AppServerConfig, Filter, FetchRequest, PageDefinition } from "../src/types.js";

let passed = 0;
const check = (cond: unknown, label: string): void => {
  assert.ok(cond, label);
  passed++;
};
const same = (actual: unknown, expected: unknown, label: string): void => {
  assert.deepEqual(actual, expected, label);
  passed++;
};
const refused = (work: () => unknown, code: string, label: string): void => {
  assert.throws(work, (err: unknown) => err instanceof FilterValueError && err.code === code && err.statusCode === 400, label);
  passed++;
};

// ── The shared vectors ─────────────────────────────────────────────────────
interface Vectors {
  limits: { default_max_selected: number; max_selected_ceiling: number; max_value_length: number; max_encoded_length: number };
  encode: { name: string; values: string[]; encoded: string }[];
  decode: { name: string; raw: string; values?: string[]; error?: string }[];
  normalize: { name: string; input: unknown; max_selected?: number; canonical?: string; error?: string }[];
}
const vectors = JSON.parse(await readFile(new URL("./filter-values.vectors.json", import.meta.url), "utf8")) as Vectors;
same(
  vectors.limits,
  {
    default_max_selected: FILTER_VALUE_LIMITS.defaultMaxSelected,
    max_selected_ceiling: FILTER_VALUE_LIMITS.maxSelectedCeiling,
    max_value_length: FILTER_VALUE_LIMITS.maxValueLength,
    max_encoded_length: FILTER_VALUE_LIMITS.maxEncodedLength,
  },
  "the limits are the vectors' limits",
);
const sorted = (values: string[]): string[] => [...new Set(values.filter((v) => v !== ""))].sort();
for (const v of vectors.encode) {
  same(encodeFilterValues(v.values), v.encoded, `encode: ${v.name}`);
  // Round trips: the values come back canonical, and the encoding is stable.
  same(decodeFilterValues(v.encoded), sorted(v.values), `encode→decode: ${v.name}`);
  same(encodeFilterValues(decodeFilterValues(v.encoded)), v.encoded, `decode→encode: ${v.name}`);
  same(filterList({ k: v.encoded }, "k"), sorted(v.values), `filterList: ${v.name}`);
}
for (const v of vectors.decode) {
  if (v.error) refused(() => decodeFilterValues(v.raw), v.error, `decode: ${v.name}`);
  else same(decodeFilterValues(v.raw), v.values, `decode: ${v.name}`);
}
for (const v of vectors.normalize) {
  const max = v.max_selected ?? vectors.limits.default_max_selected;
  if (v.error) refused(() => normalizeFilterValue(v.input, max), v.error, `normalize: ${v.name}`);
  else same(normalizeFilterValue(v.input, max), v.canonical, `normalize: ${v.name}`);
}
check(vectors.encode.length >= 25 && vectors.decode.length >= 20 && vectors.normalize.length >= 20, "the vectors are all there");

// A value that starts with "[" but is not JSON ("[draft]") is that one value;
// filterList never throws, even where decode refuses (a list of numbers).
same(filterList({ status: "[draft]" }, "status"), ["[draft]"], "a single filter's value that starts with [");
same(filterList({ status: "[1,2]" }, "status"), ["[1,2]"], "filterList reads what decode refuses as one value");
same(filterList(undefined, "region"), [], "no filters");
same(filterList({}, "region"), [], "filter not set");
same(filterList({ region: "" }, "region"), [], "All");
same(filterList({}, "toString"), [], "a key that is only on the prototype is not a filter");

// The bag: only declared keys are touched; nothing at all changes for others.
const multi = new Map([["region", 3]]);
const plain = { status: "[draft]", other: '["b","a"]' };
check(normalizeFilterBag(plain, multi) === plain, "a bag without a multiple key is the same object");
same(normalizeFilterBag({ region: ["South", "North"], status: "open" }, multi), { region: '["North","South"]', status: "open" }, "a list is encoded");
same(normalizeFilterBag({ region: '["South","North","North"]' }, multi), { region: '["North","South"]' }, "a list string is made canonical");
// One value goes on exactly as sent, whichever form it came in: a page that
// declares the same key single may compare the whole string.
for (const one of ["[Unassigned]", '["[Unassigned]"]', '["North","North"]', "North"]) {
  const bag = { region: one };
  check(normalizeFilterBag(bag, multi) === bag, `one value as sent: ${one}`);
}
same(normalizeFilterBag({ region: ["North"] }, multi), { region: "North" }, "one value in a JSON list is encoded");
same(normalizeFilterBag({ region: "[]" }, multi), { region: "" }, "no values is All");
refused(() => normalizeFilterBag({ region: "[" + "x".repeat(500) }, multi), "value_too_long", "one value is still held to the limits");
same(normalizeFilterBag({ region: "" }, multi), { region: "" }, "All stays as sent");
same(normalizeFilterBag(undefined, multi), undefined, "no filters");
assert.throws(() => normalizeFilterBag({ region: ["a", "b", "c", "d"] }, multi), (err: unknown) => err instanceof FilterValueError && err.key === "region" && /Filter "region" has 4 values; at most 3/.test(err.message));
passed++;
same(
  [...multiValueKeys({
    a: { filters: [{ key: "region", multiple: true, max_selected: 5 }, { key: "status" }] },
    b: { filters: [{ key: "region", multiple: true, max_selected: 20 }, { key: "sku", multiple: true }] },
    c: {},
  })],
  [["region", 20], ["sku", 50]],
  "multiple keys from every page, the largest max_selected",
);

// ── sqlIn ──────────────────────────────────────────────────────────────────
same(sqlIn("region", ["North", "South"], "sqlite"), { sql: "region IN (?, ?)", params: ["North", "South"] }, "sqlite");
same(sqlIn("s.region", ["North", "South", "East"], "duckdb"), { sql: "s.region IN (?, ?, ?)", params: ["North", "South", "East"] }, "duckdb");
same(sqlIn("region", ["North", "South"], "postgres"), { sql: "region = ANY($1::text[])", params: [["North", "South"]] }, "postgres");
same(sqlIn("region", ["North"], "postgres", 4), { sql: "region = ANY($4::text[])", params: [["North"]] }, "postgres, a later parameter");
for (const d of ["sqlite", "duckdb", "postgres"] as const) same(sqlIn("region", [], d), { sql: "1=1", params: [] }, `${d}: no values is no filter`);
for (const bad of ["region; DROP TABLE t", "region) OR (1=1", "", "1region", 'region"', "a.b.c", "region --", "re gion", "region/*", "\"region\""]) {
  assert.throws(() => sqlIn(bad, ["North"], "sqlite"), /not a plain column name/, `identifier ${JSON.stringify(bad)}`);
  assert.throws(() => sqlIn(bad, ["North"], "postgres"), /not a plain column name/, `identifier ${JSON.stringify(bad)}`);
  passed += 2;
}
assert.throws(() => sqlIn("region", ["North"], "mysql" as never), /unknown dialect/);
assert.throws(() => sqlIn("region", ["North"], "postgres", 0), /firstParam/);
passed += 2;
// And it runs: the values are bound, so one that looks like SQL is a value.
const injection = "North' OR '1'='1";
{
  const duck = await DuckDBInstance.create(":memory:");
  const conn = await duck.connect();
  await conn.run("CREATE TABLE t AS SELECT * FROM (VALUES ('North', 1), ('South', 2), ('East', 3)) v(region, n)");
  const count = async (values: string[]): Promise<number> => {
    const q = sqlIn("region", values, "duckdb");
    return Number((await conn.runAndReadAll(`SELECT count(*) AS c FROM t WHERE ${q.sql}`, q.params as string[])).getRowObjects()[0].c);
  };
  same([await count(["North", "South"]), await count([]), await count([injection]), await count(["North", injection])], [2, 3, 0, 1], "duckdb runs it");
  conn.disconnectSync();
}
try {
  // Built into Node 22.5 and later; the package's own types predate it.
  const sqliteModule = "node:sqlite";
  type Lite = { exec(sql: string): void; prepare(sql: string): { get(...params: string[]): unknown }; close(): void };
  const { DatabaseSync } = (await import(sqliteModule)) as { DatabaseSync: new (path: string) => Lite };
  const lite = new DatabaseSync(":memory:");
  lite.exec("CREATE TABLE t (region TEXT); INSERT INTO t VALUES ('North'), ('South'), ('East');");
  const count = (values: string[]): number => {
    const q = sqlIn("region", values, "sqlite");
    return Number((lite.prepare(`SELECT count(*) AS c FROM t WHERE ${q.sql}`).get(...(q.params as string[])) as { c: number }).c);
  };
  same([count(["North", "South"]), count([]), count([injection])], [2, 3, 0], "sqlite runs it");
  lite.close();
} catch (err) {
  if ((err as { code?: string }).code !== "ERR_UNKNOWN_BUILTIN_MODULE") throw err;
  console.log("(node:sqlite is not in this Node; sqlite checked as text only)");
}

// ── Startup rules ──────────────────────────────────────────────────────────
const pageWith = (filters: unknown[]): AppServerConfig =>
  ({
    authToken: "t",
    pages: { p: { title: "P", filters, sections: [{ type: "card-row", source: "r" }] } },
    resources: { r: { fetch: async () => ({ rows: [], total: 0 }) } },
    actions: {},
  }) as unknown as AppServerConfig;
const startsWith = (filters: unknown[]): string => {
  try {
    validateConfig(pageWith(filters));
    return "";
  } catch (err) {
    return (err as Error).message;
  }
};
const options = ["North", "South", "East", "West"];
same(startsWith([{ key: "status", type: "dropdown", options: ["a"], default: "a", required: true }]), "", "a filter without multiple is as it was");
same(
  startsWith([
    { key: "region", type: "dropdown", multiple: true, options, default: ["North", "South"], max_selected: 3, presets: [{ label: "Two", values: ["East", "West"] }] },
    { key: "sku", type: "dropdown", multiple: true, options_source: "r", default: "A-1" },
    { key: "month", type: "dropdown", multiple: false, options: ["01"] },
  ]),
  "",
  "a well-formed multiple filter",
);
const rules: [unknown, RegExp][] = [
  [{ key: "region", type: "dropdown", multiple: "yes" }, /"multiple" must be true or false/],
  [{ key: "region", type: "text", multiple: true }, /"multiple" is for dropdown filters only \(this one is "text"\)/],
  [{ key: "region", type: "month-range", multiple: true }, /"multiple" is for dropdown filters only/],
  [{ key: "region", type: "dropdown", default: ["North", "South"] }, /a list of default values needs "multiple: true"/],
  [{ key: "region", type: "dropdown", max_selected: 5 }, /"max_selected" needs "multiple: true"/],
  [{ key: "region", type: "dropdown", multiple: false, presets: [] }, /"presets" needs "multiple: true"/],
  [{ key: "region", type: "dropdown", multiple: true, max_selected: 0 }, /"max_selected" must be a whole number from 1 to 100/],
  [{ key: "region", type: "dropdown", multiple: true, max_selected: 101 }, /"max_selected" must be a whole number from 1 to 100/],
  [{ key: "region", type: "dropdown", multiple: true, max_selected: 2.5 }, /"max_selected" must be a whole number/],
  [{ key: "region", type: "dropdown", multiple: true, options, max_selected: 2, default: ["North", "South", "East"] }, /default has 3 values; "max_selected" allows 2/],
  [{ key: "region", type: "dropdown", multiple: true, options, default: ["North", "Nowhere"] }, /default has "Nowhere", not among its options/],
  [{ key: "region", type: "dropdown", multiple: true, default: [1, 2] }, /default must be a list of text values/],
  [{ key: "region", type: "dropdown", multiple: true, default: ["x".repeat(501)] }, /default has a value longer than 500 characters/],
  [{ key: "region", type: "dropdown", multiple: true, max_selected: 100, default: Array.from({ length: 9 }, (_, i) => String(i).repeat(500)) }, /default is longer than 4,000 characters together/],
  [{ key: "region", type: "dropdown", multiple: true, presets: {} }, /"presets" must be a list of \{ label, values \}/],
  [{ key: "region", type: "dropdown", multiple: true, presets: [{ values: ["North"] }] }, /preset 1 needs a "label"/],
  [{ key: "region", type: "dropdown", multiple: true, presets: [{ label: "None", values: [] }] }, /preset "None" picks no values/],
  [{ key: "region", type: "dropdown", multiple: true, presets: [{ label: "Bad", values: "North" }] }, /preset "Bad" must be a list of text values/],
  [{ key: "region", type: "dropdown", multiple: true, options, max_selected: 1, presets: [{ label: "Both", values: ["North", "South"] }] }, /preset "Both" has 2 values; "max_selected" allows 1/],
  [{ key: "region", type: "dropdown", multiple: true, options, presets: [{ label: "Odd", values: ["Mars"] }] }, /preset "Odd" has "Mars", not among its options/],
];
for (const [filter, message] of rules) {
  const said = startsWith([filter]);
  check(message.test(said), `rule ${message}: got ${JSON.stringify(said)}`);
  check(said.includes('Page "p", filter "region"'), `the rule names the page and filter: ${said}`);
}

// ── How a page's filters are sent ──────────────────────────────────────────
const single: Filter = { key: "status", type: "dropdown", options: ["a", "b"], default: "a" };
check(serializeFilter(single) === single, "a filter without multiple goes out as declared");
same(serializeFilter({ key: "region", type: "dropdown", multiple: true }), { key: "region", type: "dropdown", multiple: true, max_selected: 50 }, "no default");
same(serializeFilter({ key: "region", type: "dropdown", multiple: true, default: "North", max_selected: 5 }), { key: "region", type: "dropdown", multiple: true, default: "North", default_values: ["North"], max_selected: 5 }, "one default as a string");
same(serializeFilter({ key: "region", type: "dropdown", multiple: true, default: ["South"] }), { key: "region", type: "dropdown", multiple: true, default: "South", default_values: ["South"], max_selected: 50 }, "a list of one");
same(serializeFilter({ key: "region", type: "dropdown", multiple: true, default: ["South", "North", "South"] }), { key: "region", type: "dropdown", multiple: true, default_values: ["North", "South"], max_selected: 50 }, "several, not required: no single default (an old client starts at All)");
same(
  serializeFilter({ key: "region", type: "dropdown", multiple: true, required: true, default: ["South", "North"] }),
  { key: "region", type: "dropdown", multiple: true, required: true, default: "South", default_values: ["North", "South"], max_selected: 50 },
  "several, required: the first written is the single default",
);
same(serializeFilter({ key: "region", type: "dropdown", multiple: true, default: [] }), { key: "region", type: "dropdown", multiple: true, max_selected: 50 }, "an empty list");
same(
  serializeFilter({ key: "q", type: "dropdown", multiple: true, presets: [{ label: "Q1", values: ["01", "02", "03"] }] }),
  { key: "q", type: "dropdown", multiple: true, presets: [{ label: "Q1", values: ["01", "02", "03"] }], max_selected: 50 },
  "presets go out as declared",
);

// ── Every route ────────────────────────────────────────────────────────────
type Order = { id: number; region: string; status: string; amount: number };
const REGIONS = ["North", "South", "East", "West", "[Unassigned]"];
const orders: Order[] = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, region: REGIONS[i % 5], status: i % 2 === 0 ? "open" : "closed", amount: i * 10 }));
const seen: { route: string; filters: Record<string, unknown> | undefined }[] = [];
const lastSeen = (route: string): Record<string, unknown> | undefined => [...seen].reverse().find((s) => s.route === route)?.filters;
const pick = (filters: Record<string, string> | undefined): Order[] => {
  const regions = filterList(filters, "region");
  const statuses = filterList(filters, "status");
  return orders.filter((o) => (regions.length === 0 || regions.includes(o.region)) && (statuses.length === 0 || statuses.includes(o.status)));
};
const salesPage: Omit<PageDefinition, "id"> = {
  title: "Sales",
  filters: [
    { key: "region", type: "dropdown", multiple: true, options: REGIONS, max_selected: 3, default: ["North", "South"] },
    { key: "sku", type: "dropdown", multiple: true, options_source: "skus", max_selected: 100 },
    { key: "status", type: "dropdown", options: ["open", "closed"] },
  ],
  actions: [
    { label: "Export", action: "export" },
    { label: "Upload", action: "upload", inputs: [{ key: "file", label: "File", type: "file" }] },
  ],
  sections: [
    { type: "table", source: "orders", rowKey: "id", downloadable: true, columns: [{ key: "id", label: "Id" }, { key: "region", label: "Region" }, { key: "amount", label: "Amount" }] },
    { type: "table", source: "legacy", rowKey: "id", columns: [{ key: "id", label: "Id" }] },
  ],
};
// The same key, declared single on another page, read by a handler that
// compares the whole string (as every handler did before `multiple`).
const regionalPage = {
  title: "Regional",
  filters: [{ key: "region", type: "dropdown", options: REGIONS }],
  sections: [{ type: "table", source: "whole", rowKey: "id", columns: [{ key: "id", label: "Id" }] }],
};
const plainPage = {
  title: "Plain",
  description: "Nothing multiple here",
  filters: [{ key: "status", type: "dropdown", options: ["open", "closed"], default: "open", required: true }, { key: "day", type: "date" }],
  suggestions: ["What is open?"],
  sections: [{ type: "card-row", source: "orders" }],
} as const;
const logLines: string[] = [];
const logStream = new Writable({
  write(chunk, _enc, done) {
    logLines.push(String(chunk));
    done();
  },
});
const filesDir = await mkdtemp(join(homedir(), ".tp-filter-values-test-"));
const server = Fastify({ logger: { level: "warn", stream: logStream } });
await server.register(registerAppPages, {
  authToken: "t",
  isolateQueries: false,
  files: { dir: filesDir, minFreeBytes: 0 },
  pages: { sales: salesPage as PageDefinition, plain: plainPage as unknown as PageDefinition, regional: regionalPage as unknown as PageDefinition },
  resources: {
    orders: {
      fetch: async (req: FetchRequest) => {
        seen.push({ route: "fetch", filters: req.filters });
        const rows = pick(req.filters);
        return { rows: rows.slice((req.page - 1) * req.pageSize, req.page * req.pageSize), total: rows.length };
      },
      context: async (req) => {
        seen.push({ route: "context", filters: req.filters });
        return { summary: `${pick(req.filters).length} orders` };
      },
    },
    // A handler nobody updated: compares the whole string to one value.
    legacy: {
      fetch: async (req: FetchRequest) => {
        const rows = orders.filter((o) => !req.filters?.region || o.region === req.filters.region);
        return { rows, total: rows.length };
      },
    },
    whole: {
      fetch: async (req: FetchRequest) => {
        seen.push({ route: "whole", filters: req.filters });
        const rows = orders.filter((o) => !req.filters?.region || o.region === req.filters.region);
        return { rows, total: rows.length };
      },
    },
    skus: { fetch: async () => ({ rows: [], total: 0 }) },
  },
  actions: {
    export: async (req) => {
      seen.push({ route: "action", filters: req.filters });
      return { affected: 0 };
    },
    upload: async (req) => {
      seen.push({ route: "upload", filters: req.filters });
      return { affected: req.files?.file?.length ?? 0 };
    },
  },
});
const auth = { authorization: "Bearer t" };
const get = (url: string) => server.inject({ method: "GET", url, headers: auth });
const post = (url: string, payload: unknown) => server.inject({ method: "POST", url, headers: auth, payload: payload as never });
const q = (filters: Record<string, string>): string => new URLSearchParams(filters).toString();
const multipart = (fields: Record<string, string>, file?: { name: string; content: string }) => {
  const boundary = "----tp-test-boundary";
  let body = "";
  for (const [k, v] of Object.entries(fields)) body += `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  if (file) body += `--${boundary}\r\nContent-Disposition: form-data; name="${file.name}"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\n${file.content}\r\n`;
  body += `--${boundary}--\r\n`;
  return { "content-type": `multipart/form-data; boundary=${boundary}` , body };
};
const postMultipart = (url: string, fields: Record<string, string>, file?: { name: string; content: string }) => {
  const { body, ...headers } = multipart(fields, file);
  return server.inject({ method: "POST", url, headers: { ...auth, ...headers }, payload: body });
};
const north = orders.filter((o) => o.region === "North").length;
const south = orders.filter((o) => o.region === "South").length;

try {
  // Capability and page definitions.
  check((await get("/capabilities")).json().capabilities.multiValueFilters === true, "capability multiValueFilters");
  same((await get("/pages/plain")).json(), JSON.parse(JSON.stringify({ id: "plain", ...plainPage })), "a page without multiple is sent exactly as declared");
  const salesSent = (await get("/pages/sales")).json();
  same(salesSent.filters[0], { key: "region", type: "dropdown", multiple: true, options: REGIONS, max_selected: 3, default_values: ["North", "South"] }, "a multiple filter as sent");
  same(salesSent.filters[2], { key: "status", type: "dropdown", options: ["open", "closed"] }, "its single neighbour as declared");
  same(Object.keys(salesSent), ["id", "title", "filters", "actions", "sections"], "the page keeps its shape");

  // /data
  // A refusal's words: Fastify's own error body says them in `message`
  // (with `code`), the plugin's handler in `error`; either is the answer.
  const said = (body: { message?: string; error?: string }): string => body.message ?? body.error ?? "";
  const data = async (filters: Record<string, string>) => {
    const res = await get(`/data/orders?${q(filters)}`);
    const body = res.json();
    return { status: res.statusCode, body: { ...body, error: said(body) }, saw: lastSeen("fetch") };
  };
  let r = await data({ region: "North" });
  same([r.status, r.body.total, r.saw?.region], [200, north, "North"], "/data: one plain value");
  r = await data({ region: '["South","North"]' });
  same([r.status, r.body.total, r.saw?.region], [200, north + south, '["North","South"]'], "/data: two values, made canonical");
  r = await data({ region: '["North","North"]' });
  same([r.body.total, r.saw?.region], [north, '["North","North"]'], "/data: one value goes on as sent");
  r = await data({ region: '["[Unassigned]"]' });
  same([r.body.total, r.saw?.region], [8, '["[Unassigned]"]'], "/data: a value that starts with [");
  r = await data({ region: "" });
  same([r.body.total, r.saw?.region], [40, ""], "/data: All");
  // What a client that predates `multiple` sends from its single dropdown.
  r = await data({ region: "[Unassigned]" });
  same([r.status, r.body.total, r.saw?.region], [200, 8, "[Unassigned]"], "/data: a raw value that starts with [ is that one value, as sent");
  r = await data({ region: '["North","Sou' });
  same([r.status, r.body.total, r.saw?.region], [200, 0, '["North","Sou'], "/data: a list cut short is one literal value, matching nothing");
  r = await data({ region: "[1,2]" });
  same([r.status, r.body.code, /must hold text values only/.test(r.body.error)], [400, "malformed", true], "/data: a JSON list of numbers is refused");
  r = await data({ region: '["North","South","East","West"]' });
  same([r.status, r.body.error], [400, 'Filter "region" has 4 values; at most 3 may be chosen.'], "/data: over max_selected");
  r = await data({ region: JSON.stringify(["x".repeat(501)]) });
  same([r.status, /longer than 500 characters/.test(r.body.error)], [400, true], "/data: a value over 500 characters");
  r = await data({ sku: JSON.stringify(Array.from({ length: 9 }, (_, i) => String(i).repeat(500))) });
  same([r.status, /longer than 4,000 characters together/.test(r.body.error)], [400, true], "/data: over 4,000 characters encoded");
  r = await data({ status: "[draft]" });
  same([r.status, r.saw?.status], [200, "[draft]"], "/data: a single filter's value is never decoded");
  r = await data({ status: '["closed","open"]' });
  same([r.status, r.saw?.status], [200, '["closed","open"]'], "/data: nor made canonical");
  const repeated = await get("/data/orders?region=North&region=South");
  same([repeated.statusCode, lastSeen("fetch")?.region], [200, "South"], "/data: a repeated key is not a list (the last one wins)");

  // A page that declares region single, beside one that declares it multiple:
  // its one value reaches its handler exactly as sent.
  const whole = async (region: string) => {
    const res = await get(`/data/whole?${q({ region })}`);
    return [res.statusCode, res.json().total, lastSeen("whole")?.region];
  };
  same(await whole("[Unassigned]"), [200, 8, "[Unassigned]"], "single page: [Unassigned] unchanged, and its rows");
  same(await whole("North"), [200, north, "North"], "single page: a plain value");
  same((await get(`/data/whole?${q({ region: "[" + "x".repeat(500) })}`)).statusCode, 400, "single page: the limits still hold for the key");
  r = await data({ region: '["South","[Unassigned]","North"]' });
  same([r.status, r.saw?.region], [200, '["North","South","[Unassigned]"]'], "multiple page: a list still arrives canonical");
  same((await get("/pages/regional")).json().filters, regionalPage.filters, "the single page is sent as declared");

  // The handler nobody updated: no rows, never a wrong total, and a warning once.
  const legacy = (await get(`/data/legacy?${q({ region: '["North","South"]' })}`)).json();
  await get(`/data/legacy?${q({ region: '["North","East"]' })}`);
  same(legacy.total, 0, "an old handler finds nothing for several values");
  const warnings = logLines.filter((l) => l.includes("filterList"));
  same(warnings.length, 1, "warned once");
  check(warnings[0].includes('"legacy"') && warnings[0].includes('filter \\"region\\"'), `the warning names the resource and filter: ${warnings[0]}`);
  same((await get(`/data/legacy?${q({ region: "North" })}`)).json().total, north, "an old handler still works for one value");

  // /download
  const csv = await get(`/download/orders?${q({ region: '["South","North"]' })}`);
  same([csv.statusCode, lastSeen("fetch")?.region], [200, '["North","South"]'], "/download: canonical");
  same(csv.body.trim().split("\r\n").length - 1, north + south, "/download: every row of both values");
  same((await get(`/download/orders?${q({ region: "[1]" })}`)).statusCode, 400, "/download: malformed refused before the file starts");

  // /context
  const ctx = await get(`/context/orders?${q({ region: '["South","North"]', status: "open" })}`);
  same([ctx.statusCode, lastSeen("context")], [200, { region: '["North","South"]', status: "open" }], "/context/:resource");
  const pctx = await get(`/context/page/sales?${q({ region: '["South","North"]' })}`);
  same([pctx.statusCode, lastSeen("context")?.region], [200, '["North","South"]'], "/context/page");
  same((await get(`/context/orders?${q({ region: "[null]" })}`)).statusCode, 400, "/context: malformed refused");
  same([(await get(`/context/orders?${q({ region: "[Unassigned]" })}`)).statusCode, lastSeen("context")?.region], [200, "[Unassigned]"], "/context: a raw value that starts with [, as sent");

  // /actions, JSON
  let a = await post("/actions/export", { ids: [], filters: { region: ["South", "North"], status: "open" } });
  same([a.statusCode, lastSeen("action")], [200, { region: '["North","South"]', status: "open" }], "/actions JSON: a list is encoded");
  a = await post("/actions/export", { filters: { region: '["South","North"]' } });
  same(lastSeen("action"), { region: '["North","South"]' }, "/actions JSON: a list string made canonical");
  a = await post("/actions/export", { filters: { status: ["a", "b"] } });
  same([a.statusCode, lastSeen("action")], [200, { status: ["a", "b"] }], "/actions JSON: a single key is passed on exactly as before");
  a = await post("/actions/export", { filters: { region: ["North", 3] } });
  same(a.statusCode, 400, "/actions JSON: a list holding a number is refused");
  a = await post("/actions/export", { filters: { region: ["North", "South", "East", "West"] } });
  same(a.statusCode, 400, "/actions JSON: over max_selected");

  // /actions, multipart
  let m = await postMultipart("/actions/upload", { _ids: "[]", _filters: JSON.stringify({ region: ["South", "North"], status: "open" }) }, { name: "file", content: "hello" });
  same([m.statusCode, m.json().affected, lastSeen("upload")], [200, 1, { region: '["North","South"]', status: "open" }], "/actions multipart: a list is encoded, not run together");
  m = await postMultipart("/actions/upload", { _filters: JSON.stringify({ status: ["a", "b"], n: 5 }) }, { name: "file", content: "x" });
  same(lastSeen("upload"), { status: "a,b", n: "5" }, "/actions multipart: other keys made text as before");
  m = await postMultipart("/actions/upload", { _filters: JSON.stringify({ region: "[1,2]" }) }, { name: "file", content: "x" });
  same(m.statusCode, 400, "/actions multipart: malformed refused");
  m = await postMultipart("/actions/upload", { _filters: JSON.stringify({ region: "[Unassigned]" }) }, { name: "file", content: "x" });
  same([m.statusCode, lastSeen("upload")?.region], [200, "[Unassigned]"], "/actions multipart: a raw value that starts with [, as sent");

  // /snapshots/estimate and /snapshots
  const est = await post("/snapshots/estimate", { pageId: "sales", resources: ["orders"], filters: { region: ["South", "North"] } });
  same([est.statusCode, est.json().totals.orders, lastSeen("fetch")?.region], [200, north + south, '["North","South"]'], "/snapshots/estimate");
  same((await post("/snapshots/estimate", { pageId: "sales", filters: { region: "[true]" } })).statusCode, 400, "/snapshots/estimate: malformed refused");
  same((await post("/snapshots/estimate", { pageId: "sales", resources: ["orders"], filters: { region: "[Unassigned]" } })).json().totals.orders, 8, "/snapshots/estimate: a raw value that starts with [");
  const snap = await post("/snapshots", { pageId: "sales", resources: ["orders"], filters: { region: '["South","North"]', status: "open" } });
  same([snap.statusCode, snap.json().rowCounts?.orders, lastSeen("fetch")?.region], [200, pick({ region: '["North","South"]', status: "open" }).length, '["North","South"]'], "/snapshots");
  same((await post("/snapshots", { pageId: "sales", resources: ["orders"], filters: { region: ["North", "South", "East", "West"] } })).statusCode, 400, "/snapshots: over max_selected");

  console.log(`filter-values: ok — ${passed} checks passed`);
} catch (err) {
  console.error("TEST FAILED", err);
  process.exitCode = 1;
} finally {
  await server.close();
  await rm(filesDir, { recursive: true, force: true });
}
