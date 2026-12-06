// A query's whole result, saved to a file on this server for a report to
// point at (POST /results, see ../routes/results.ts). The rows never pass
// through the conversation, the assistant or ToolPlex: the organization's
// database hands them over a batch at a time (analytics.results.stream),
// they are written to a staged file one row per line, and the file store
// loads that into a file of one table (FileStore.materializeResult).
//
// In order, for each request:
//   1. the built-in check: one statement, SELECT or WITH, nothing that writes
//   2. the organization's own check (analytics.results.check), deny lists and all
//   3. the free-space floor
//   4. a turn at reading (as many at once as there are turns at ingesting),
//      waited for, never refused for being busy while there is time left
//   5. the rows, streamed to the staged file; more than maxRows is refused
//      the moment it is passed, never cut
//   6. a turn at ingesting, waited for in the same line as everything else,
//      and the load
//
// Whole or nothing: an error, a stop, the time running out or a result over
// its limit removes the staged file, and no file is made. The result is not
// pinned; it belongs to whoever asked for it and is removed keepMinutes
// after it was last used unless a report adopts it (POST /artifacts adopt).
//
// Jobs are held in this process only: a restart loses those still running
// (whoever was waiting is told the job is unknown and asks again).

import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import { IngestQueue, type FileStore, type Requester } from "../files/store.js";
import { validateResultSql } from "../files/sqlGuard.js";
import { FileStoreError, SQL_TYPE_NAME, isPlainNumberText, lineWriter, normalizeValue, stripNulls } from "../files/values.js";
import type { AnalyticsResultsConfig, ResolvedResults, ResultBatch } from "./lookups.js";
import { inFull, withoutPaths } from "../errors.js";

/** Rows asked of the database at a time. */
const BATCH_ROWS = 5000;
/** The longest query taken. */
const MAX_SQL_BYTES = 64 * 1024;
/** Results running or waiting at once; one more is answered busy. */
const MAX_RUNNING = 16;
/** The most a result may take on disk as it is written down, whatever the free space. */
const MAX_STAGED_BYTES = 4 * 1024 ** 3;
/** How long a finished job can still be asked about. */
const FINISHED_KEEP_MS = 10 * 60_000;
const MAX_FINISHED = 200;

const INT64_MAX = 9223372036854775807n;
const INT64_MIN = -9223372036854775808n;

export interface ResultSummary {
  fileId: string;
  /** The result's one table, by which it is queried ("data"); renamed when a report adopts it. */
  table: string;
  rowCount: number;
  columns: Array<{ name: string; type: string }>;
  /** How long the result took, from the request to the file. */
  ms: number;
  notes?: string[];
}

/** What a caller is told about a job. */
export interface ResultJob {
  id: string;
  status: "running" | "done" | "failed";
  /** Rows written so far (all of them, once done). */
  rows: number;
  result?: ResultSummary;
  /** `code` is there for a refusal a program can act on: TOO_MANY_ROWS, RESULT_TOO_LARGE. */
  error?: { statusCode: number; message: string; code?: string };
}

interface Job extends ResultJob {
  owner: Requester;
  startedAt: number;
  finishedAt?: number;
  phase: "waiting" | "reading" | "saving";
  settled: Promise<void>;
  controller: AbortController;
}

/** What the values of a column have been, to decide its type once all are in. */
type Kind = "number" | "plain" | "date" | "stamp" | "zoned" | "text" | "bool" | "time" | "big" | "other";
interface Column {
  name: string;
  declared?: string;
  kinds: Set<Kind>;
  integral: boolean;
  huge: boolean;
}

const narrowOrAggregate = "Narrow it (a period, a region) or aggregate it.";

export class ResultRunner {
  private readonly jobs = new Map<string, Job>();
  /** Turns at reading a database for a result: as many as there are turns at ingesting. */
  private readonly turns: IngestQueue;

  constructor(
    private readonly store: FileStore,
    private readonly cfg: AnalyticsResultsConfig,
    private readonly limits: ResolvedResults,
    private readonly log: (level: "info" | "warn" | "error", message: string) => void = () => {},
  ) {
    this.turns = new IngestQueue(Math.max(1, store.config.maxConcurrentIngests), MAX_RUNNING);
  }

  /**
   * Check a query and start saving its result. Refusals that need nothing
   * run (a bad request, either check, the free-space floor, too many
   * results at once) are thrown with their status; anything later is the
   * job's own failure, said when it is asked about.
   */
  async start(sql: unknown, tool: unknown, requester: Requester): Promise<ResultJob> {
    if (typeof sql !== "string" || sql.trim() === "") throw new FileStoreError(400, "Body must include a 'sql' string.");
    if (Buffer.byteLength(sql, "utf8") > MAX_SQL_BYTES) throw new FileStoreError(413, "The query is longer than 64 KB.");
    if (typeof tool !== "string" || tool === "") throw new FileStoreError(400, "Body must include a 'tool' string: the SQL tool the query was written for.");
    if (!this.limits.tools.includes(tool)) {
      throw new FileStoreError(400, `This server does not save results of "${tool}". It saves results of: ${this.limits.tools.join(", ") || "no tool"}.`);
    }
    const guard = validateResultSql(sql);
    if (!guard.ok) throw new FileStoreError(400, guard.error!);
    // The organization's own check. Only null (or nothing) lets the query
    // run: a check that fails, or answers anything else, refuses it.
    let verdict: unknown;
    try {
      verdict = await this.cfg.check(sql);
    } catch (err) {
      this.log("error", `analytics.results.check failed, so the query was refused: ${err instanceof Error ? err.message : String(err)}`);
      throw new FileStoreError(500, "The server's own check of the query failed, so it was not run.");
    }
    if (verdict !== null && verdict !== undefined) {
      if (typeof verdict === "string" && verdict.trim() !== "") throw new FileStoreError(400, verdict.trim());
      this.log("error", "analytics.results.check answered neither a reason nor null; the query was refused");
      throw new FileStoreError(500, "The server's own check of the query gave no clear answer, so it was not run.");
    }
    const { minFreeBytes } = this.store.config;
    const free = await this.store.freeBytes();
    if (free !== null && free < minFreeBytes) {
      throw new FileStoreError(
        507,
        `The app server has ${(free / 1e9).toFixed(1)} GB free, under its ${(minFreeBytes / 1e9).toFixed(1)} GB floor. Nothing was run. Free space or raise the floor first.`,
      );
    }
    // What the staged rows may take: never the space under the floor.
    const room = free === null ? MAX_STAGED_BYTES : Math.min(MAX_STAGED_BYTES, free - minFreeBytes);
    if ([...this.jobs.values()].filter((j) => j.status === "running").length >= MAX_RUNNING) {
      throw new FileStoreError(503, "The server is busy with other results. Please retry in a moment.");
    }
    const job: Job = {
      id: randomUUID(),
      status: "running",
      rows: 0,
      owner: { ...(requester.userId ? { userId: requester.userId } : {}), ...(requester.orgId ? { orgId: requester.orgId } : {}) },
      startedAt: Date.now(),
      phase: "waiting",
      controller: new AbortController(),
      settled: Promise.resolve(),
    };
    this.jobs.set(job.id, job);
    job.settled = this.run(job, sql, room);
    return view(job);
  }

  /** A job, for whoever started it. Anyone else, or an id not known here, gets 404. */
  get(id: string, requester: Requester): ResultJob {
    const job = this.jobs.get(id);
    if (!job || !owns(job, requester)) throw new FileStoreError(404, "No such result here. It may have finished long ago, or the server restarted: ask for it again.");
    return view(job);
  }

  /** The job once it has finished, or as it stands after `ms`, whichever is first. */
  async wait(id: string, requester: Requester, ms: number): Promise<ResultJob> {
    this.get(id, requester);
    const job = this.jobs.get(id)!;
    if (job.status === "running" && ms > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([job.settled, new Promise<void>((done) => (timer = setTimeout(done, ms)))]);
      clearTimeout(timer);
    }
    return view(job);
  }

  /** Stop every running job (the server is closing); each leaves nothing behind. */
  async close(): Promise<void> {
    const running = [...this.jobs.values()].filter((j) => j.status === "running");
    for (const j of running) j.controller.abort(new FileStoreError(503, "The server is restarting. Nothing was saved. Try again in a moment.", "SERVER_RESTARTING"));
    await Promise.all(running.map((j) => j.settled));
  }

  private async run(job: Job, sql: string, room: number): Promise<void> {
    const { signal } = job.controller;
    const deadline = job.startedAt + this.limits.timeoutMs;
    const seconds = `${Math.round(this.limits.timeoutMs / 100) / 10} s`;
    // The query never ran: said the same way whichever ends the wait first,
    // the job's own time or the wait for a turn at reading.
    const notRun = `The server was busy with other results for the ${seconds} a result may take, so the query was not run. Try again in a moment.`;
    const timer = setTimeout(() => {
      job.controller.abort(
        job.phase === "reading"
          ? new FileStoreError(408, `The query took longer than ${seconds}, so nothing was saved. ${narrowOrAggregate}`)
          : job.phase === "saving"
            ? afterRun()
            : new FileStoreError(503, notRun, "BUSY"),
      );
    }, this.limits.timeoutMs);
    let staged: string | null = null;
    try {
      const releaseTurn = await this.turns.acquire({
        maxWaitMs: Math.max(0, deadline - Date.now()),
        busy: notRun,
        counted: false,
        signal,
      });
      let streamed: Awaited<ReturnType<ResultRunner["streamTo"]>>;
      try {
        job.phase = "reading";
        staged = await this.store.stagingPath();
        streamed = await this.streamTo(staged, sql, job, signal, room, deadline);
      } finally {
        releaseTurn();
      }
      job.phase = "saving";
      const manifest = await this.store.materializeResult({ path: staged, ...streamed }, job.owner, {
        keepMs: this.limits.keepMinutes * 60_000,
        waitMs: Math.max(0, deadline - Date.now()),
        signal,
      });
      const table = manifest.tables[0];
      job.result = {
        fileId: manifest.fileId,
        table: table.name,
        rowCount: table.rowCount,
        columns: table.columns.map((c) => ({ name: c.name, type: c.type })),
        ms: Date.now() - job.startedAt,
        ...(manifest.notes && manifest.notes.length > 0 ? { notes: manifest.notes } : {}),
      };
      job.rows = table.rowCount;
      job.status = "done";
    } catch (err) {
      job.error = this.failure(job, err);
      job.status = "failed";
    } finally {
      clearTimeout(timer);
      if (staged) await rm(staged, { force: true }).catch(() => {});
      job.finishedAt = Date.now();
      this.forgetOld();
    }
  }

  /**
   * The rows, a batch at a time, into the staged file: one object per row,
   * every value written as text (or null), and what each column's values
   * were, to decide its type. Stops, and throws, the moment the result
   * passes its row limit or its room on disk, or is stopped.
   */
  private async streamTo(
    path: string,
    sql: string,
    job: Job,
    signal: AbortSignal,
    room: number,
    deadline: number,
  ): Promise<{ rowCount: number; columns: Array<{ name: string; type: string; inferred?: true }>; notes: string[] }> {
    const columns: Column[] = [];
    const byKey = new Map<string, Column>();
    const used = new Set<string>();
    const column = (key: string): Column => {
      const known = byKey.get(key);
      if (known) return known;
      // Two names that differ only in case are one name to the database.
      const base = stripNulls(String(key)).trim() || `column${columns.length + 1}`;
      let name = base;
      for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}_${n}`;
      used.add(name.toLowerCase());
      const made: Column = { name, kinds: new Set(), integral: true, huge: false };
      byKey.set(key, made);
      columns.push(made);
      return made;
    };
    // Opened at the first row, not before: a file still being opened when the
    // stream fails at once would be made after it had been cleared away.
    let out: ReturnType<typeof lineWriter> | null = null;
    const iterator = this.cfg.stream(sql, { batchRows: BATCH_ROWS, timeoutMs: Math.max(1, deadline - Date.now()), signal })[Symbol.asyncIterator]();
    let ended = false;
    let rows = 0;
    let bytes = 0;
    try {
      for (;;) {
        const next = await untilStopped(iterator.next(), signal);
        if (next.done) {
          ended = true;
          break;
        }
        const batch = next.value as ResultBatch;
        if (!batch || !Array.isArray(batch.rows)) {
          this.log("error", "analytics.results.stream handed over something without a rows array");
          throw new FileStoreError(500, "The server's result stream handed over something that is not a batch of rows. Nothing was saved.");
        }
        for (const d of Array.isArray(batch.columns) ? batch.columns : []) {
          if (!d || typeof d.name !== "string") continue;
          const c = column(d.name);
          const type = typeof d.type === "string" ? d.type.trim().toUpperCase() : "";
          if (c.declared === undefined && SQL_TYPE_NAME.test(type)) c.declared = type;
        }
        if (rows + batch.rows.length > this.limits.maxRows) {
          throw new FileStoreError(413, `The query returns more than ${this.limits.maxRows.toLocaleString("en-US")} rows, more than a report can hold. Nothing was saved. ${narrowOrAggregate}`, "TOO_MANY_ROWS");
        }
        if (batch.rows.length === 0) continue;
        let text = "";
        for (const row of batch.rows) {
          const line: Record<string, string | null> = {};
          for (const [key, value] of Object.entries(row ?? {})) {
            const c = column(key);
            line[c.name] = asText(value, c);
          }
          text += JSON.stringify(line) + "\n";
        }
        bytes += Buffer.byteLength(text, "utf8");
        if (bytes > room) {
          throw new FileStoreError(413, `The query's result is larger than this server can hold (over ${(room / 1e9).toFixed(1)} GB written down). Nothing was saved. ${narrowOrAggregate}`, "RESULT_TOO_LARGE");
        }
        out ??= lineWriter(path);
        await untilStopped(out.write(text), signal);
        rows += batch.rows.length;
        job.rows = rows;
      }
      // A stream that ends because it was told to stop has not ended whole.
      if (signal.aborted) throw signal.reason;
      await out?.end();
    } catch (err) {
      out?.destroy();
      throw err;
    } finally {
      // Let the stream end its own way (a Postgres one rolls back and gives its connection back).
      if (!ended) void Promise.resolve().then(() => iterator.return?.()).catch(() => {});
    }
    const notes: string[] = [];
    return { rowCount: rows, columns: columns.map((c) => ({ name: c.name, ...typeOf(c, notes) })), notes };
  }

  /**
   * A job's failure as it is told. The store's own refusals as they are. A
   * database's error is read by its code: an error in the query itself (a
   * name that does not exist, a division by zero, a write refused by the
   * read-only transaction) is the query's own, 422 QUERY_ERROR with the
   * database's words, which are about the organization's own query; a
   * connection that failed, a server shutting down or short of resources is
   * 502, its words kept to this server's log (they can name a host).
   */
  private failure(job: Job, err: unknown): { statusCode: number; message: string; code?: string } {
    if (err instanceof FileStoreError) {
      // Busy is 503, which callers send again, only while nothing has run.
      // Once the query has run, sending it again runs it again: 504.
      if (err.statusCode === 503 && !err.code) {
        if (job.phase === "saving") err = afterRun();
        else err = new FileStoreError(503, err.message, "BUSY");
      }
      const e = err as FileStoreError;
      // The plugin's rule: a 500 is how the store wraps an unexpected failure,
      // words and all, so it is said only as that; the rest keep their words,
      // without a path on this machine. What went wrong underneath is logged.
      if (e.statusCode === 500 || !(e.statusCode >= 400 && e.statusCode < 600)) {
        this.log("error", `query result ${job.id} failed: ${inFull(e)}`);
        return { statusCode: 500, message: "Internal server error" };
      }
      if (e.detail) this.log("warn", `query result ${job.id} refused: ${inFull(e)}`);
      return { statusCode: e.statusCode, message: withoutPaths(e.message), ...(e.code ? { code: e.code } : {}) };
    }
    const message = err instanceof Error ? err.message : String(err);
    const firstLine = message.split("\n")[0].trim();
    const code = String((err as { code?: unknown } | null)?.code ?? "");
    this.log("warn", `query result ${job.id} failed${code ? ` (${code})` : ""}: ${message}`);
    if (code === "57014" || (!isQueryErrorCode(code) && /time ?out|timed out|cancel/i.test(message))) {
      return { statusCode: 408, message: `The query took too long in the database, so nothing was saved. ${narrowOrAggregate}`, code: "QUERY_TIMEOUT" };
    }
    if (isQueryErrorCode(code)) {
      return { statusCode: 422, message: `The query failed in the database: ${withoutPaths(firstLine) || "no reason given"}. Nothing was saved.`, code: "QUERY_ERROR" };
    }
    return { statusCode: 502, message: "The database could not run the query to its end, so nothing was saved.", code: "DATABASE_UNAVAILABLE" };
  }

  private forgetOld(): void {
    const now = Date.now();
    const finished = [...this.jobs.values()].filter((j) => j.status !== "running").sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
    for (const [i, j] of finished.entries()) {
      if (now - (j.finishedAt ?? now) > FINISHED_KEEP_MS || finished.length - i > MAX_FINISHED) this.jobs.delete(j.id);
    }
  }
}

/**
 * `p`, or the stop's reason if the job is stopped first. The listener is
 * removed as soon as either happens. (Racing against one promise that never
 * settles adds a reaction to it on every call, and each reaction keeps that
 * call's batch reachable for as long as the job is: a million rows held in
 * memory for the ten minutes a finished job is remembered.)
 */
function untilStopped<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/** The query ran, but its result could not be saved in time: not 503, so that it is not sent again at once. */
function afterRun(): FileStoreError {
  return new FileStoreError(504, "The query ran, but the server stayed too busy to save its result in time. Nothing was saved. Try again later.", "BUSY_AFTER_RUN");
}

/**
 * SQLSTATE classes that say the database or the connection failed, not the
 * query: connection (08), a transaction rolled back by the server (40:
 * deadlock, serialization), resources (53, 54 is the query's own), objects
 * not available (55), operator intervention (57: shutdown; 57014, the
 * statement's time limit, is told apart), system and internal errors (58,
 * XX, F0, 72). Any other SQLSTATE is the query's own.
 */
const SERVER_SIDE_CLASSES = new Set(["08", "40", "53", "55", "57", "58", "72", "F0", "HV", "XX"]);
/** SQLite's codes for a statement that is wrong (better-sqlite3 and node:sqlite spell them two ways). */
const SQLITE_QUERY_CODES = /^(ERR_)?SQLITE_(ERROR|MISMATCH|RANGE|CONSTRAINT|AUTH|TOOBIG)$/;

function isQueryErrorCode(code: string): boolean {
  if (/^[0-9A-Z]{5}$/.test(code)) return !SERVER_SIDE_CLASSES.has(code.slice(0, 2));
  return SQLITE_QUERY_CODES.test(code);
}

function view(job: Job): ResultJob {
  return {
    id: job.id,
    status: job.status,
    rows: job.rows,
    ...(job.result ? { result: job.result } : {}),
    ...(job.error ? { error: job.error } : {}),
  };
}

/** Whoever asked for a result, and only they: the same organization, and the same person when it was asked by one. */
function owns(job: Job, requester: Requester): boolean {
  if (job.owner.orgId && requester.orgId && job.owner.orgId !== requester.orgId) return false;
  if (job.owner.userId && job.owner.userId !== requester.userId) return false;
  return true;
}

/**
 * A value as the text it is written down as, and what kind of value it was.
 * Text with nothing in it says nothing about its column (and is empty in a
 * column of numbers or dates).
 */
function asText(v: unknown, c: Column): string | null {
  if (v === null || v === undefined) return null;
  switch (typeof v) {
    case "string": {
      const s = stripNulls(v);
      if (s.trim() !== "") {
        if (isPlainNumberText(s)) {
          c.kinds.add("plain");
          if (s.includes(".")) c.integral = false;
        } else {
          c.kinds.add(dateKind(s));
        }
      }
      return s;
    }
    case "number":
      c.kinds.add("number");
      // A whole number past 2^53 has lost digits already, but is still a
      // whole number: BIGINT, as rows sent inline are read.
      if (!Number.isInteger(v) || Math.abs(v) >= 2 ** 63) c.integral = false;
      return String(v);
    case "bigint":
      c.kinds.add("big");
      if (v > INT64_MAX || v < INT64_MIN) c.huge = true;
      return v.toString();
    case "boolean":
      c.kinds.add("bool");
      return v ? "true" : "false";
  }
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null;
    c.kinds.add("time");
    return v.toISOString();
  }
  c.kinds.add("other");
  if (v instanceof Uint8Array) return `\\x${Buffer.from(v).toString("hex")}`;
  const n = normalizeValue(v);
  return typeof n === "string" ? n : JSON.stringify(n);
}

/**
 * A column's type: the one its database declared, else what its values
 * were. Numbers, and text that is a plain number by the rule every other
 * path uses (no leading zeros, nothing that reads as a code), are numbers;
 * a column with anything else in it is text.
 */
function typeOf(c: Column, notes: string[]): { type: string; inferred?: true } {
  if (c.declared) return { type: c.declared };
  const k = c.kinds;
  const only = (...kinds: Kind[]) => k.size > 0 && [...k].every((x) => kinds.includes(x));
  const guess = (type: string) => ({ type, inferred: true as const });
  if (k.size === 0) return { type: "VARCHAR" };
  if (only("number", "plain", "big")) return guess(c.integral ? (c.huge ? "HUGEINT" : "BIGINT") : "DOUBLE");
  if (only("bool")) return guess("BOOLEAN");
  // Dates and times written as text, as rows sent inline are read: a day is
  // a DATE, a day and a time a TIMESTAMP; with a zone (or a Date) the moment
  // is kept, as a TIMESTAMP WITH TIME ZONE.
  if (only("date")) return guess("DATE");
  if (only("date", "stamp")) return guess("TIMESTAMP");
  if (only("time", "zoned")) return guess("TIMESTAMP WITH TIME ZONE");
  if (k.has("text") && (k.has("number") || k.has("big"))) notes.push(`Column "${c.name}" mixes numbers and text; it is stored as text.`);
  return { type: "VARCHAR" };
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})/;
const STAMP = /^\d{4}-\d{2}-\d{2}[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/;

/** What a piece of text that is not a plain number is: a day, a day and a time (with a zone or not), or text. Only real days and times count. */
function dateKind(s: string): Kind {
  const day = DAY.exec(s);
  if (!day) return "text";
  const [y, m, d] = [Number(day[1]), Number(day[2]), Number(day[3])];
  if (m < 1 || m > 12 || d < 1 || d > new Date(Date.UTC(y, m, 0)).getUTCDate()) return "text";
  if (s.length === 10) return "date";
  const t = STAMP.exec(s);
  if (!t || Number(t[1]) > 23 || Number(t[2]) > 59 || Number(t[3] ?? 0) > 59) return "text";
  return t[4] ? "zoned" : "stamp";
}
