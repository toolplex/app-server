// ---------------------------------------------------------------------------
// Several values for one filter key.
//
// A dropdown filter with `multiple: true` lets a person pick several values.
// Filter values still travel as one string per key (Record<string, string>),
// so a list is written as one canonical string:
//
//   []                      → ""                       (no value: All)
//   ["North"]               → "North"                  (one value, as it is)
//   ["[Unassigned]"]        → '["[Unassigned]"]'       (one value that starts with "[")
//   ["South", "North"]      → '["North","South"]'      (two or more: JSON, sorted)
//
// Two or more values are de-duplicated and sorted in UTF-16 code-unit order
// (JavaScript's default sort), so the same choice is the same string whatever
// order it was picked in. Empty values are dropped: "" is All, never a value.
//
// Reading it back: "" is no values; a string that starts with "[" and is
// JSON is a list, which must hold text values only (anything else in it is
// refused); any other string, including one that starts with "[" but is not
// JSON ("[Unassigned]", as a client that predates `multiple` sends it from
// its single dropdown), is one value. Handlers read a filter with
// `filterList(req.filters, key)`.
//
// Repeated query keys (`?region=North&region=South`) are NOT a way to send a
// list: the last one wins, as it always has.
//
// The same rules are implemented by every client of this server, and checked
// against the shared vectors in test/filter-values.vectors.json.
// ---------------------------------------------------------------------------

/** The limits on one filter's values, the same in every implementation. */
export const FILTER_VALUE_LIMITS = Object.freeze({
  /** How many values a `multiple` filter may hold when it does not say (`max_selected`). */
  defaultMaxSelected: 50,
  /** The most `max_selected` may be. */
  maxSelectedCeiling: 100,
  /** The longest one value may be, in UTF-16 code units. */
  maxValueLength: 500,
  /** The longest the encoded list may be, in UTF-16 code units. */
  maxEncodedLength: 4000,
});

export type FilterValueErrorCode = "malformed" | "too_many_values" | "value_too_long" | "encoded_too_long";

/** A filter value that cannot be read or is over a limit. Answered as 400. */
export class FilterValueError extends Error {
  readonly statusCode = 400;
  constructor(
    message: string,
    readonly code: FilterValueErrorCode,
    /** The filter key, when known. */
    readonly key?: string,
  ) {
    super(message);
    this.name = "FilterValueError";
  }
}

/** Filter keys declared `multiple`, each with the most values it may hold. */
export type MultiValueKeys = ReadonlyMap<string, number>;

/** De-duplicated, without empty values, in code-unit order. */
function canonical(values: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const v of values) {
    if (typeof v !== "string") throw new TypeError("filter values must be strings");
    if (v !== "") seen.add(v);
  }
  // Default sort compares UTF-16 code units: the order every port must use.
  return [...seen].sort();
}

/** One canonical string for a list of values. See the note at the top of this file. */
export function encodeFilterValues(values: readonly string[]): string {
  const list = canonical(values);
  if (list.length === 0) return "";
  if (list.length === 1 && !list[0].startsWith("[")) return list[0];
  return JSON.stringify(list);
}

/**
 * The values a filter string holds: de-duplicated, without empty values, in
 * code-unit order. A string that starts with "[" but is not JSON is that one
 * value. A JSON list that holds anything but text throws FilterValueError
 * ("malformed").
 */
export function decodeFilterValues(raw: string): string[] {
  if (raw === "") return [];
  if (!raw.startsWith("[")) return [raw];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Not a list at all: one value that happens to start with "[".
    return [raw];
  }
  if (!Array.isArray(parsed) || parsed.some((v) => typeof v !== "string")) {
    throw new FilterValueError("A list of filter values must hold text values only.", "malformed");
  }
  return canonical(parsed as string[]);
}

/**
 * The values of one filter, for a handler: `[]` when the filter is not set
 * (All), one value for a plain string, every value for a list.
 *
 * Never throws: where decodeFilterValues refuses (a JSON list holding
 * something other than text), the string is read as that one value, which
 * is what a single-value filter sends. (The framework has already refused
 * such a list on a key declared `multiple`, so a handler never sees one
 * there.)
 */
export function filterList(filters: Readonly<Record<string, string | undefined>> | null | undefined, key: string): string[] {
  const raw = filters && Object.hasOwn(filters, key) ? filters[key] : undefined;
  if (typeof raw !== "string") return [];
  try {
    return decodeFilterValues(raw);
  } catch {
    return [raw];
  }
}

/**
 * One filter's value as it may arrive (a string, or a list from a JSON body),
 * checked and rewritten to its canonical string. Throws FilterValueError when
 * it is a list holding something other than text, holds more than
 * `maxSelected` values, has a value over 500 characters, or encodes to more
 * than 4,000.
 */
export function normalizeFilterValue(input: unknown, maxSelected: number = FILTER_VALUE_LIMITS.defaultMaxSelected, key?: string): string {
  const name = key ? `Filter "${key}"` : "A filter";
  let list: string[];
  if (typeof input === "string") {
    try {
      list = decodeFilterValues(input);
    } catch (err) {
      if (err instanceof FilterValueError) throw new FilterValueError(`${name}: ${err.message}`, err.code, key);
      throw err;
    }
  } else if (Array.isArray(input)) {
    if (input.some((v) => typeof v !== "string")) throw new FilterValueError(`${name}: a list of values must hold text values only.`, "malformed", key);
    list = canonical(input as string[]);
  } else if (typeof input === "number" || typeof input === "boolean") {
    list = canonical([String(input)]);
  } else {
    throw new FilterValueError(`${name}: must be text or a list of text values.`, "malformed", key);
  }
  if (list.length > maxSelected) {
    throw new FilterValueError(`${name} has ${list.length} values; at most ${maxSelected} may be chosen.`, "too_many_values", key);
  }
  if (list.some((v) => v.length > FILTER_VALUE_LIMITS.maxValueLength)) {
    throw new FilterValueError(`${name} has a value longer than ${FILTER_VALUE_LIMITS.maxValueLength} characters.`, "value_too_long", key);
  }
  const encoded = encodeFilterValues(list);
  if (encoded.length > FILTER_VALUE_LIMITS.maxEncodedLength) {
    throw new FilterValueError(`${name}: the values chosen are longer than ${FILTER_VALUE_LIMITS.maxEncodedLength.toLocaleString("en-US")} characters together; choose fewer.`, "encoded_too_long", key);
  }
  return encoded;
}

/**
 * A filter bag with every key declared `multiple` checked: a list of two or
 * more values is rewritten to its canonical string (a list from a JSON body
 * is encoded). A string that holds exactly one value goes on exactly as it
 * was sent ("[Unassigned]" stays "[Unassigned]"; filterList reads it and its
 * encoded form the same): the keys come from every page, and a page that
 * declares the same key as a single dropdown may compare the whole string.
 * Other keys are left exactly as they came. Throws FilterValueError (400) for
 * a value that cannot be read or is over a limit, one value included.
 */
export function normalizeFilterBag(filters: Record<string, unknown>, multiKeys: MultiValueKeys): Record<string, string>;
export function normalizeFilterBag(filters: Record<string, unknown> | undefined, multiKeys: MultiValueKeys): Record<string, string> | undefined;
export function normalizeFilterBag(filters: Record<string, unknown> | undefined, multiKeys: MultiValueKeys): Record<string, string> | undefined {
  if (!filters || typeof filters !== "object" || multiKeys.size === 0) return filters as Record<string, string> | undefined;
  let out: Record<string, unknown> | null = null;
  for (const [key, maxSelected] of multiKeys) {
    if (!Object.hasOwn(filters, key)) continue;
    const value = filters[key];
    if (value === undefined || value === null) continue;
    const canonicalValue = normalizeFilterValue(value, maxSelected, key);
    if (canonicalValue === value) continue;
    if (typeof value === "string" && decodeFilterValues(canonicalValue).length === 1) continue;
    out ??= { ...filters };
    out[key] = canonicalValue;
  }
  return (out ?? filters) as Record<string, string>;
}

/**
 * The keys of every dropdown filter declared `multiple: true`, on any page,
 * with the most values each may hold. A key declared on several pages takes
 * the largest `max_selected` among them.
 */
export function multiValueKeys(pages: Readonly<Record<string, { filters?: readonly { key: string; multiple?: boolean; max_selected?: number }[] }>> | undefined): MultiValueKeys {
  const out = new Map<string, number>();
  for (const page of Object.values(pages ?? {})) {
    for (const filter of page?.filters ?? []) {
      if (filter?.multiple !== true || typeof filter.key !== "string") continue;
      const max = maxSelectedOf(filter);
      out.set(filter.key, Math.max(out.get(filter.key) ?? 0, max));
    }
  }
  return out;
}

/** The most values a `multiple` filter may hold. */
export function maxSelectedOf(filter: { max_selected?: number }): number {
  const m = filter.max_selected;
  return typeof m === "number" && Number.isInteger(m) && m >= 1 && m <= FILTER_VALUE_LIMITS.maxSelectedCeiling ? m : FILTER_VALUE_LIMITS.defaultMaxSelected;
}

// ---------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------

export type SqlInDialect = "sqlite" | "duckdb" | "postgres";

/** A column name as SQL writes it bare: `region`, or `s.region`. */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;

/**
 * A condition that a column is one of the values, with the values as bound
 * parameters:
 *
 *   sqlite, duckdb:  region IN (?, ?)   params ["North", "South"]
 *   postgres:        region = ANY($3)   params [["North", "South"]]
 *
 * No values (the filter is All) is `1=1` with no params. For postgres the
 * list is one array parameter, `$<firstParam>` (default 1), with no cast:
 * Postgres reads it as an array of the column's own type, so an integer,
 * numeric or date column is compared as what it is (and keeps its index),
 * and a value that is not valid for the column (`"abc"` for an integer) is a
 * query error. This relies on the driver sending the parameter untyped, as
 * node-postgres does. The column is written into the SQL as given, so it
 * must be a plain name (`region` or `s.region`); anything else throws, never
 * reaching SQL.
 */
export function sqlIn(column: string, values: readonly string[], dialect: SqlInDialect, firstParam = 1): { sql: string; params: (string | string[])[] } {
  if (typeof column !== "string" || !IDENTIFIER.test(column)) {
    throw new Error(`sqlIn: ${JSON.stringify(column)} is not a plain column name (letters, digits and underscores, optionally table.column)`);
  }
  if (dialect !== "sqlite" && dialect !== "duckdb" && dialect !== "postgres") {
    throw new Error(`sqlIn: unknown dialect ${JSON.stringify(dialect)}`);
  }
  const list = values.map((v) => {
    if (typeof v !== "string") throw new TypeError("sqlIn: values must be strings");
    return v;
  });
  if (list.length === 0) return { sql: "1=1", params: [] };
  if (dialect === "postgres") {
    if (!Number.isInteger(firstParam) || firstParam < 1) throw new Error("sqlIn: firstParam must be a whole number of 1 or more");
    return { sql: `${column} = ANY($${firstParam})`, params: [list] };
  }
  return { sql: `${column} IN (${list.map(() => "?").join(", ")})`, params: list };
}
