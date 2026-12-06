import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readFile, readdir, realpath, rename, rm, stat, statfs, writeFile, appendFile } from "node:fs/promises";
import { cpus, homedir, tmpdir, totalmem } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve as resolvePath } from "node:path";

import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import ExcelJS from "exceljs";

import {
  DEFAULT_MAX_INGEST_ROWS,
  type FileColumn,
  type FileManifest,
  type FileQueryResult,
  type FilesConfig,
  type FileTableManifest,
  type ResolvedFilesConfig,
} from "./types.js";
import { validateReadOnlySql } from "./sqlGuard.js";
import { FileStoreError, SQL_TYPE_NAME, fitBytes, isPlainNumberText, lineWriter, normalizeRow, normalizeValue, sqlString, stripNulls, withTimeout } from "./values.js";

import * as untrusted from "./untrusted.js";
import { endedWhole } from "../whole.js";
import { QueryProcessError, QueryProcesses, hostSlots } from "../sandbox/supervisor.js";
import { inFull, withDetail } from "../errors.js";

export { FileStoreError, normalizeValue };

/** The longest a query whose result becomes a file may take in all (each step has its own, shorter limit). */
const MATERIALIZE_TOTAL_MS = 5 * 60_000;
/** How long a query waits for one of the turns at running in the server itself before it is told to come back. */
const IN_SERVER_WAIT_MS = 15_000;
import {
  DocOpError,
  applyOps,
  buildWorkbook,
  trimTrailingEmptyRows,
  validateDocSpec,
  type DocSource,
  type OpReport,
  type ResolvedOp,
  type ResolvedSheet,
  type XlsxDocSpec,
  type XlsxOpSpec,
} from "./documents.js";
import JSZip from "jszip";
import { compareWithBase, dropFormulaResults, signaturesOf } from "./documentFill.js";
import { formulaDifferences, formulasInFile } from "./workbookFormulas.js";
import { resolveDocumentMime, extractDocumentText } from "./textExtract.js";


// ---------------------------------------------------------------------------
// Sidecar record — persisted next to each upload so the store survives a
// process restart and the cleanup sweep can find abandoned files.
// ---------------------------------------------------------------------------

interface FileRecord {
  manifest: FileManifest;
  uploadPath: string;
  dbPath: string;
  ownerUserId?: string;
  ownerOrgId?: string;
  createdAtMs: number;
  // Durable snapshots (artifacts) are pinned — never removed by the TTL sweep.
  pinned?: boolean;
  /**
   * A query's result made by POST /results (see ../analytics/results.ts).
   * Until it is adopted (pinned) as an artifact it is removed `keepMs` after
   * it was last used: the only records that are ever removed without being
   * asked to. Once pinned it is kept like any other artifact.
   */
  result?: { keepMs: number; adoptedAt?: string };
}

export interface Requester {
  userId?: string;
  orgId?: string;
}

const DEFAULTS = {
  maxUploadBytes: 100 * 1024 * 1024,
  maxQueryRows: 1000,
  maxResultBytes: 512 * 1024,
  queryTimeoutMs: 15_000,
  /** Refuse to materialize a new snapshot when the volume has less free space than this. */
  minFreeBytes: 2 * 1024 * 1024 * 1024,
  manifestSampleRows: 5,
  maxConcurrentIngests: 4,
  maxIngestRows: DEFAULT_MAX_INGEST_ROWS,
};

// An xlsx rendition is built in memory by ExcelJS, so it is capped; the CSV
// rendition streams from DuckDB to disk a chunk at a time and has no cap.
const EXPORT_XLSX_MAX_ROWS = 100_000;
/**
 * The most a workbook sheet may read from a query on a file. A source that
 * is larger is refused, not cut: a sheet that stops at the limit looks
 * complete to whoever opens it.
 */
const DOC_SOURCE_MAX_ROWS = 50_000;
const DOC_SOURCE_MAX_BYTES = 32 * 1024 * 1024;
/**
 * The largest workbook that is copied and written into, in cells that hold
 * something. The whole workbook is in memory while that happens (measured:
 * about 1.3 KB of heap per filled cell at the peak, 750 MB for 600,000
 * cells), so the limit follows the share of the host's memory one job may
 * use, within these two ends. Past it the copy is refused with the reason
 * rather than take the server down for everyone.
 */
const COPY_FORWARD_MAX_CELLS = 1_000_000;
const COPY_FORWARD_MIN_CELLS = 100_000;
const COPY_FORWARD_BYTES_PER_CELL = 1300;
const NEW_WORKBOOK_BYTES_PER_CELL = 2400;
const NEW_WORKBOOK_MIN_CELLS = 200_000;

/**
 * DuckDB hands DECIMAL (and the wider integers) over as text so that no
 * digit is lost. Written into a sheet as they are, a column of figures would
 * be text: it looks the same and no total counts it.
 *
 * A column with decimals is figures: every value becomes a number (a sheet
 * holds fifteen digits of one in any case). A column of whole numbers may
 * be ids: it becomes numbers only when every value fits a number exactly,
 * so an id of twenty digits stays text, and so does its whole column.
 */
const DECIMAL_TYPE = /^(DECIMAL|NUMERIC|DOUBLE|FLOAT|REAL)\b/i;
/**
 * More digits before the point than a number holds exactly: an id, whatever
 * its column is called (DECIMAL(20,0) is a whole number under another name).
 */
const LONG_WHOLE_PART = /^-?\d{16,}(\.|$)/;
const WHOLE_TYPE = /^(HUGEINT|UHUGEINT|UBIGINT|BIGINT|INTEGER|UINTEGER|SMALLINT|USMALLINT|TINYINT|UTINYINT)\b/i;
const DECIMAL_TEXT = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/;
const WHOLE_TEXT = /^-?(0|[1-9]\d*)$/; // how long it may be is LONG_WHOLE_PART, below
export function numbersFromText(columns: Array<{ name: string; type: string }>, rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const convert = columns
    .filter((c) => {
      const pattern = WHOLE_TYPE.test(c.type) ? WHOLE_TEXT : DECIMAL_TYPE.test(c.type) ? DECIMAL_TEXT : null;
      if (!pattern) return false;
      let any = false;
      for (const r of rows) {
        const v = r[c.name];
        if (typeof v !== "string") continue;
        if (!pattern.test(v) || LONG_WHOLE_PART.test(v) || !Number.isFinite(Number(v))) return false;
        any = true;
      }
      return any;
    })
    .map((c) => c.name);
  if (convert.length === 0) return rows;
  return rows.map((r) => {
    const o = { ...r };
    for (const c of convert) if (typeof o[c] === "string") o[c] = Number(o[c]);
    return o;
  });
}

/**
 * Rows a caller wrote out itself can carry figures as text ("1250"). The
 * same rule as for rows read from a client's database: a column becomes
 * numbers only when every value in it is a plain number as written, with no
 * leading zeros (a code such as "0222" keeps its whole column as text) and
 * no more digits than a number holds exactly. A column with a whole number
 * of twelve digits or more is taken for what such a thing nearly always is
 * when written out as text, a barcode or an account number, and stays text.
 */
export function plainNumbersFromText(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  if (rows.length === 0) return rows;
  const names = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const convert = names.filter((c) => {
    let any = false;
    for (const r of rows) {
      const v = r[c];
      // Text with nothing in it is no value, and decides nothing about its column.
      if (v === null || v === undefined || (typeof v === "string" && v.trim() === "")) continue;
      if (typeof v !== "string" || !isPlainNumberText(v)) return false;
      any = true;
    }
    return any;
  });
  if (convert.length === 0) return rows;
  return rows.map((r) => {
    const o = { ...r };
    for (const c of convert) if (typeof o[c] === "string" && (o[c] as string).trim() !== "") o[c] = Number(o[c]);
    return o;
  });
}
// Per step (a chunk fetch) while streaming an export, not for the whole file.
const EXPORT_STEP_TIMEOUT_MS = 60_000;
// Scratch files (per-sheet CSVs, staged rows, record temp files) older than
// this are leftovers of a crash, never a write in progress.
const SCRATCH_MAX_AGE_MS = 60 * 60_000;
const SCRATCH_SUFFIX = /(\.json\.\d+\.tmp|\.staged\.json|\.rows(\.\d+)?\.json|\.export\.csv|__[^/]+\.csv|\.ocr-(in|out)\.pdf)$/;
// DuckDB spill space: one leaf per instance under this, inside the store (never
// the OS temp dir). Two instances sharing one spill directory corrupt each
// other's files and take the process down with them.
const SPILL_DIR = ".duckdb-tmp";
// Columns a worksheet keeps. Real sheets have tens; a "used range" that a stray
// format stretched to thousands is noise, and past this it is only cost.
const MAX_SHEET_COLUMNS = 2000;

// Query-instance sandbox: read-only + no host filesystem access + config
// locked so the agent's SQL can't re-enable any of it. Verified to block
// read_csv on arbitrary paths, ATTACH, COPY, glob, and SET.
const QUERY_INSTANCE_CONFIG = {
  access_mode: "READ_ONLY",
  enable_external_access: "false",
  lock_configuration: "true",
} as const;

// ---------------------------------------------------------------------------
// Host bounds. One DuckDB query must never take the box: every instance gets a
// slice of RAM, threads matched to the cores, and spill space inside the store
// (never the OS temp dir). Read paths also run under a fixed number of slots —
// a query beyond that waits for one rather than failing. Derived once from the
// host, so a 2 GB VPS and a 16 GB workstation both get sensible numbers with
// nothing to configure.
// ---------------------------------------------------------------------------
const HOST_CORES = Math.max(1, cpus().length);
const HOST_MEM_BYTES = totalmem();
const SPILL_MAX = "2GB";

/**
 * What one host can afford. Small boxes (under 4 GB) run one query at a time;
 * each instance's memory limit is a share of RAM across the query slots, the
 * concurrent ingests the consumer allows, and two more for Node and an upload
 * in flight — so the worst case stays inside a 1.5 GB process ceiling on a
 * 2 GB box and scales up on a workstation.
 */
function hostBounds(maxConcurrentIngests: number): { slots: number; memoryMb: number; threads: string } {
  const slots = hostSlots();
  const share = HOST_MEM_BYTES / (slots + maxConcurrentIngests + 2);
  const memoryMb = Math.min(1024, Math.max(128, Math.floor(share / 1024 ** 2)));
  return { slots, memoryMb, threads: String(Math.min(HOST_CORES, 4)) };
}

/** A counting semaphore; `acquire` resolves with the matching release. */
class Slots {
  private waiting: Array<() => void> = [];
  private used = 0;
  constructor(private readonly size: number) {}
  /** With `maxWaitMs`, a wait longer than that ends in a refusal instead of a slot. */
  async acquire(maxWaitMs?: number): Promise<() => void> {
    const until = maxWaitMs === undefined ? Infinity : Date.now() + maxWaitMs;
    // Loop, not if: a newcomer can take the slot between a release and the
    // woken waiter's turn, so the waiter checks again before counting itself.
    while (this.used >= this.size) {
      const left = until - Date.now();
      if (left <= 0) throw new FileStoreError(503, "The queries ahead of this one are taking too long. Try again in a moment.");
      await new Promise<void>((wake) => {
        let timer: NodeJS.Timeout | undefined;
        const woken = (): void => {
          clearTimeout(timer);
          wake();
        };
        if (Number.isFinite(left)) {
          timer = setTimeout(() => {
            this.waiting = this.waiting.filter((w) => w !== woken);
            wake();
          }, left);
        }
        this.waiting.push(woken);
      });
    }
    this.used++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.used--;
      this.waiting.shift()?.();
    };
  }
}

/**
 * The longest an ingest may be told to wait for a turn, and how long it
 * waits unless told: the ToolPlex API gives an upload or a workbook 30 s in
 * all, and the work needs most of that once its turn comes.
 */
const MAX_INGEST_WAIT_MS = 15_000;
const DEFAULT_INGEST_WAIT_MS = 10_000;

/**
 * Turns at ingesting (uploads, workbooks, query results being loaded): a
 * fixed number at once, the rest wait in a short queue, first come first
 * served. A turn that ends is handed straight to the first in line, so a
 * newcomer can never take it from someone who has been waiting. Whoever
 * waits longer than they were allowed, or finds the queue full, is answered
 * busy; a waiting request holds its body in memory, so the queue is short.
 */
export class IngestQueue {
  private used = 0;
  private readonly waiting: Array<{ counted: boolean; grant: () => void }> = [];
  constructor(
    private readonly size: number,
    private readonly maxQueued: number,
  ) {}

  /** Turns in use and requests waiting for one (counted ones only), for tests and logs. */
  get state(): { active: number; queued: number } {
    return { active: this.used, queued: this.waiting.filter((w) => w.counted).length };
  }

  /**
   * A turn, or a 503 with `busy` once `maxWaitMs` has passed or when the queue
   * is full. `counted: false` is for a caller whose own number is bounded
   * elsewhere (a query result's load): it waits in the same line but does not
   * take a place a request would need. An abort of `signal` leaves the line
   * with its reason.
   */
  acquire(opts: { maxWaitMs: number; busy: string; counted?: boolean; signal?: AbortSignal }): Promise<() => void> {
    if (opts.signal?.aborted) return Promise.reject(opts.signal.reason);
    if (this.used < this.size && this.waiting.length === 0) {
      this.used++;
      return Promise.resolve(this.releaser());
    }
    const counted = opts.counted !== false;
    if (opts.maxWaitMs <= 0 || (counted && this.state.queued >= this.maxQueued)) {
      return Promise.reject(new FileStoreError(503, opts.busy));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const leave = (err: unknown): void => {
        if (settled) return;
        settled = true;
        const i = this.waiting.indexOf(entry);
        if (i !== -1) this.waiting.splice(i, 1);
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        reject(err);
      };
      const onAbort = (): void => leave(opts.signal?.reason);
      const entry = {
        counted,
        grant: () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          opts.signal?.removeEventListener("abort", onAbort);
          resolve(this.releaser());
        },
      };
      const timer = setTimeout(() => leave(new FileStoreError(503, opts.busy)), opts.maxWaitMs);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      this.waiting.push(entry);
    });
  }

  private releaser(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      // Handed on, not given back: the count stays and the first in line has it.
      const next = this.waiting.shift();
      if (next) next.grant();
      else this.used--;
    };
  }
}

export class FileStore {
  private cfg: ResolvedFilesConfig;
  private sweepTimer?: NodeJS.Timeout;
  /** Turns at ingesting in this process (concurrency guard), and the short line for them. */
  protected readonly ingests: IngestQueue;
  /** Host-derived limits (see hostBounds) and the read-path slots they allow. */
  private readonly bounds: ReturnType<typeof hostBounds>;
  private readonly querySlots: Slots;
  /** Turns at running someone else's SQL in the server itself (see `untrusted`). */
  private readonly inServer = new Slots(2);
  /** Uploads in flight by client-chosen id; a retry awaits the first instead of ingesting twice. */
  private readonly inflight = new Map<string, Promise<FileManifest>>();

  /**
   * The zone days are counted in when a file is queried (an alert's check
   * over a page's snapshot): the organization's, when the server was given
   * one. Without it the database's own default stands, as it always has.
   */
  private readonly timezone: string | null;
  /**
   * SQL someone else wrote is run in a process of its own (see
   * ../sandbox/supervisor.ts), so a statement that breaks the database
   * breaks that process and not the server. Null when that was turned off.
   * The server's own, shared with its apps, when it was handed one; else
   * this store's, which it then closes.
   */
  private readonly processes: QueryProcesses | null;
  private readonly ownProcesses: boolean;
  private log: (level: "info" | "warn" | "error", message: string) => void = () => {};
  private saidUnavailable = false;

  constructor(
    config: FilesConfig,
    options: {
      timezone?: string;
      isolate?: boolean;
      processes?: QueryProcesses | null;
      /** For tests: a ceiling on a query process's memory, and another program for it to run. */
      maxQueryProcessMb?: number;
      queryWorkerPath?: string;
      log?: (level: "info" | "warn" | "error", message: string) => void;
    } = {},
  ) {
    this.timezone = options.timezone ?? null;
    if (options.log) this.log = options.log;
    this.ownProcesses = options.isolate !== false && !options.processes;
    this.processes = options.isolate === false ? null : (options.processes ?? new QueryProcesses({ log: (level, message) => this.log(level, message), maxRssMb: options.maxQueryProcessMb, workerPath: options.queryWorkerPath }));
    this.cfg = {
      // One persistent, app-controlled store for everything (attachments AND
      // durable artifacts). Never the OS temp dir — the OS must not delete our
      // data out from under us (macOS clears $TMPDIR on reboot and prunes it
      // after ~3 days). Lifecycle is ours alone: the TTL sweep below and
      // explicit deletes. Default under the home dir (not cwd — cwd sits in the
      // deploy/repo tree and a clean redeploy could wipe it; home survives both
      // redeploys and reboots).
      dir: resolvePath(config.dir ?? join(homedir(), ".toolplex-app-files")),
      maxUploadBytes: config.maxUploadBytes ?? DEFAULTS.maxUploadBytes,
      maxQueryRows: config.maxQueryRows ?? DEFAULTS.maxQueryRows,
      maxResultBytes: config.maxResultBytes ?? DEFAULTS.maxResultBytes,
      queryTimeoutMs: config.queryTimeoutMs ?? DEFAULTS.queryTimeoutMs,
      minFreeBytes: config.minFreeBytes ?? DEFAULTS.minFreeBytes,
      manifestSampleRows: config.manifestSampleRows ?? DEFAULTS.manifestSampleRows,
      maxConcurrentIngests: config.maxConcurrentIngests ?? DEFAULTS.maxConcurrentIngests,
      ingestWaitMs: Math.min(MAX_INGEST_WAIT_MS, Math.max(0, Number(config.ingestWaitMs ?? DEFAULT_INGEST_WAIT_MS) || 0)),
      maxQueuedIngests: Math.max(0, Math.floor(Number(config.maxQueuedIngests ?? Math.max(2, 2 * (config.maxConcurrentIngests ?? DEFAULTS.maxConcurrentIngests))) || 0)),
      maxIngestRows: config.maxIngestRows ?? DEFAULTS.maxIngestRows,
      // Canonicalize allowlist roots up front. Symlinked roots are re-resolved
      // in init() (realpath needs the path to exist).
      reportDirs: (config.reportDirs ?? []).map((d) => resolvePath(d)),
    };
    this.bounds = hostBounds(this.cfg.maxConcurrentIngests);
    this.querySlots = new Slots(this.bounds.slots);
    this.ingests = new IngestQueue(this.cfg.maxConcurrentIngests, this.cfg.maxQueuedIngests);
  }

  /** A turn at ingesting for a request: waits up to `ingestWaitMs` in a short line, then 503 with `busy`. */
  private ingestTurn(busy: string): Promise<() => void> {
    return this.ingests.acquire({ maxWaitMs: this.cfg.ingestWaitMs, busy });
  }

  get config(): ResolvedFilesConfig {
    return this.cfg;
  }

  /**
   * Resource bounds every DuckDB instance gets (see hostBounds). The spill
   * directory is a fresh leaf per instance: DuckDB names spill files by a
   * per-instance index, so two instances in one directory open the same file
   * and crash the process. DuckDB creates the leaf on first spill and removes
   * it on close; init() makes sure the parent exists.
   */
  private boundsConfig(): Record<string, string> {
    return {
      memory_limit: `${this.bounds.memoryMb}MB`,
      threads: this.bounds.threads,
      temp_directory: join(this.cfg.dir, SPILL_DIR, `${process.pid}-${randomUUID()}`),
      max_temp_directory_size: SPILL_MAX,
    };
  }

  /**
   * One sandboxed, resource-bounded connection for the duration of `fn`, under
   * a host-wide slot. `bounded(p)` races `p` against the query timeout and, on
   * timeout, interrupts the connection — closing the instance does not stop a
   * running query, interrupting does. Instance, connection and slot are
   * released in order whatever happened. Every read path goes through here,
   * and a DuckDB error comes out as a 400 with DuckDB's own first line, the
   * most useful thing the agent can get for fixing its SQL.
   */
  private async withQueryConn<T>(
    dbPath: string,
    fn: (conn: DuckDBConnection, bounded: <R>(p: Promise<R>) => Promise<R>) => Promise<T>,
    opts: { timeoutMs?: number; config?: Record<string, string> } = {},
  ): Promise<T> {
    const release = await this.querySlots.acquire();
    try {
      // Bounds first: options are applied in order, and `lock_configuration`
      // in the sandbox config must come last or the bounds after it are refused.
      const wanted: Record<string, string> = { ...(opts.config ?? QUERY_INSTANCE_CONFIG) };
      // A zone can only be set on an open database, and not once its
      // configuration is locked: so with a zone to set, the lock is applied
      // by hand straight after it, before any caller's SQL can run.
      const lockAfterZone = this.timezone !== null && wanted.lock_configuration === "true";
      if (lockAfterZone) delete wanted.lock_configuration;
      const inst = await DuckDBInstance.create(dbPath, { ...this.boundsConfig(), ...wanted });
      try {
        const conn = await inst.connect();
        try {
          if (this.timezone !== null) await conn.run(`SET GLOBAL TimeZone = ${sqlString(this.timezone)}`);
          if (lockAfterZone) await conn.run("SET GLOBAL lock_configuration = true");
          const ms = opts.timeoutMs ?? this.cfg.queryTimeoutMs;
          const bounded = <R,>(p: Promise<R>) => withTimeout(p, ms, () => conn.interrupt());
          return await fn(conn, bounded);
        } catch (err) {
          if (err instanceof FileStoreError) throw err;
          const msg = err instanceof Error ? err.message.split("\n")[0] : String(err);
          throw new FileStoreError(400, `Query failed: ${msg}`);
        } finally {
          try { conn.disconnectSync(); } catch { /* already gone */ }
        }
      } finally {
        try { inst.closeSync(); } catch { /* already gone */ }
      }
    } finally {
      release();
    }
  }

  /**
   * Run one of the file tool's untrusted statements (see ./untrusted.ts): in
   * a process of its own, or in the server itself when that is turned off.
   * Under one of the host's query slots either way. The process is given the
   * statement's own time limit and a little more; one that has not answered
   * by then is stopped, which nothing a statement does can prevent.
   */
  private async untrusted<K extends keyof typeof untrusted.handlers>(
    op: K,
    request: Parameters<(typeof untrusted.handlers)[K]>[0],
    hardLimitMs: number,
    who: string,
  ): Promise<Awaited<ReturnType<(typeof untrusted.handlers)[K]>>> {
    type Out = Awaited<ReturnType<(typeof untrusted.handlers)[K]>>;
    // In the server itself, two at a time at most: fewer than the four
    // threads Node gives everything that waits on a disk or a database. A
    // statement that could not be stopped at its limit keeps its turn until
    // it has really ended, so such statements can never take every thread.
    // Whoever waits for one of those turns waits so long and no longer, and
    // holds nothing meanwhile that the server's own reads are waiting for.
    const here = async (): Promise<Out> => {
      const turn = await this.inServer.acquire(IN_SERVER_WAIT_MS);
      let kept = false;
      try {
        const release = await this.querySlots.acquire();
        try {
          return (await (untrusted.handlers[op] as (r: unknown) => Promise<unknown>)(request)) as Out;
        } finally {
          release();
        }
      } catch (err) {
        const settled = (err as { settled?: Promise<unknown> }).settled;
        if (settled) {
          kept = true;
          void settled.then(turn, turn);
        }
        throw err;
      } finally {
        if (!kept) turn();
      }
    };
    if (!this.processes) return here();
    // In a process of its own: how many run at once is the processes' to
    // say, and the server's own reads do not wait behind them.
    try {
      return await this.processes.run<Out>(op, request, { timeoutMs: hardLimitMs, memoryMb: this.bounds.memoryMb, who, sql: request.sql, scratch: [request.bounds.temp_directory].filter(Boolean), long: op === "file.materialize" });
    } catch (err) {
      if (err instanceof QueryProcessError) {
        // A host where no such process can be started at all: the query is
        // run here, as it always was before there were such processes, and
        // it is said loudly. Never worse than it was; and not what is wanted.
        if (err.failure === "unavailable") {
          if (!this.saidUnavailable) this.log("error", `queries over files are running inside the server: ${inFull(err)}`);
          this.saidUnavailable = true;
          return here();
        }
        if (err.failure === "timeout") throw new FileStoreError(408, `Query exceeded the ${hardLimitMs / 1000}s time limit.`);
      }
      // The store's own kind of error, so routes answer with its status and words.
      if (err instanceof FileStoreError) throw err;
      const status = (err as { statusCode?: number })?.statusCode;
      const wrapped = new FileStoreError(typeof status === "number" ? status : 500, err instanceof Error ? err.message : String(err));
      const detail = (err as { detail?: unknown })?.detail;
      if (typeof detail === "string") wrapped.detail = detail;
      throw wrapped;
    }
  }

  /** What every untrusted statement is run under: this host's bounds, the organization's zone, and a time limit per step. */
  private bounded(timeoutMs: number): untrusted.Bounds {
    return { bounds: this.boundsConfig(), timezone: this.timezone, timeoutMs };
  }

  /** Stop the processes that run queries, when they are this store's own. The store itself holds nothing open. */
  async close(): Promise<void> {
    if (this.ownProcesses) await this.processes?.close();
  }


  async init(): Promise<void> {
    if (this.timezone !== null) {
      // Found out now, not by every query failing later.
      const probe = await DuckDBInstance.create(":memory:");
      try {
        const conn = await probe.connect();
        await conn.run(`SET GLOBAL TimeZone = ${sqlString(this.timezone)}`);
        conn.disconnectSync();
      } catch {
        throw new Error(`[app-server] timezone "${this.timezone}" is not a time zone the file store knows; use a name such as "Europe/Paris"`);
      } finally {
        probe.closeSync();
      }
    }
    // The store must never live under the OS temp dir: macOS clears $TMPDIR on
    // reboot and prunes it after ~3 days, which would silently delete our data
    // (both durable artifacts and in-use attachments) even though the TTL sweep
    // spares pinned ones. We control lifecycle, not the OS — fail fast at
    // startup rather than lose data quietly later.
    if (await isUnderTmp(this.cfg.dir)) {
      throw new Error(
        `[app-server] files.dir must be on durable storage, not the OS temp dir ` +
          `(resolved: ${this.cfg.dir}). Data under the temp dir is wiped on reboot/tmp-clean, ` +
          `silently losing saved reports, charts, and in-use attachments. Set files.dir to a ` +
          `persistent path.`,
      );
    }
    await mkdir(join(this.cfg.dir, SPILL_DIR), { recursive: true });
    // Resolve symlinks in the allowlist roots so the containment check below
    // compares realpaths on both sides. Roots that don't exist are dropped —
    // they can't be an ancestor of any real file anyway.
    if (this.cfg.reportDirs.length > 0) {
      const resolved: string[] = [];
      for (const root of this.cfg.reportDirs) {
        try {
          resolved.push(await realpath(root));
        } catch {
          /* non-existent root — drop it */
        }
      }
      this.cfg.reportDirs = resolved;
    }
    // Sweep any lingering OCR staging files. extractDocumentText (PDF path) writes
    // `${fileId}.ocr-in.pdf` / `${fileId}.ocr-out.pdf` next to the record and
    // cleans them in a finally block, but SIGKILL / OOM / hard restart mid-OCR
    // leaks them. The TTL sweep doesn't handle these (only `.json` records);
    // catching them here on boot keeps the drop dir tidy across restarts.
    try {
      const entries = await readdir(this.cfg.dir);
      const orphans = entries.filter(
        (e) => e.endsWith(".ocr-in.pdf") || e.endsWith(".ocr-out.pdf"),
      );
      await Promise.all(
        orphans.map((e) => rm(join(this.cfg.dir, e), { force: true }).catch(() => {})),
      );
    } catch {
      /* dir empty / gone */
    }
  }

  // -------------------------------------------------------------------------
  // Cleanup sweep
  // -------------------------------------------------------------------------

  startCleanup(log: (msg: string) => void): void {
    this.sweepTimer = setInterval(() => {
      this.sweepScratch(log).catch((err) => {
        log(`file cleanup sweep failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      // Query results nobody adopted (POST /results); nothing else is ever removed here.
      this.sweepExpiredResults()
        .then((n) => n > 0 && log(`file cleanup: removed ${n} query result(s) that were not saved`))
        .catch((err) => log(`result cleanup failed: ${err instanceof Error ? err.message : String(err)}`));
    }, 30 * 60_000);
    // Don't keep the event loop alive for the sweep alone.
    this.sweepTimer.unref?.();
  }

  stopCleanup(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
  }

  /**
   * Remove scratch left by a crash: record temp files, staged rows, per-sheet
   * CSVs, OCR intermediates. Only files matching SCRATCH_SUFFIX and older than
   * SCRATCH_MAX_AGE_MS, so a write in progress is never touched. Records are
   * never swept — a user's file lives until someone deletes it (0.8.12; the
   * earlier TTL on unpinned records removed pre-0.8.0 attachments silently).
   * The one exception is a query's result that was never adopted, which
   * says so in its record (see sweepExpiredResults).
   */
  private async sweepScratch(log: (msg: string) => void): Promise<void> {
    const cutoff = Date.now() - SCRATCH_MAX_AGE_MS;
    let entries: string[];
    try {
      entries = await readdir(this.cfg.dir);
    } catch {
      return;
    }
    let removed = 0;
    for (const entry of entries) {
      if (!SCRATCH_SUFFIX.test(entry)) continue;
      const path = join(this.cfg.dir, entry);
      const mtime = await stat(path).then((st) => st.mtimeMs).catch(() => Date.now());
      if (mtime >= cutoff) continue;
      await rm(path, { force: true }).catch(() => {});
      removed++;
    }
    // Spill leaves outlive their instance only when the process died mid-query.
    const spillRoot = join(this.cfg.dir, SPILL_DIR);
    for (const leaf of await readdir(spillRoot).catch(() => [] as string[])) {
      const path = join(spillRoot, leaf);
      const mtime = await stat(path).then((st) => st.mtimeMs).catch(() => Date.now());
      if (mtime >= cutoff) continue;
      await rm(path, { recursive: true, force: true }).catch(() => {});
      removed++;
    }
    if (removed > 0) log(`file cleanup: removed ${removed} leftover scratch file(s)`);
  }

  // -------------------------------------------------------------------------
  // Ingest
  // -------------------------------------------------------------------------

  /**
   * Ingest an upload. With `fileId` (a UUID the client minted) the upload is
   * idempotent: the same file sent twice — a retry after a slow network — is
   * one file. A finished upload returns its manifest, one still running is
   * awaited, and an id that belongs to someone else is refused.
   */
  async ingest(
    filename: string,
    buffer: Buffer,
    requester: Requester,
    opts: { pinned?: boolean; rawMimeType?: string; fileId?: string } = {},
  ): Promise<FileManifest> {
    const id = opts.fileId;
    if (!id) return this.ingestNew(filename, buffer, requester, opts);
    if (!isSafeId(id)) throw new FileStoreError(400, "Invalid upload id.");
    const existing = await this.readRecord(id).catch(() => null);
    if (existing) {
      // The same person retrying: give them their file. Anyone else naming a
      // taken id — even in the same org — gets nothing back, or a retry would
      // be a way to read another member's manifest and sample rows.
      const sameUploader = !!requester.userId && existing.ownerUserId === requester.userId;
      if (!this.ownsRecord(existing, requester) || !sameUploader) throw new FileStoreError(409, "Upload id already in use.");
      return existing.manifest;
    }
    const running = this.inflight.get(id);
    if (running) return running;
    const started = this.ingestNew(filename, buffer, requester, opts).finally(() => this.inflight.delete(id));
    this.inflight.set(id, started);
    return started;
  }

  private async ingestNew(
    filename: string,
    buffer: Buffer,
    requester: Requester,
    opts: { pinned?: boolean; rawMimeType?: string; fileId?: string },
  ): Promise<FileManifest> {
    if (buffer.length === 0) {
      throw new FileStoreError(400, "Uploaded file is empty.");
    }
    if (buffer.length > this.cfg.maxUploadBytes) {
      throw new FileStoreError(
        413,
        `File too large (${mb(buffer.length)} MB). Maximum is ${mb(this.cfg.maxUploadBytes)} MB.`,
      );
    }

    // Non-tabular ("raw") branch — PDF/image/docx/etc. Skip DuckDB, just
    // persist the bytes as-is with a `raw` manifest. Callers opt in explicitly
    // by passing `rawMimeType`; auto-detecting from the filename would silently
    // absorb tabular typos (e.g. a mis-extensioned CSV) into the raw bucket.
    if (opts.rawMimeType) {
      return this.ingestRaw(filename, buffer, requester, opts.rawMimeType, opts.pinned, opts.fileId);
    }

    const kind = detectKind(filename);
    if (!kind) {
      throw new FileStoreError(
        415,
        `Unsupported file type "${extname(filename) || filename}". Supported: .csv, .tsv, .xlsx.`,
      );
    }

    // Concurrency guard — bound peak memory. At capacity, wait a short while
    // in a short line (see IngestQueue), then answer busy: a burst of
    // large/zip-bomb uploads can't pile up in memory at once.
    const release = await this.ingestTurn("Server is busy processing other uploads. Please retry in a moment.");
    try {
      const fileId = opts.fileId ?? randomUUID();
      const uploadPath = join(this.cfg.dir, `${fileId}${extname(filename) || `.${kind}`}`);
      const dbPath = join(this.cfg.dir, `${fileId}.duckdb`);
      const notes: string[] = [];

      await mkdir(this.cfg.dir, { recursive: true });
      // CSV/TSV may be UTF-16 (Excel's "Unicode Text" export) or carry a BOM —
      // DuckDB's read_csv_auto assumes UTF-8 and would otherwise ingest garbage
      // (null-byte-laden column names). Transcode to clean UTF-8 first. XLSX is
      // a binary zip handled by ExcelJS, so leave it untouched.
      if (kind === "xlsx") {
        await writeFile(uploadPath, buffer);
      } else {
        const { data, reencoded } = decodeTextBufferToUtf8(buffer);
        await writeFile(uploadPath, data);
        if (reencoded) notes.push(`Converted ${reencoded} text to UTF-8 for parsing.`);
      }

      let tables: FileTableManifest[];
      try {
        if (kind === "xlsx") {
          tables = await this.ingestXlsx(uploadPath, dbPath, fileId, notes);
        } else {
          tables = await this.ingestDelimited(uploadPath, dbPath, kind, notes);
        }
      } catch (err) {
        // Ingestion failed — leave nothing behind.
        await this.removeFiles(fileId, { uploadPath, dbPath } as FileRecord);
        if (err instanceof FileStoreError) throw err;
        // What the parser said can name this server's own files: it is logged, not sent.
        throw withDetail(new FileStoreError(422, "Could not process file. Check that it is a CSV, TSV or XLSX file that opens in a spreadsheet program, then send it again."), err);
      }

      if (tables.length === 0) {
        await this.removeFiles(fileId, { uploadPath, dbPath } as FileRecord);
        throw new FileStoreError(422, "File contained no readable tabular data.");
      }

      // Row cap: refuse absurdly large tables before they reach the query layer.
      const oversized = tables.find((t) => t.rowCount > this.cfg.maxIngestRows);
      if (oversized) {
        await this.removeFiles(fileId, { uploadPath, dbPath } as FileRecord);
        throw new FileStoreError(
          413,
          `File has too many rows (${oversized.rowCount.toLocaleString()}). Maximum is ${this.cfg.maxIngestRows.toLocaleString()}.`,
        );
      }

      const manifest: FileManifest = {
        fileId,
        filename,
        kind,
        sizeBytes: buffer.length,
        tables,
        createdAt: new Date().toISOString(),
        notes: notes.length > 0 ? notes : undefined,
      };

      const record: FileRecord = {
        manifest,
        uploadPath,
        dbPath,
        ownerUserId: requester.userId,
        ownerOrgId: requester.orgId,
        createdAtMs: Date.now(),
        // Pinned (durable artifact from a resolved report) → never TTL-swept.
        ...(opts.pinned ? { pinned: true } : {}),
      };
      await this.writeRecord(fileId, record);

      return manifest;
    } finally {
      release();
    }
  }

  /**
   * Ingest a non-tabular upload — PDF, image, docx, etc. Same disk-cap and
   * concurrency guardrails as the tabular path, but no DuckDB parse.
   *
   * For PDFs we try a two-stage text extraction (embedded text stream, then
   * OCR fallback via ocrmypdf if available). Success upgrades the manifest to
   * `kind: "text"` with a text sidecar served by `/files/:id/text`, so the
   * agent can read cheap text instead of expensive base64 image tokens. If
   * both stages fail (image-only PDF with no OCR, unreadable input) we keep
   * `kind: "raw"` and serve the bytes via `/files/:id/raw`. Non-PDFs skip
   * extraction entirely and land as `raw`.
   */
  private async ingestRaw(
    filename: string,
    buffer: Buffer,
    requester: Requester,
    declaredMimeType: string,
    pinned?: boolean,
    givenId?: string,
  ): Promise<FileManifest> {
    // A generic declaration for a .pdf/.docx/.pptx becomes the document type
    // (see resolveDocumentMime); validation below runs on the result.
    const mimeType = resolveDocumentMime(filename, declaredMimeType, buffer);
    // Validate the client-declared mimeType — RFC 6838 shape
    // (`type/subtype[+suffix][; params]`). Untrusted input flows straight into
    // the `Content-Type` header when the file is later read via `/files/:id/raw`;
    // a `\r\n` or other control char would make Node reject the header and 500
    // the response. Reject bad mimeTypes here so the failure is loud and
    // scoped to ingest, not a delayed 500 on a later read.
    if (!isSafeMimeType(mimeType)) {
      throw new FileStoreError(
        400,
        `Invalid mimeType "${mimeType.slice(0, 60)}". Expected a standard `
          + `"type/subtype" media type without control characters.`,
      );
    }
    const release = await this.ingestTurn("Server is busy processing other uploads. Please retry in a moment.");
    try {
      const fileId = givenId ?? randomUUID();
      // Preserve the original extension so the on-disk file is directly
      // openable if an operator inspects the drop dir. Fall back to `.bin`
      // when the filename has no extension.
      const uploadPath = join(this.cfg.dir, `${fileId}${extname(filename) || ".bin"}`);
      const textPath = this.textPath(fileId);
      await mkdir(this.cfg.dir, { recursive: true });
      await writeFile(uploadPath, buffer);

      // Try text extraction for PDFs. Non-PDFs and extraction failures land
      // as `raw`; success upgrades the manifest to `kind: "text"` and writes
      // a text sidecar for `/files/:id/text`.
      //
      // extractPdfText is DOCUMENTED as never throwing, but its Stage 2 OCR
      // path does `writeFile(inputPath, buffer)` outside a try/catch — a
      // disk-full or EPERM there would throw. Without our own wrapper, the
      // exception would propagate up while `uploadPath` was already on disk
      // and BEFORE `writeFile(recordPath)` runs; sweep can't see the orphan
      // (no `.json` record) and it leaks forever. Wrapping degrades the file
      // to `raw` (no text) rather than aborting the whole ingest, so at
      // worst the user loses cheap text mode for that file.
      let kind: "raw" | "text" = "raw";
      let textStats: FileManifest["textStats"];
      {
        // PDF, Word or PowerPoint: a text layer the agent can read cheaply,
        // page by page (slide by slide for a deck). Anything else stays raw.
        let extracted: Awaited<ReturnType<typeof extractDocumentText>> = null;
        try {
          extracted = await extractDocumentText(buffer, mimeType, this.cfg.dir, fileId);
        } catch {
          extracted = null;
        }
        if (extracted) {
          kind = "text";
          textStats = {
            pageCount: extracted.pages.length,
            wordCount: extracted.wordCount,
            charCount: extracted.charCount,
            firstPagePreview: extracted.firstPagePreview,
            ocrApplied: extracted.ocrApplied,
          };
          try {
            await writeFile(
              textPath,
              JSON.stringify({ pages: extracted.pages }),
              "utf8",
            );
          } catch {
            // Sidecar write failed — downgrade to raw. Better to lose the
            // text-cheap path for this file than to record kind:"text" with
            // no readable text file to serve.
            kind = "raw";
            textStats = undefined;
          }
        }
      }

      const manifest: FileManifest = {
        fileId,
        filename,
        kind,
        mimeType,
        sizeBytes: buffer.length,
        tables: [],
        ...(textStats ? { textStats } : {}),
        createdAt: new Date().toISOString(),
      };

      const record: FileRecord = {
        manifest,
        uploadPath,
        // dbPath is unused for raw/text entries but the type requires it;
        // empty string is safe because removeFiles filters falsy entries.
        dbPath: "",
        ownerUserId: requester.userId,
        ownerOrgId: requester.orgId,
        createdAtMs: Date.now(),
        ...(pinned ? { pinned: true } : {}),
      };
      try {
        await this.writeRecord(fileId, record);
      } catch (err) {
        // Sidecar (JSON record) write failed AFTER the upload file already
        // landed on disk. Without the sidecar the TTL sweep can't find these
        // files (it iterates .json entries only), so clean up manually.
        await this.removeFiles(fileId, { uploadPath, dbPath: "" } as FileRecord);
        await rm(textPath, { force: true }).catch(() => {});
        throw err;
      }

      return manifest;
    } finally {
      release();
    }
  }

  /**
   * Path to the per-file text sidecar (JSON with per-page text array).
   * Present only for `kind === "text"` entries.
   */
  private textPath(fileId: string): string {
    return join(this.cfg.dir, `${fileId}.text.json`);
  }

  /**
   * Fetch a text-kind file's extracted text. Ownership-checked; bumps the TTL
   * clock so an in-use file doesn't get swept mid-conversation. Optional
   * `page` argument (1-indexed) returns just that page's text; omitted or
   * out-of-range returns all pages joined.
   *
   * Throws 400 for non-text-kind fileIds so a mis-routed `/text` call fails
   * loudly instead of silently returning empty content.
   */
  async getFileText(
    fileId: string,
    requester: Requester,
    page?: number,
  ): Promise<{ manifest: FileManifest; text: string; page?: number; pageCount: number }> {
    const record = await this.getOwnedRecord(fileId, requester);
    if (record.manifest.kind !== "text") {
      throw new FileStoreError(
        400,
        `File "${fileId}" has no extracted text (kind: ${record.manifest.kind}). ` +
          `Use /raw for byte content or /query for tabular data.`,
      );
    }
    let sidecar: { pages: string[] };
    try {
      const raw = await readFile(this.textPath(fileId), "utf8");
      sidecar = JSON.parse(raw) as { pages: string[] };
    } catch {
      throw new FileStoreError(
        404,
        `Extracted text for "${fileId}" is missing on disk. The file may have partially expired.`,
      );
    }
    const pageCount = sidecar.pages.length;
    if (typeof page === "number" && page >= 1 && page <= pageCount) {
      return { manifest: record.manifest, text: sidecar.pages[page - 1], page, pageCount };
    }
    return {
      manifest: record.manifest,
      text: sidecar.pages.join("\n\n"),
      pageCount,
    };
  }

  /**
   * Fetch the original bytes of a non-tabular file. Both `raw` and `text`
   * kinds keep their original bytes on disk — `text` also has an extracted-
   * text sidecar for the cheap-tokens path, but the raw bytes remain
   * available when a caller needs the actual image (e.g. layout questions on
   * a text-extracted PDF). Rejects tabular kinds so a mis-routed `/raw` call
   * fails loudly instead of returning a DuckDB binary.
   *
   * Enforces ownership; bumps the TTL clock so an in-use file doesn't get
   * swept mid-conversation. Callers stream `uploadPath` with the manifest's
   * `mimeType` as Content-Type.
   */
  async getRawOrTextBytes(
    fileId: string,
    requester: Requester,
  ): Promise<{ manifest: FileManifest; uploadPath: string; sizeBytes: number }> {
    const record = await this.getOwnedRecord(fileId, requester);
    // All kinds serve their ORIGINAL bytes: raw/text for read_attachment,
    // and tabular (csv/tsv/xlsx) so durable workbooks are downloadable from
    // chat file links, attachment tiles, and page file cells. The size comes
    // from the file on disk, not the manifest: a CSV is stored transcoded to
    // UTF-8 while the manifest counts the bytes as uploaded. An artifact built
    // from rows has no original at all — its export route is the download.
    const st = await stat(record.uploadPath).catch(() => null);
    if (!st) throw new FileStoreError(404, "This file has no original to download; use its export instead.");
    return { manifest: record.manifest, uploadPath: record.uploadPath, sizeBytes: st.size };
  }

  /**
   * Resolve a report-generator's file pointer into a PINNED DuckDB snapshot.
   * The path is canonicalized (symlinks resolved) and MUST live under one of
   * the configured `reportDirs` roots — otherwise resolution is refused. This
   * is the report → artifact "pull" entry point: the MCP tool triggers the
   * report and returns a path the app-server can read; we read it here and
   * materialize it exactly like an uploaded smart file, but durable.
   */
  async resolveFromPath(ref: string, requester: Requester): Promise<FileManifest> {
    if (this.cfg.reportDirs.length === 0) {
      throw new FileStoreError(403, "Report path resolution is not enabled on this server.");
    }
    if (typeof ref !== "string" || ref.trim().length === 0) {
      throw new FileStoreError(400, "pointer.ref must be a non-empty path.");
    }

    // Resolve to an absolute realpath, THEN check containment — so a symlink
    // inside an allowed dir can't point out, and traversal (../) can't escape.
    // A relative ref is joined under each allowed root (the common case: the
    // report API returns a path relative to its export dir); an absolute ref is
    // taken as-is and must land under a root. realpath resolves symlinks and
    // throws if the file is missing.
    const candidates = isAbsolute(ref)
      ? [ref]
      : this.cfg.reportDirs.map((root) => join(root, ref));
    let abs: string | null = null;
    for (const cand of candidates) {
      try {
        const real = await realpath(cand);
        if (this.isUnderReportDirs(real)) {
          abs = real;
          break;
        }
      } catch {
        /* try the next root */
      }
    }
    if (!abs) {
      throw new FileStoreError(404, "Report file not found in the allowed directories.");
    }

    const st = await stat(abs).catch(() => null);
    if (!st || !st.isFile()) {
      throw new FileStoreError(404, "Report path is not a readable file.");
    }
    if (st.size > this.cfg.maxUploadBytes) {
      throw new FileStoreError(
        413,
        `Report too large (${mb(st.size)} MB). Maximum is ${mb(this.cfg.maxUploadBytes)} MB.`,
      );
    }
    if (!detectKind(abs)) {
      throw new FileStoreError(
        415,
        `Unsupported report type "${extname(abs) || basename(abs)}". Supported: .csv, .tsv, .xlsx.`,
      );
    }

    const buffer = await readFile(abs);
    // Reuse the full ingest pipeline (transcode, type inference, row caps),
    // pinned so it's a durable artifact snapshot.
    return this.ingest(basename(abs), buffer, requester, { pinned: true });
  }

  /** True when `abs` (a realpath) is at or under one of the allowlist roots. */
  private isUnderReportDirs(abs: string): boolean {
    return this.cfg.reportDirs.some((root) => {
      const rel = relative(root, abs);
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    });
  }

  /**
   * Materialize JSON rows into a fresh, PINNED DuckDB snapshot (an artifact —
   * durable, never TTL-swept). Reuses the same DuckDB + manifest machinery as
   * file ingest, so the resulting snapshot is queryable exactly like a smart
   * file. Rows are written to a temp JSON file and loaded via read_json_auto so
   * types are preserved.
   */
  async materialize(
    tableName: string,
    rows: Record<string, unknown>[],
    requester: Requester,
  ): Promise<FileManifest> {
    return this.materializeDatasets(
      [{ name: tableName, rows }],
      requester,
    );
  }

  /**
   * Snapshot one or more named datasets into a SINGLE artifact.
   *
   * Composite artifacts render several sections (prose, charts, tables) from
   * one artifact, and those sections generally need different data — so an
   * artifact has to be able to hold more than one table. The snapshot format
   * already allowed it (`FileManifest.tables` is an array, and `selectTable`
   * resolves `?table=` by name); only this writer assumed exactly one.
   *
   * Deliberately emits the same manifest shape `ingestXlsx` produces, so a
   * dataset written here and a worksheet ingested from a rendered workbook are
   * indistinguishable downstream. That's what lets a future file-backed
   * artifact (xlsx/pdf) be referenced by sections with no new plumbing.
   *
   * Dataset order is significant: `selectTable` returns `tables[0]` when no
   * table is named, so the FIRST dataset is what a client that knows nothing
   * about sections will render. Callers should put the primary one first.
   */
  /**
   * A path a caller may stream rows into (newline-delimited JSON) before
   * handing it to materializeDatasets as `sourcePath`. On the store's own
   * disk, so the load is a local read; removed by materialize on both paths.
   */
  async stagingPath(): Promise<string> {
    await mkdir(this.cfg.dir, { recursive: true });
    return join(this.cfg.dir, `${randomUUID()}.staged.json`);
  }

  async materializeDatasets(
    datasets: {
      name: string;
      /** Rows in memory, or… */
      rows?: Record<string, unknown>[];
      /** …a newline-delimited JSON file already written (by the caller, chunk by chunk), with its row count. */
      sourcePath?: string;
      rowCount?: number;
      columns?: string[];
      columnTypes?: Record<string, string>;
      /**
       * …or a table of a file already in the store (a query's result, the
       * previous version of a report), copied inside the database with its
       * types: the rows never pass through this process. The requester must
       * be able to read that file. `table` is a name or sheet name; the
       * file's first table when absent.
       */
      fromFile?: { fileId: string; table?: string };
    }[],
    requester: Requester,
  ): Promise<FileManifest> {
    if (!Array.isArray(datasets) || datasets.length === 0) {
      throw new FileStoreError(400, "Artifact has no datasets.");
    }

    // Files named as sources: whose they are, and which of their tables, is
    // settled before anything is written.
    const sources = new Map<number, { dbPath: string; table: FileTableManifest }>();
    for (const [i, d] of datasets.entries()) {
      if (!d.fromFile) continue;
      if (typeof d.fromFile.fileId !== "string" || !d.fromFile.fileId) throw new FileStoreError(400, `datasets[${i}].fromFile must name a fileId.`);
      const rec = await this.getOwnedRecord(d.fromFile.fileId, requester);
      if (!rec.dbPath || rec.manifest.tables.length === 0) throw new FileStoreError(400, `datasets[${i}].fromFile names a file with no table to copy.`);
      sources.set(i, { dbPath: rec.dbPath, table: selectTable(rec.manifest, d.fromFile.table) });
    }

    const countOf = (d: (typeof datasets)[number], i: number) =>
      sources.has(i) ? sources.get(i)!.table.rowCount : Array.isArray(d.rows) ? d.rows.length : d.sourcePath ? Math.max(0, Number(d.rowCount) || 0) : 0;
    const totalRows = datasets.reduce((n, d, i) => n + countOf(d, i), 0);
    // Zero rows is allowed when at least one dataset declares its columns: a
    // page snapshot of empty sheets is a real (empty) snapshot. A copied
    // table always has its columns.
    if (totalRows === 0 && sources.size === 0 && !datasets.some((d) => Array.isArray(d.columns) && d.columns.length > 0)) {
      throw new FileStoreError(400, "Artifact has no rows.");
    }
    // Cap on the TOTAL across datasets — the limit protects the box, and it
    // shouldn't be sidestepped by splitting one huge table into several.
    if (totalRows > this.cfg.maxIngestRows) {
      throw new FileStoreError(
        413,
        `Artifact has too many rows (${totalRows.toLocaleString()}). Maximum is ${this.cfg.maxIngestRows.toLocaleString()}.`,
      );
    }

    // SQL-safe table names, de-duplicated. Falls back to data / data2 / … so a
    // bad or repeated name can never collide or inject.
    const used = new Set<string>();
    const prepared = datasets.map((d, i) => {
      const requested = typeof d.name === "string" ? d.name : "";
      let safe = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(requested)
        ? requested
        : i === 0
          ? "data"
          : `data${i + 1}`;
      let n = 2;
      while (used.has(safe)) safe = `${safe}_${n++}`;
      used.add(safe);
      return {
        safe,
        requested,
        rows: Array.isArray(d.rows) ? d.rows : [],
        sourcePath: typeof d.sourcePath === "string" && d.sourcePath ? d.sourcePath : null,
        from: sources.get(i) ?? null,
        count: countOf(d, i),
        columns: Array.isArray(d.columns) ? d.columns : [],
        columnTypes: d.columnTypes && typeof d.columnTypes === "object" ? d.columnTypes : {},
      };
    });
    // A staged file is the caller's until here; from here it is ours to remove.
    const stagedPaths = prepared.map((p) => p.sourcePath).filter((p): p is string => !!p);

    const fileId = randomUUID();
    const jsonPath = join(this.cfg.dir, `${fileId}.rows.json`);
    const notes: string[] = [];
    const dbPath = join(this.cfg.dir, `${fileId}.duckdb`);
    // One temp file per dataset; all are cleaned up on both paths.
    const tempPaths: string[] = [];

    await mkdir(this.cfg.dir, { recursive: true });
    // A snapshot must never be what fills the disk. Below the floor, refuse
    // with the reason; the caller (the alert evaluator) parks the alert and
    // the org's storage alerting says the same thing from the other side.
    const storage = await this.storage();
    if (storage.freeBytes !== null && storage.freeBytes < this.cfg.minFreeBytes) {
      throw new FileStoreError(
        507,
        `The app server has ${(storage.freeBytes / 1e9).toFixed(1)} GB free, under its ${(this.cfg.minFreeBytes / 1e9).toFixed(1)} GB floor. Free space or raise the floor before new snapshots can be taken.`,
      );
    }
    try {
      let tables: FileTableManifest[];
      const inst = await DuckDBInstance.create(dbPath, this.boundsConfig());
      try {
        const conn = await inst.connect();
        tables = [];
        for (const [i, ds] of prepared.entries()) {
          if (ds.from) {
            // Copied database to database: the source opened read-only beside
            // the new one, its table copied whole with its column types.
            const alias = `source_${i}`;
            await conn.run(`ATTACH ${sqlString(ds.from.dbPath)} AS ${alias} (READ_ONLY)`);
            try {
              await conn.run(`CREATE TABLE ${ds.safe} AS SELECT * FROM ${alias}.${quoteIdent(ds.from.table.name)}`);
            } finally {
              await conn.run(`DETACH ${alias}`);
            }
            const table = await this.describeTable(conn, ds.safe);
            if (ds.requested && ds.requested !== ds.safe) table.sheetName = ds.requested;
            tables.push(table);
            continue;
          }
          if (ds.count === 0) {
            // No rows: create the table from its declared columns so queries
            // against it run and return nothing. Types come from the caller
            // when it has them (the page's previous photo), else text — a
            // numeric comparison against an all-text empty sheet is a binder
            // error, not zero rows, and that parked an alert.
            const cols = ds.columns.filter((c) => /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(c));
            if (cols.length === 0) continue;
            const typeOf = (c: string) => {
              const t = ds.columnTypes[c];
              return typeof t === "string" && SQL_TYPE_NAME.test(t) ? t : "VARCHAR";
            };
            await conn.run(`CREATE TABLE ${ds.safe} (${cols.map((c) => `"${c}" ${typeOf(c)}`).join(", ")})`);
            const table = await this.describeTable(conn, ds.safe);
            if (ds.requested && ds.requested !== ds.safe) table.sheetName = ds.requested;
            tables.push(table);
            continue;
          }
          let tmp: string;
          if (ds.sourcePath) {
            // Streamed by the caller: never held in memory here at all.
            tmp = ds.sourcePath;
          } else {
            tmp = i === 0 ? jsonPath : join(this.cfg.dir, `${fileId}.rows.${i}.json`);
            tempPaths.push(tmp);
            // Newline-delimited JSON written in chunks: memory stays flat at the
            // chunk size whatever the row count (the ceiling is maxIngestRows).
            await writeFile(tmp, "", "utf8");
            const CHUNK = 20_000;
            for (let i = 0; i < ds.rows.length; i += CHUNK) {
              await appendFile(tmp, ds.rows.slice(i, i + CHUNK).map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
            }
          }
          if (await loadJsonTable(conn, ds.safe, tmp, ds.columns)) {
            notes.push(`Some columns of "${ds.requested || ds.safe}" mix numbers and text; they are stored as text.`);
          }
          // Types the caller declared win over what the rows suggested: a
          // page of one record whose total is empty must still have a
          // numeric total, or the first sum over it is an error.
          const actual = new Map((await conn.runAndReadAll(`SELECT column_name, column_type FROM (DESCRIBE ${ds.safe})`)).getRowObjects().map((r) => [String(r.column_name), String(r.column_type)]));
          for (const [name, type] of Object.entries(ds.columnTypes)) {
            if (typeof type !== "string" || !SQL_TYPE_NAME.test(type) || !actual.has(name) || actual.get(name) === type) continue;
            const col = quoteIdent(name);
            // A moment arrives as ISO text ending in Z. Read as a timestamp
            // with no zone, it is that many hours UTC, not that many hours
            // wherever this machine is: say so, or every moment in the
            // snapshot is off by the machine's distance from UTC.
            const naive = type === "TIMESTAMP WITH TIME ZONE" && /^TIMESTAMP(_S|_MS|_NS)?$/.test(actual.get(name)!);
            const using = naive ? `timezone('UTC', CAST(${col} AS TIMESTAMP))` : `TRY_CAST(${col} AS ${type})`;
            await conn.run(`ALTER TABLE ${ds.safe} ALTER COLUMN ${col} SET DATA TYPE ${type} USING ${using}`);
          }
          const table = await this.describeTable(conn, ds.safe);
          // Carry the caller's label when it differs from the SQL-safe name,
          // mirroring how xlsx keeps the original worksheet title.
          if (ds.requested && ds.requested !== ds.safe) {
            table.sheetName = ds.requested;
          }
          tables.push(table);
        }
        conn.disconnectSync();
      } finally {
        inst.closeSync();
      }

      if (tables.length === 0) {
        throw new FileStoreError(400, "Artifact has no rows.");
      }
      // Still honour "no datasets at all" but let all-empty-with-columns through.

      // Drop the temp sources — the DuckDB is the source of truth.
      await Promise.all([...tempPaths, ...stagedPaths].map((p) => rm(p, { force: true }).catch(() => {})));

      const safeTable = tables[0].name;
      const manifest: FileManifest = {
        fileId,
        filename: `${safeTable}.artifact`,
        kind: "csv",
        sizeBytes: 0,
        tables,
        ...(notes.length > 0 ? { notes } : {}),
        createdAt: new Date().toISOString(),
      };
      const record: FileRecord = {
        manifest,
        uploadPath: jsonPath,
        dbPath,
        ownerUserId: requester.userId,
        ownerOrgId: requester.orgId,
        createdAtMs: Date.now(),
        pinned: true,
      };
      await this.writeRecord(fileId, record);
      return manifest;
    } catch (err) {
      // Clean up every temp source, not just the first — a failure partway
      // through a multi-dataset write would otherwise strand the rest on disk.
      await Promise.all([...tempPaths, ...stagedPaths].map((p) => rm(p, { force: true }).catch(() => {})));
      await rm(jsonPath, { force: true }).catch(() => {});
      await this.removeFiles(fileId, { uploadPath: jsonPath, dbPath } as FileRecord).catch(() => {});
      if (err instanceof FileStoreError) throw err;
      throw withDetail(new FileStoreError(422, "Could not create artifact. Nothing was saved."), err);
    }
  }

  /**
   * A query's result, streamed by the caller into a staged file of one JSON
   * object per line, every value written as text (or null), becomes a file
   * of one table, `data` (see ../analytics/results.ts). Each column is read
   * as text and then given its type with a CAST, so a value that does not
   * fit its type fails the whole result instead of becoming empty, and no
   * value is taken for a date because it looks like one. Not pinned: it is
   * removed `keepMs` after it was last used unless it is adopted first.
   *
   * Waits for a turn at ingesting like any other ingest, in the same line,
   * for up to `waitMs`. The staged file is removed whatever happens; on any
   * failure nothing is left.
   */
  async materializeResult(
    /** `inferred`: the type was guessed from the values, not declared; a guess that does not fit leaves the column as text. */
    staged: { path: string; rowCount: number; columns: Array<{ name: string; type: string; inferred?: boolean }>; notes?: string[] },
    requester: Requester,
    opts: { keepMs: number; waitMs: number; signal?: AbortSignal },
  ): Promise<FileManifest> {
    const fileId = randomUUID();
    const dbPath = join(this.cfg.dir, `${fileId}.duckdb`);
    const uploadPath = join(this.cfg.dir, `${fileId}.rows.json`);
    const notes = [...(staged.notes ?? [])];
    let release: (() => void) | null = null;
    try {
      if (staged.columns.length === 0) {
        throw new FileStoreError(422, "The query gave no columns, so there is nothing to save.");
      }
      // Counted apart from requests: how many results wait here is bounded by the runner.
      release = await this.ingests.acquire({
        maxWaitMs: opts.waitMs,
        busy: "The server is busy loading other work and this result's turn did not come in time. Nothing was saved. Try again in a moment.",
        counted: false,
        signal: opts.signal,
      });
      const free = await this.freeBytes();
      if (free !== null && free < this.cfg.minFreeBytes) {
        throw new FileStoreError(
          507,
          `The app server has ${(free / 1e9).toFixed(1)} GB free, under its ${(this.cfg.minFreeBytes / 1e9).toFixed(1)} GB floor. Free space or raise the floor before new snapshots can be taken.`,
        );
      }
      let table: FileTableManifest;
      const inst = await DuckDBInstance.create(dbPath, this.boundsConfig());
      try {
        const conn = await inst.connect();
        try {
          const asText = staged.columns.map((c) => `${quoteIdent(c.name)} VARCHAR`).join(", ");
          if (staged.rowCount > 0) {
            const spec = staged.columns.map((c) => `${sqlString(c.name)}: 'VARCHAR'`).join(", ");
            await conn.run(
              `CREATE TABLE data AS SELECT * FROM read_json(${sqlString(staged.path)}, format='newline_delimited', maximum_object_size=16777216, columns={${spec}})`,
            );
          } else {
            await conn.run(`CREATE TABLE data (${asText})`);
          }
          // Whole or nothing: every row that was streamed is in the table.
          const loaded = Number((await conn.runAndReadAll("SELECT count(*) AS c FROM data")).getRowObjects()[0]?.c ?? 0);
          if (loaded !== staged.rowCount) {
            throw new FileStoreError(500, `The result did not load whole (${loaded.toLocaleString("en-US")} of ${staged.rowCount.toLocaleString("en-US")} rows). Nothing was saved. Try again.`);
          }
          for (const c of staged.columns) {
            const type = String(c.type ?? "").toUpperCase();
            if (type === "VARCHAR" || type === "TEXT" || !SQL_TYPE_NAME.test(type)) continue;
            if (opts.signal?.aborted) throw opts.signal.reason;
            const col = quoteIdent(c.name);
            try {
              // Text with nothing in it is no value: empty in a column of numbers or dates.
              await conn.run(`ALTER TABLE data ALTER COLUMN ${col} SET DATA TYPE ${type} USING CAST(NULLIF(TRIM(${col}), '') AS ${type})`);
            } catch (err) {
              const why = err instanceof Error ? err.message.split("\n")[0] : String(err);
              if (c.inferred) {
                // A guess, not what the database said: the column stays text.
                notes.push(`Column "${c.name}" is kept as text: its values looked like ${type} but not all of them are.`);
                continue;
              }
              throw new FileStoreError(422, `Column "${c.name}" could not be held as ${type}: ${why}. Nothing was saved.`);
            }
          }
          table = await this.describeTable(conn, "data");
        } finally {
          try { conn.disconnectSync(); } catch { /* already gone */ }
        }
      } finally {
        inst.closeSync();
      }
      if (opts.signal?.aborted) throw opts.signal.reason;
      const manifest: FileManifest = {
        fileId,
        filename: "data.artifact",
        kind: "csv",
        sizeBytes: (await stat(dbPath)).size,
        tables: [table],
        ...(notes.length > 0 ? { notes } : {}),
        createdAt: new Date().toISOString(),
      };
      await this.writeRecord(fileId, {
        manifest,
        uploadPath,
        dbPath,
        ownerUserId: requester.userId,
        ownerOrgId: requester.orgId,
        createdAtMs: Date.now(),
        pinned: false,
        result: { keepMs: Math.max(60_000, Math.floor(opts.keepMs)) },
      });
      return manifest;
    } catch (err) {
      await this.removeFiles(fileId, { uploadPath, dbPath }).catch(() => {});
      if (err instanceof FileStoreError) throw err;
      if (opts.signal?.aborted && err === opts.signal.reason) throw err;
      throw withDetail(new FileStoreError(422, "Could not save the result. Nothing was saved. Try again."), err);
    } finally {
      release?.();
      await rm(staged.path, { force: true }).catch(() => {});
    }
  }

  /** Results being adopted right now, so the sweep leaves them alone and a second adopt waits for the first. */
  private readonly adopting = new Map<string, Promise<unknown>>();

  /**
   * A query's result (POST /results) becomes an artifact: pinned where it
   * is, its table renamed. No row is copied. A result adopted once already
   * (the same result saved twice) is copied first, file to file, so that no
   * two artifacts share one file and deleting one never takes the other's
   * rows with it. Only a result can be adopted.
   */
  async adopt(fileId: string, tableName: string | undefined, requester: Requester): Promise<FileManifest> {
    const before = this.adopting.get(fileId);
    if (before) await before.catch(() => {});
    const running = this.adoptNow(fileId, tableName, requester);
    this.adopting.set(fileId, running);
    try {
      return await running;
    } finally {
      if (this.adopting.get(fileId) === running) this.adopting.delete(fileId);
    }
  }

  private async adoptNow(fileId: string, tableName: string | undefined, requester: Requester): Promise<FileManifest> {
    const record = await this.getOwnedRecord(fileId, requester, { touch: false });
    if (!record.result) throw new FileStoreError(400, "Only a query's result can be adopted; this file is not one.");
    const current = record.manifest.tables[0];
    if (!current || record.manifest.tables.length !== 1) throw new FileStoreError(422, "This result has no single table to adopt.");
    const requested = typeof tableName === "string" ? tableName : "";
    const safe = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(requested) ? requested : "data";

    // Already adopted: a copy of its file becomes the new artifact.
    let targetId = fileId;
    let dbPath = record.dbPath;
    let uploadPath = record.uploadPath;
    const copy = record.pinned === true;
    if (copy) {
      const free = await this.freeBytes();
      if (free !== null && free < this.cfg.minFreeBytes) {
        throw new FileStoreError(507, `The app server has ${(free / 1e9).toFixed(1)} GB free, under its ${(this.cfg.minFreeBytes / 1e9).toFixed(1)} GB floor. Free space or raise the floor before new snapshots can be taken.`);
      }
      targetId = randomUUID();
      dbPath = join(this.cfg.dir, `${targetId}.duckdb`);
      uploadPath = join(this.cfg.dir, `${targetId}.rows.json`);
      await copyFile(record.dbPath, dbPath);
    }
    try {
      let table = current;
      if (safe !== current.name) {
        table = await this.renameOnly(dbPath, current.name, safe);
      } else if (copy) {
        table = { ...current };
      }
      if (requested && requested !== safe) table = { ...table, sheetName: requested };
      const manifest: FileManifest = {
        ...record.manifest,
        fileId: targetId,
        filename: `${safe}.artifact`,
        tables: [table],
        ...(copy ? { createdAt: new Date().toISOString() } : {}),
      };
      await this.writeRecord(targetId, {
        ...record,
        manifest,
        uploadPath,
        dbPath,
        ownerUserId: requester.userId ?? record.ownerUserId,
        ownerOrgId: requester.orgId ?? record.ownerOrgId,
        createdAtMs: copy ? Date.now() : record.createdAtMs,
        pinned: true,
        result: { keepMs: record.result.keepMs, adoptedAt: new Date().toISOString() },
      });
      return manifest;
    } catch (err) {
      if (copy) await this.removeFiles(targetId, { uploadPath, dbPath }).catch(() => {});
      if (err instanceof FileStoreError) throw err;
      throw withDetail(new FileStoreError(422, "Could not adopt the result."), err);
    }
  }

  /**
   * Undo an adopt whose caller never heard of it (it had gone before the
   * answer): the result is a result again, not pinned, and is removed in its
   * time unless it is adopted again, as asking again would. Only an adopt
   * made in place is undone this way; a copy is deleted by the caller.
   */
  async unadopt(fileId: string, requester: Requester): Promise<void> {
    const before = this.adopting.get(fileId);
    if (before) await before.catch(() => {});
    const record = await this.getOwnedRecord(fileId, requester, { touch: false });
    if (!record.pinned || !record.result?.adoptedAt) return;
    await this.writeRecord(fileId, { ...record, pinned: false, result: { keepMs: record.result.keepMs } });
  }

  /**
   * Rename a file's only table in place and describe it again. Someone may
   * be reading the file at that moment (a read holds it open for a moment),
   * so a lock is waited out a few times before it counts as a failure.
   */
  private async renameOnly(dbPath: string, from: string, to: string): Promise<FileTableManifest> {
    for (let attempt = 0; ; attempt++) {
      try {
        const inst = await DuckDBInstance.create(dbPath, this.boundsConfig());
        try {
          const conn = await inst.connect();
          try {
            await conn.run(`ALTER TABLE ${quoteIdent(from)} RENAME TO ${quoteIdent(to)}`);
            return await this.describeTable(conn, to);
          } finally {
            try { conn.disconnectSync(); } catch { /* already gone */ }
          }
        } finally {
          inst.closeSync();
        }
      } catch (err) {
        if (attempt >= 4 || !/lock/i.test(err instanceof Error ? err.message : String(err))) throw err;
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    }
  }

  /**
   * Remove the results (POST /results) that were never adopted and have not
   * been used for longer than they are kept. Nothing else is ever touched:
   * a record must say it is a result and must not be pinned, read again
   * just before it goes. Called by the cleanup timer; returns how many went.
   */
  async sweepExpiredResults(now = Date.now()): Promise<number> {
    let entries: string[];
    try {
      entries = await readdir(this.cfg.dir);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const id = entry.slice(0, -5);
      if (!isSafeId(id) || this.adopting.has(id)) continue;
      const expired = (r: FileRecord | null): r is FileRecord =>
        !!r && !!r.result && r.pinned !== true && typeof r.result.keepMs === "number" && now - r.createdAtMs > r.result.keepMs;
      if (!expired(await this.readRecord(id).catch(() => null))) continue;
      const again = await this.readRecord(id).catch(() => null);
      if (!expired(again) || this.adopting.has(id)) continue;
      await this.removeFiles(id, again);
      removed++;
    }
    return removed;
  }

  /**
   * Render an xlsx artifact from a spec — either a BLANK BUILD (sheets from
   * resolved data sources) or a COPY-FORWARD (copy a base xlsx binary, then
   * apply data-focused ops to the copy). Writes a PINNED binary + a DuckDB
   * projection, so the result is both downloadable and queryable exactly like
   * any snapshot. The agent never emits OOXML — see files/documents.ts. The
   * base binary on disk is never mutated.
   */
  async renderXlsx(spec: XlsxDocSpec, requester: Requester): Promise<{ manifest: FileManifest; report?: OpReport[] }> {
    try {
      validateDocSpec(spec);
    } catch (err) {
      throw new FileStoreError(400, err instanceof Error ? err.message : String(err));
    }
    const hasBase = !!spec.base?.fileId;
    if (hasBase) {
      if (!spec.ops || spec.ops.length === 0) {
        throw new FileStoreError(400, "Copy-forward from a base requires at least one op.");
      }
    } else if (!spec.sheets || spec.sheets.length === 0) {
      throw new FileStoreError(
        400,
        "A document needs either sheets (blank build) or base + ops (copy-forward).",
      );
    }

    // Same concurrency guard as ingest — rendering + projection hold memory.
    // Two chats building workbooks at once on a one-turn server: the second
    // waits for the first rather than being refused.
    const release = await this.ingestTurn("Server is busy processing other work. Please retry in a moment.");

    const fileId = randomUUID();
    const xlsxPath = join(this.cfg.dir, `${fileId}.xlsx`);
    const dbPath = join(this.cfg.dir, `${fileId}.duckdb`);
    const notes: string[] = [];
    let report: OpReport[] | undefined;

    try {
      await mkdir(this.cfg.dir, { recursive: true });

      if (hasBase) {
        // Copy the base binary, then mutate the COPY — the base is never touched.
        const baseRec = await this.getOwnedRecord(spec.base!.fileId, requester);
        if (baseRec.manifest.kind !== "xlsx") {
          throw new FileStoreError(
            400,
            "The copy-forward base must be an xlsx workbook (this file has no workbook to copy).",
          );
        }
        await copyFile(baseRec.uploadPath, xlsxPath);
        const ops = await this.resolveOps(spec.ops!, requester);
        // One workbook in memory at a time. What the base says, cell by cell,
        // is taken down as text before anything is written, so the base need
        // not be read again, or kept, to compare the saved file with.
        const maxCells = this.copyForwardCellLimit();
        const tooLarge = (cells: string) =>
          new FileStoreError(
            422,
            `This workbook is too large to copy and write into on this server (${cells}; the limit here is ${maxCells.toLocaleString("en-US")} filled cells). Nothing was saved. Build a new workbook that lists each key with its figures instead.`,
          );
        // Refused before it is loaded when the base is plainly too large: its
        // rows times its columns, sheet by sheet, counts empty cells too, so
        // only well past the limit is certain.
        const estimate = baseRec.manifest.tables.reduce((n, t) => n + (t.rowCount ?? 0) * (t.columns?.length ?? 0), 0);
        if (estimate > maxCells * 1.5) throw tooLarge(`${estimate.toLocaleString("en-US")} cells by its rows and columns`);
        // A copy made with this library keeps cell content, styles, formulas
        // and layout. It does not keep charts or pivot tables; whoever gets
        // the copy has to be told when the original had them.
        const baseFile = await readFile(baseRec.uploadPath);
        const parts = Object.keys((await JSZip.loadAsync(baseFile)).files);
        const lost = [parts.some((f) => f.startsWith("xl/charts/")) ? "charts" : "", parts.some((f) => f.startsWith("xl/pivotTables/")) ? "pivot tables" : ""].filter(Boolean);
        if (lost.length > 0) {
          notes.push(`The original workbook has ${lost.join(" and ")}. They are not carried into this copy: tell the user, who may want the figures pasted into the original instead.`);
        }
        // The original's formulas and names, read from the file itself, to hold
        // the copy to. What the library that makes the copy is known not to
        // carry is refused here, before the workbook is loaded at all.
        const NEW_WORKBOOK = "Build a new workbook that lists each key with its figures instead, and tell the user why their own file could not be written into.";
        const baseFormulas = await formulasInFile(baseFile);
        // Formulas that read another workbook keep their text in a copy, but
        // the link itself and the figures last read through it do not.
        if (parts.some((f) => f.startsWith("xl/externalLinks/"))) baseFormulas.cannotCarry.push("links to other workbooks, which its formulas read figures through");
        notes.push(...baseFormulas.notes);
        if (baseFormulas.cannotCarry.length > 0) {
          const what = [...new Set(baseFormulas.cannotCarry)];
          throw new FileStoreError(422, `This workbook holds what a copy made here cannot carry: ${what.slice(0, 4).join("; ")}${what.length > 4 ? "; …" : ""}. Nothing was saved. ${NEW_WORKBOOK}`);
        }
        let wb: ExcelJS.Workbook | null = new ExcelJS.Workbook();
        await wb.xlsx.readFile(xlsxPath);
        // The base exactly as it was loaded: nothing is rewritten before an op asks for it.
        const before = signaturesOf(wb);
        // A formula costs more memory than a value does (about two and a half times, measured).
        const weighed = before.cells + Math.round(baseFormulas.formulas * 1.5);
        if (weighed > maxCells) throw tooLarge(`${before.cells.toLocaleString("en-US")} filled cells, ${baseFormulas.formulas.toLocaleString("en-US")} of them formulas, which count for more`);
        const done = applyOps(wb, ops);
        // A total over the cells just filled must not go on showing its old figure.
        if (dropFormulaResults(wb) > 0) {
          notes.push("This workbook has formulas. They are calculated when it is opened in Excel; their results are not shown here.");
        }
        await this.saveWorkbook(wb, xlsxPath);
        wb = null;
        // The saved file, read back, against what the base said: what was
        // written is there, and nothing else has changed. A workbook that
        // fails this is not kept.
        const saved = new ExcelJS.Workbook();
        await saved.xlsx.readFile(xlsxPath);
        const wrong = compareWithBase(before.sheets, saved, done.written);
        if (wrong.length > 0) {
          throw new FileStoreError(500, `The workbook did not save as it was written, so it was not kept: ${wrong.join("; ")}.`);
        }
        // And the two files as files: every formula and every name of the
        // original is in the copy unchanged, outside the cells an op wrote.
        // This is what catches a change the library made on its own, which
        // reading the copy back through the same library cannot see.
        const touched = new Map([...done.written].map(([sheet, cells]) => [sheet, new Set(cells.keys())] as const));
        const differ = formulaDifferences(baseFormulas, await formulasInFile(await readFile(xlsxPath)), touched, done.released);
        if (differ.length > 0) {
          throw new FileStoreError(422, `A copy of this workbook made here would not keep its formulas as they are, so it was not kept: ${differ.join("; ")}. Nothing was saved. ${NEW_WORKBOOK}`);
        }
        report = done.reports;
      } else {
        const sheets: ResolvedSheet[] = [];
        for (const s of spec.sheets!) {
          sheets.push({
            name: s.name,
            rows: await this.resolveSource(s.source, requester),
            columns: s.columns,
            style: s.style,
          });
        }
        // A new workbook is built in memory and then read back for its
        // queryable copy, at about the cost per cell of a copied one. Each
        // sheet's source is bounded, the number of sheets is not: a list of
        // 125,000 rows split over three sheets took a server's process past
        // its ceiling. The whole workbook is held to the limit this server's
        // memory allows.
        // (An empty column list means every column of the data, as it does when the sheet is written.)
        const cells = sheets.reduce((n, sh) => n + sh.rows.length * Math.max(1, sh.columns?.length || Object.keys(sh.rows[0] ?? {}).length), 0);
        const maxCells = this.newWorkbookCellLimit();
        if (cells > maxCells) {
          throw new FileStoreError(
            422,
            `This workbook would be too large to build on this server: ${cells.toLocaleString("en-US")} cells over ${sheets.length} sheet${sheets.length === 1 ? "" : "s"}; the limit here is ${maxCells.toLocaleString("en-US")}. Nothing was saved. Save the full list as a table instead (it has no such limit and downloads as a CSV file), or narrow the workbook to fewer rows or columns, or aggregate it.`,
          );
        }
        const wb = buildWorkbook(sheets, { theme: spec.theme });
        await wb.xlsx.writeFile(xlsxPath);
      }

      // Build the queryable projection (one DuckDB table per sheet), exactly
      // like an ingested xlsx smart file — this is what makes the artifact
      // viewable + queryable in-app.
      const tables = await this.ingestXlsx(xlsxPath, dbPath, fileId, notes);
      if (tables.length === 0) {
        throw new FileStoreError(422, "The rendered workbook contained no readable data.");
      }

      const baseName = (spec.downloadName || spec.title || "workbook").replace(/\.xlsx$/i, "");
      const manifest: FileManifest = {
        fileId,
        filename: `${baseName || "workbook"}.xlsx`,
        kind: "xlsx",
        sizeBytes: (await stat(xlsxPath)).size,
        tables,
        createdAt: new Date().toISOString(),
        notes: notes.length > 0 ? notes : undefined,
      };
      const record: FileRecord = {
        manifest,
        uploadPath: xlsxPath,
        dbPath,
        ownerUserId: requester.userId,
        ownerOrgId: requester.orgId,
        createdAtMs: Date.now(),
        pinned: true,
      };
      await this.writeRecord(fileId, record);
      return { manifest, ...(report ? { report } : {}) };
    } catch (err) {
      await this.removeFiles(fileId, { uploadPath: xlsxPath, dbPath } as FileRecord).catch(() => {});
      if (err instanceof FileStoreError) throw err;
      // Refused for a reason the caller can act on: said as it is.
      if (err instanceof DocOpError) throw new FileStoreError(422, err.message);
      throw withDetail(new FileStoreError(422, "Could not render document. Nothing was saved."), err);
    } finally {
      release();
    }
  }

  /**
   * The most filled cells a workbook may have to be copied and written into
   * on this host: its share of memory for one job, within fixed ends.
   */
  /**
   * How many cells a NEW workbook may hold. Building one and reading it back
   * for its queryable copy costs more per cell than copying one (measured:
   * about 875 MB at 400,000 cells, 1.6 GB at 820,000), so the limit is lower
   * for the same memory; and a host with little to spare still builds a
   * workbook of ordinary size.
   */
  protected newWorkbookCellLimit(): number {
    return Math.min(COPY_FORWARD_MAX_CELLS, Math.max(NEW_WORKBOOK_MIN_CELLS, Math.floor((this.bounds.memoryMb * 1024 * 1024) / NEW_WORKBOOK_BYTES_PER_CELL)));
  }

  /** How many cells a workbook copied here may hold: this server's share of memory for one job, over what a cell costs. */
  protected copyForwardCellLimit(): number {
    return Math.min(COPY_FORWARD_MAX_CELLS, Math.max(COPY_FORWARD_MIN_CELLS, Math.floor((this.bounds.memoryMb * 1024 * 1024) / COPY_FORWARD_BYTES_PER_CELL)));
  }

  /** Writing a workbook to disk, on its own so that a test can stand in for a write that goes wrong. */
  protected async saveWorkbook(wb: ExcelJS.Workbook, path: string): Promise<void> {
    await wb.xlsx.writeFile(path);
  }

  /** Resolve a document source (inline rows, or a SQL read of a local snapshot) to rows. */
  private async resolveSource(
    source: DocSource,
    requester: Requester,
  ): Promise<Record<string, unknown>[]> {
    if (Array.isArray(source.rows)) return plainNumbersFromText(source.rows);
    if (!source.fileId) {
      throw new FileStoreError(400, "Each document source needs a fileId or inline rows.");
    }
    let sql = source.sql;
    if (!sql || !sql.trim()) {
      const rec = await this.getOwnedRecord(source.fileId, requester);
      const t = rec.manifest.tables[0];
      if (!t) throw new FileStoreError(422, "Source snapshot has no table to read.");
      sql = `SELECT * FROM ${quoteIdent(t.name)}`;
    }
    // Whole or refused. This used to go through query(), which stops at 1,000
    // rows or 512 KB and says so in a flag nobody here looked at: the sheet
    // was saved short and looked complete.
    try {
      const res = await this.queryWhole(source.fileId, sql, requester);
      return numbersFromText(res.columns, res.rows);
    } catch (err) {
      if (err instanceof FileStoreError && err.statusCode === 422 && /more rows than can be read whole/.test(err.message)) {
        throw new FileStoreError(
          422,
          `This source has more than a workbook sheet can take from one query (${DOC_SOURCE_MAX_ROWS.toLocaleString("en-US")} rows or ${DOC_SOURCE_MAX_BYTES / (1024 * 1024)} MB). Nothing was saved. Narrow the query (a period, a region) or aggregate it.`,
        );
      }
      throw err;
    }
  }

  /** Resolve each op's data source to rows for the pure applyOps builder. */
  private async resolveOps(ops: XlsxOpSpec[], requester: Requester): Promise<ResolvedOp[]> {
    const out: ResolvedOp[] = [];
    for (const op of ops) {
      // The op goes on whole, with only its source turned into rows. The
      // fields used to be copied one by one, and one that was missed (the
      // option that allows a key on several rows) never reached the code
      // that reads it: its refusal named a remedy that did nothing.
      if (op.op === "set_cell") {
        out.push({ op: "set_cell", sheet: op.sheet, cell: op.cell, value: op.value });
        continue;
      }
      const { source, ...rest } = op;
      out.push({ ...rest, rows: await this.resolveSource(source, requester) } as ResolvedOp);
    }
    return out;
  }

  /** CSV / TSV → a single table named `data`, types inferred by DuckDB. */
  private async ingestDelimited(
    uploadPath: string,
    dbPath: string,
    kind: "csv" | "tsv",
    notes: string[],
  ): Promise<FileTableManifest[]> {
    const inst = await DuckDBInstance.create(dbPath, this.boundsConfig());
    try {
      const conn = await inst.connect();
      const dataRows = Math.max(0, (await countLines(uploadPath)) - 1);
      await loadCsvTable(conn, "data", uploadPath, {
        extra: kind === "tsv" ? ", delim='\\t'" : "",
        // A comma file the sniffer can only read as one column (stray quote,
        // ragged rows) is a silent failure of the first tier, not a success.
        expectedDelim: kind === "tsv" ? "\t" : ",",
        label: "File",
        dataRows,
        notes,
      });
      const table = await this.describeTable(conn, "data");
      conn.disconnectSync();
      return [table];
    } finally {
      inst.closeSync();
    }
  }

  /** XLSX → one table per non-empty worksheet, via per-sheet CSV + DuckDB. */
  private async ingestXlsx(
    uploadPath: string,
    dbPath: string,
    fileId: string,
    notes: string[],
  ): Promise<FileTableManifest[]> {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(uploadPath);

    const inst = await DuckDBInstance.create(dbPath, this.boundsConfig());
    const usedNames = new Set<string>();
    const tempCsvs: string[] = [];
    try {
      const conn = await inst.connect();
      const tables: FileTableManifest[] = [];

      for (const ws of wb.worksheets) {
        if (ws.rowCount <= 0 || ws.actualRowCount <= 0) {
          notes.push(`Skipped empty sheet "${ws.name}".`);
          continue;
        }
        const tableName = uniqueIdent(ws.name || `sheet${tables.length + 1}`, usedNames);
        const csvPath = join(this.cfg.dir, `${fileId}__${tableName}.csv`);
        tempCsvs.push(csvPath);

        // Our own CSV, from each cell's DISPLAY text. ExcelJS's csv writer
        // JSON-serialises rich-text cells (font runs and all) and copies a
        // merged title into every merged column; both used to blow the row
        // apart and, via the error-skipping fallback, throw away every other
        // row of the sheet. DuckDB still does type inference uniformly with
        // the delimited path.
        const written = await writeSheetCsv(ws, csvPath, this.cfg.maxIngestRows);
        if (written.dataRows < 0) {
          notes.push(`Skipped empty sheet "${ws.name}".`);
          continue;
        }
        if (written.droppedColumns > 0) {
          notes.push(`Sheet "${ws.name}": kept the first ${MAX_SHEET_COLUMNS} columns; ${written.droppedColumns} more were dropped.`);
        }
        if (written.skippedTitleRows > 0) {
          notes.push(
            `Sheet "${ws.name}": skipped ${written.skippedTitleRows} title row${written.skippedTitleRows === 1 ? "" : "s"} above the header.`,
          );
        }
        await loadCsvTable(conn, tableName, csvPath, {
          extra: ", header=true",
          expectedDelim: ",",
          label: `Sheet "${ws.name}"`,
          dataRows: written.dataRows,
          notes,
        });
        const table = await this.describeTable(conn, tableName, ws.name);
        if (table.rowCount === 0 && table.columns.length === 0) {
          await conn.run(`DROP TABLE IF EXISTS ${quoteIdent(tableName)}`);
          notes.push(`Skipped empty sheet "${ws.name}".`);
          continue;
        }
        tables.push(table);
      }

      conn.disconnectSync();
      return tables;
    } finally {
      inst.closeSync();
      // Per-sheet CSVs were only scratch space for DuckDB ingestion.
      await Promise.all(tempCsvs.map((p) => rm(p, { force: true }).catch(() => {})));
    }
  }

  // -------------------------------------------------------------------------
  // Query
  // -------------------------------------------------------------------------

  /**
   * Disk accounting for the store's volume: what the store holds, what of it
   * is pinned (snapshots and artifacts), and what the volume has free.
   * freeBytes is null where the platform cannot report it.
   */
  async storage(): Promise<{ fileBytes: number; pinnedBytes: number; freeBytes: number | null; minFreeBytes: number }> {
    let fileBytes = 0;
    let pinnedBytes = 0;
    try {
      const entries = await readdir(this.cfg.dir);
      const pinnedIds = new Set<string>();
      for (const e of entries) {
        if (!e.endsWith(".json")) continue;
        const rec = await this.readRecord(e.slice(0, -5)).catch(() => null);
        if (rec?.pinned) pinnedIds.add(e.slice(0, -5));
      }
      for (const e of entries) {
        const st = await stat(join(this.cfg.dir, e)).catch(() => null);
        if (!st?.isFile()) continue;
        fileBytes += st.size;
        if (pinnedIds.has(e.split(".")[0])) pinnedBytes += st.size;
      }
    } catch {
      /* empty store */
    }
    let freeBytes: number | null = null;
    try {
      const fs = await statfs(this.cfg.dir);
      freeBytes = Number(fs.bavail) * Number(fs.bsize);
    } catch {
      /* unsupported platform */
    }
    return { fileBytes, pinnedBytes, freeBytes, minFreeBytes: this.cfg.minFreeBytes };
  }

  /** What the store's volume has free, in bytes (null where the platform cannot say): one call, no reading of records. */
  async freeBytes(): Promise<number | null> {
    try {
      const fs = await statfs(this.cfg.dir);
      return Number(fs.bavail) * Number(fs.bsize);
    } catch {
      return null;
    }
  }

  /**
   * One read-only SQL statement across several of this org's files at once —
   * the page album. The first file's tables are exposed at top level (the
   * newest photo); every file contributes to `history.<table>`, a UNION of
   * that table across the files with `taken_at` and `source_sync` columns.
   * Same sandbox, caps and timeout as `query`.
   */
  async queryMany(
    files: Array<{ fileId: string; takenAt: string; sourceSync: string | null }>,
    sql: string,
    requester: Requester,
  ): Promise<FileQueryResult> {
    if (files.length === 0) throw new FileStoreError(400, "No files to query.");
    if (files.length > 200) throw new FileStoreError(400, "Too many files in one query (max 200).");
    const guard = validateReadOnlySql(sql);
    if (!guard.ok) throw new FileStoreError(400, guard.error!);
    const records: Array<(typeof files)[number] & { record: FileRecord }> = [];
    for (const f of files) records.push({ ...f, record: await this.getOwnedRecord(f.fileId, requester) });

    return this.untrusted(
      "file.queryMany",
      {
        files: records.map((r) => ({ dbPath: r.record.dbPath, takenAt: r.takenAt, sourceSync: r.sourceSync, tables: r.record.manifest.tables.map((t) => t.name) })),
        sql,
        maxRows: this.cfg.maxQueryRows,
        maxBytes: this.cfg.maxResultBytes,
        ...this.bounded(this.cfg.queryTimeoutMs * 2),
      },
      this.cfg.queryTimeoutMs * 2,
      `${records.length} snapshot${records.length === 1 ? "" : "s"} of a page, newest ${records[0].fileId}`,
    );
  }

  /**
   * A query's whole result, or a refusal: for a reader that turns the rows
   * into something a person receives (a workbook sheet, a report's dataset),
   * where a result cut at query()'s small cap would look complete. One
   * execution, so there are no pages to disagree with one another. Not for
   * showing rows to the assistant; query() is, and it says when it cuts.
   */
  async queryWhole(fileId: string, sql: string, requester: Requester): Promise<FileQueryResult> {
    const record = await this.getOwnedRecord(fileId, requester);
    const guard = validateReadOnlySql(sql);
    if (!guard.ok) throw new FileStoreError(400, guard.error!);
    const res = await this.untrusted(
      "file.query",
      { dbPath: record.dbPath, sql, maxRows: DOC_SOURCE_MAX_ROWS, maxBytes: DOC_SOURCE_MAX_BYTES, ...this.bounded(this.cfg.queryTimeoutMs) },
      this.cfg.queryTimeoutMs,
      `whole read of ${fileId}`,
    );
    if (res.truncated) {
      throw new FileStoreError(
        422,
        `The query returns more rows than can be read whole (${DOC_SOURCE_MAX_ROWS.toLocaleString("en-US")} rows or ${DOC_SOURCE_MAX_BYTES / (1024 * 1024)} MB). Nothing was read. Aggregate or narrow it.`,
      );
    }
    return res;
  }

  async query(
    fileId: string,
    sql: string,
    requester: Requester,
  ): Promise<FileQueryResult> {
    const record = await this.getOwnedRecord(fileId, requester);
    const guard = validateReadOnlySql(sql);
    if (!guard.ok) throw new FileStoreError(400, guard.error!);
    return this.untrusted("file.query", { dbPath: record.dbPath, sql, maxRows: this.cfg.maxQueryRows, maxBytes: this.cfg.maxResultBytes, ...this.bounded(this.cfg.queryTimeoutMs) }, this.cfg.queryTimeoutMs, `file ${fileId}`);
  }

  /**
   * Server-side paginated / sorted / filtered read of a snapshot — the engine
   * behind arbitrary-size artifact tables. Builds a bounded SQL query against
   * the pinned DuckDB (columns validated against the table's real schema, values
   * single-quote-escaped) and runs it in the read-only sandbox. Returns one page
   * of rows plus the total count for the current filter, so the client never
   * loads more than a page regardless of report size.
   */
  async queryRows(
    fileId: string,
    requester: Requester,
    opts: {
      page: number;
      pageSize: number;
      sort?: { key: string; direction: "asc" | "desc" };
      filters?: { column: string; operator: string; value: string }[];
      /** Which sheet/table to page (name or original sheetName); default = first. */
      table?: string;
    },
  ): Promise<{ rows: Record<string, unknown>[]; total: number; columns: FileColumn[] }> {
    const record = await this.getOwnedRecord(fileId, requester);
    const table = selectTable(record.manifest, opts.table);
    const tbl = quoteIdent(table.name);
    const { where, orderBy } = buildRowsClauses(table, opts);

    const pageSize = Math.min(Math.max(Math.floor(opts.pageSize) || 100, 1), 1000);
    const page = Math.max(1, Math.floor(opts.page) || 1);
    const offset = (page - 1) * pageSize;

    return this.withQueryConn(record.dbPath, async (conn, bounded) => {
      const countReader = await bounded(conn.runAndReadAll(`SELECT count(*) AS c FROM ${tbl} ${where}`));
      const total = Number(countReader.getRowObjects()[0]?.c ?? 0);
      // `rowid` gives a stable per-row key for the client (the snapshot is
      // immutable). It's added as `_id` and isn't in the manifest columns, so
      // it never renders as a data column.
      const reader = await bounded(
        conn.runAndReadUntil(`SELECT *, rowid AS _id FROM ${tbl} ${where} ${orderBy} LIMIT ${pageSize} OFFSET ${offset}`, pageSize + 1),
      );
      const columns: FileColumn[] = reader
        .columnNames()
        .map((name, i) => ({ name, type: String(reader.columnTypes()[i]) }))
        .filter((c) => c.name !== "_id");
      const { rows } = fitBytes(reader.getRowObjects().map((r) => normalizeRow(r)), this.cfg.maxResultBytes);
      return { rows, total, columns };
    });
  }

  // -------------------------------------------------------------------------
  // Binary download / export
  // -------------------------------------------------------------------------

  /**
   * Path + name of a snapshot's pinned binary, for streaming a native download.
   * Only xlsx artifacts carry a workbook binary; rows-only snapshots don't.
   */
  async getBinaryInfo(
    fileId: string,
    requester: Requester,
  ): Promise<{ path: string; filename: string }> {
    const record = await this.getOwnedRecord(fileId, requester);
    if (record.manifest.kind !== "xlsx") {
      throw new FileStoreError(400, "This artifact has no downloadable workbook file.");
    }
    return { path: record.uploadPath, filename: record.manifest.filename };
  }

  /**
   * On-the-fly rendition of a snapshot table — the "Download as…" path for
   * report artifacts. CSV streams from DuckDB into a scratch file the caller
   * sends and removes, so a report of any size exports whole. XLSX is built in
   * memory by ExcelJS and is capped; `truncated` says when that happened.
   */
  async exportRows(
    fileId: string,
    requester: Requester,
    opts: { format: "csv" | "xlsx"; table?: string } & RowsClauseOpts,
  ): Promise<
    | { filename: string; contentType: string; path: string }
    | { filename: string; contentType: string; buffer: Buffer; truncated: boolean }
  > {
    const record = await this.getOwnedRecord(fileId, requester);
    const table = selectTable(record.manifest, opts.table);
    const base = (record.manifest.filename || "export").replace(/\.[^.]+$/, "") || "export";
    // The rendition honours the same filter/sort the table page does, so a
    // filtered view downloads as the filtered view. Unfiltered callers get
    // the whole table, as before.
    const { where, orderBy } = buildRowsClauses(table, opts);

    if (opts.format === "csv") {
      const path = join(this.cfg.dir, `${randomUUID()}.export.csv`);
      try {
        await this.writeTableCsv(record.dbPath, table, path, where, orderBy);
      } catch (err) {
        await rm(path, { force: true }).catch(() => {});
        throw err;
      }
      return { path, filename: `${base}.csv`, contentType: "text/csv; charset=utf-8" };
    }

    // Trailing all-empty rows ride along in some snapshots (trailing blank
    // lines in an ingested sheet, empty objects in an agent's rows) — in a
    // downloaded file they read as a formatting bug, so the rendition trims
    // them. Trailing only: an interior blank row stays, faithfully.
    const all = await this.readTableRows(record.dbPath, table.name, EXPORT_XLSX_MAX_ROWS + 1, where, orderBy);
    const rows = trimTrailingEmptyRows(all.slice(0, EXPORT_XLSX_MAX_ROWS));
    // Styled defaults for the rendition: header row shaded + frozen, columns
    // sized/formatted by inference (see inferColumns) — the export opens
    // readable in Excel/Numbers instead of raw keys in 8.43-char columns.
    const wb = buildWorkbook([
      { name: table.sheetName || table.name, rows, style: { header: { bold: true, fill: "#F2F2F2" }, freeze: "A2" } },
    ]);
    return {
      buffer: Buffer.from(await wb.xlsx.writeBuffer()),
      filename: `${base}.xlsx`,
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      truncated: all.length > EXPORT_XLSX_MAX_ROWS,
    };
  }

  /**
   * A new pinned artifact from a read-only query over an existing file. The
   * result streams from DuckDB into a staged NDJSON file and is ingested like
   * any dataset, so a report built from an attachment never passes through
   * the caller (or a model's context). Capped by maxIngestRows like every artifact.
   */
  async materializeFromQuery(fileId: string, sql: string, tableName: string, requester: Requester): Promise<FileManifest> {
    const record = await this.getOwnedRecord(fileId, requester);
    const guard = validateReadOnlySql(sql);
    if (!guard.ok) throw new FileStoreError(400, guard.error!);
    const staged = await this.stagingPath();
    let rowCount = 0;
    let columns: string[] = [];
    try {
      ({ rowCount, columns } = await this.untrusted(
        "file.materialize",
        { dbPath: record.dbPath, sql, stagedPath: staged, maxIngestRows: this.cfg.maxIngestRows, ...this.bounded(EXPORT_STEP_TIMEOUT_MS) },
        MATERIALIZE_TOTAL_MS,
        `file ${fileId}, to a new file`,
      ));
    } catch (err) {
      await rm(staged, { force: true }).catch(() => {});
      throw err;
    }
    return this.materializeDatasets([{ name: tableName, sourcePath: staged, rowCount, columns }], requester);
  }

  /**
   * Whole table → CSV file, one DuckDB chunk at a time, with a UTF-8 BOM so
   * Excel detects the encoding. Trailing all-empty rows are held back and only
   * written if data follows, which trims them without a second pass.
   */
  private async writeTableCsv(dbPath: string, table: FileTableManifest, outPath: string, where = "", orderBy = ""): Promise<void> {
    await this.withQueryConn(
      dbPath,
      async (conn, bounded) => {
        // In a transaction, so that rows which stop coming can be told from
        // rows that have ended (see ../whole.ts).
        await conn.run("BEGIN TRANSACTION READ ONLY");
        const result = await bounded(conn.stream(`SELECT * FROM ${quoteIdent(table.name)} ${where} ${orderBy}`));
        const names = result.columnNames();
        const out = lineWriter(outPath);
        const line = (row: Record<string, unknown>) => names.map((c) => csvField(csvText(row[c]))).join(",") + "\r\n";
        try {
          await out.write("\uFEFF" + names.map(csvField).join(",") + "\r\n");
          let heldEmpty = "";
          for (;;) {
            const chunk = await bounded(result.fetchChunk());
            if (!chunk || chunk.rowCount === 0) {
              if (!(await bounded(endedWhole(conn)))) throw new FileStoreError(500, "The table could not be read to its end, so no file was made of it. Try again.");
              break;
            }
            let text = "";
            for (const raw of chunk.getRowObjects(names)) {
              const row = normalizeRow(raw);
              const l = line(row);
              if (names.every((c) => csvText(row[c]) === "")) {
                heldEmpty += l;
              } else {
                text += heldEmpty + l;
                heldEmpty = "";
              }
            }
            if (text) await out.write(text);
          }
          await out.end();
        } catch (err) {
          out.destroy();
          throw err;
        }
      },
      { timeoutMs: EXPORT_STEP_TIMEOUT_MS },
    );
  }

  /** Read up to `limit` rows of a table from a snapshot's DuckDB (read-only sandbox). */
  private async readTableRows(dbPath: string, tableName: string, limit: number, where = "", orderBy = ""): Promise<Record<string, unknown>[]> {
    return this.withQueryConn(dbPath, async (conn, bounded) => {
      const reader = await bounded(conn.runAndReadUntil(`SELECT * FROM ${quoteIdent(tableName)} ${where} ${orderBy} LIMIT ${limit}`, limit + 1));
      return reader.getRowObjects().slice(0, limit).map((r) => normalizeRow(r));
    });
  }

  // -------------------------------------------------------------------------
  // Lookup / delete
  // -------------------------------------------------------------------------

  async getManifest(fileId: string, requester: Requester): Promise<FileManifest> {
    const record = await this.getOwnedRecord(fileId, requester);
    return record.manifest;
  }

  async list(requester: Requester): Promise<FileManifest[]> {
    let entries: string[];
    try {
      entries = await readdir(this.cfg.dir);
    } catch {
      return [];
    }
    const out: FileManifest[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const record = await this.readRecord(entry.slice(0, -5)).catch(() => null);
      if (record && this.ownsRecord(record, requester)) out.push(record.manifest);
    }
    return out;
  }

  /** Idempotent — deleting an unknown / already-gone file is a no-op success. */
  async delete(fileId: string, requester: Requester): Promise<void> {
    const record = await this.readRecord(fileId).catch(() => null);
    if (!record) return;
    if (!this.ownsRecord(record, requester)) {
      throw new FileStoreError(404, "File not found.");
    }
    await this.removeFiles(fileId, record);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async describeTable(
    conn: Awaited<ReturnType<DuckDBInstance["connect"]>>,
    tableName: string,
    sheetName?: string,
  ): Promise<FileTableManifest> {
    const descReader = await conn.runAndReadAll(`DESCRIBE ${quoteIdent(tableName)}`);
    const columns: FileColumn[] = descReader.getRowObjects().map((r) => ({
      name: stripNulls(String(r.column_name)),
      type: String(r.column_type),
    }));

    const countReader = await conn.runAndReadAll(
      `SELECT count(*) AS c FROM ${quoteIdent(tableName)}`,
    );
    const rowCount = Number(countReader.getRowObjects()[0]?.c ?? 0);

    const sampleReader = await conn.runAndReadAll(
      `SELECT * FROM ${quoteIdent(tableName)} LIMIT ${this.cfg.manifestSampleRows}`,
    );
    const sampleRows = sampleReader.getRowObjects().map((r) => normalizeRow(r, 200));

    return {
      name: tableName,
      ...(sheetName && sheetName !== tableName ? { sheetName } : {}),
      rowCount,
      columns,
      sampleRows,
    };
  }

  private recordPath(fileId: string): string {
    return join(this.cfg.dir, `${fileId}.json`);
  }

  private async readRecord(fileId: string): Promise<FileRecord> {
    if (!isSafeId(fileId)) throw new FileStoreError(400, "Invalid file id.");
    const raw = await readFile(this.recordPath(fileId), "utf8");
    return JSON.parse(raw) as FileRecord;
  }

  /**
   * Write a file record ATOMICALLY.
   *
   * writeFile truncates and then writes, so a concurrent reader can observe an
   * empty or partial file and fail to parse it. Writing to a temp file and
   * renaming makes the swap atomic on POSIX — a reader sees either the old
   * record or the new one, never a fragment.
   *
   * Every record write goes through here. The pinned-record read path no longer
   * writes at all, which removes the collision for artifacts; this protects the
   * attachment paths, which still need the refresh-on-use bump, and the ingest
   * paths, which write records while other requests may be reading them.
   */
  private async writeRecord(fileId: string, record: FileRecord): Promise<void> {
    const target = this.recordPath(fileId);
    // Same directory, so the rename is a metadata operation on one filesystem
    // rather than a copy across devices. Suffixed with the pid so two processes
    // sharing a store directory can't clobber each other's temp file.
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(record), "utf8");
      await rename(tmp, target);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  private async getOwnedRecord(
    fileId: string,
    requester: Requester,
    opts: { touch?: boolean } = {},
  ): Promise<FileRecord> {
    let record: FileRecord;
    try {
      record = await this.readRecord(fileId);
    } catch (err) {
      if (err instanceof FileStoreError) throw err;
      // ENOENT is the only "not found". Anything else — a partial read, a
      // permissions problem, malformed JSON — is a server fault, and reporting
      // it as 404 is how a transient IO error reached users as "this artifact
      // was deleted". Callers cannot tell those apart from a status alone.
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        throw new FileStoreError(404, "File not found. It may have expired.");
      }
      throw withDetail(new FileStoreError(500, "Could not read the file record."), err);
    }
    if (!this.ownsRecord(record, requester)) {
      // Don't leak existence to a non-owner.
      throw new FileStoreError(404, "File not found.");
    }
    // Refresh-on-use: bump the TTL clock so a file that's still being queried in
    // an active conversation doesn't get swept out from under it. Best-effort —
    // never fail a read because the touch couldn't be persisted.
    //
    // Skipped for PINNED records, which is every durable artifact snapshot. The
    // sweep never consults createdAtMs for those (see cleanup: `!record.pinned
    // && ...`), so the write bought nothing — and it made every read of an
    // artifact a concurrent writer of that artifact's own record. A composite
    // artifact fetches one dataset per section at once, so opening one had
    // several readers racing several writers on the same file; the loser parsed
    // a half-written record and, before the fix above, reported it as 404.
    //
    // Not when the caller is about to write the record itself (adopting a
    // result): two writes of one record at once can leave the older one.
    if (!record.pinned && opts.touch !== false) {
      record.createdAtMs = Date.now();
      void this.writeRecord(fileId, record).catch(() => {});
    }
    return record;
  }

  /**
   * Ownership: enforced only when both sides carry the identity field. The
   * connection-level bearer token already proves the caller is the trusted
   * proxy; this is org/user-scoped defense-in-depth for shared app-servers.
   * System / out-of-band callers (no identity) are allowed, matching the
   * rest of app-server's trust model.
   */
  private ownsRecord(record: FileRecord, requester: Requester): boolean {
    // Org is the hard boundary. Within an org, attachments are shared (no
    // per-user scoping) — tighten here if strict per-user isolation is ever
    // needed.
    if (record.ownerOrgId && requester.orgId && record.ownerOrgId !== requester.orgId) {
      return false;
    }
    return true;
  }

  private async removeFiles(fileId: string, record: Partial<FileRecord>): Promise<void> {
    const targets = [
      record.uploadPath,
      record.dbPath,
      isSafeId(fileId)
        ? this.recordPath(fileId)
        : undefined,
      // Text-kind PDFs write a `${fileId}.text.json` sidecar next to the record.
      // The TTL sweep never sees it (isSafeId rejects the `${uuid}.text` slug
      // it would derive), so if we don't remove it here it leaks forever on
      // both explicit DELETE and TTL expiry.
      isSafeId(fileId) ? this.textPath(fileId) : undefined,
    ].filter(Boolean) as string[];
    await Promise.all(targets.map((p) => rm(p, { force: true }).catch(() => {})));
    // Sweep any leftover per-sheet scratch CSVs (xlsx ingestion).
    if (isSafeId(fileId)) {
      try {
        const entries = await readdir(this.cfg.dir);
        await Promise.all(
          entries
            .filter((e) => e.startsWith(`${fileId}__`) && e.endsWith(".csv"))
            .map((e) => rm(join(this.cfg.dir, e), { force: true }).catch(() => {})),
        );
      } catch {
        /* dir gone */
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Pick a snapshot table by name/sheetName, defaulting to the first. */
/**
 * Load a CSV into DuckDB in three tiers: inferred types; then all-text with
 * short rows padded (irregular width, stray quotes); then, only if the file
 * is still unparseable, error-skipping — and in that case the manifest says
 * how many rows were lost, so the agent reports it instead of guessing.
 */
async function loadCsvTable(
  conn: Awaited<ReturnType<DuckDBInstance["connect"]>>,
  tableName: string,
  csvPath: string,
  opts: { extra: string; expectedDelim?: string; label: string; dataRows: number; notes: string[] },
): Promise<void> {
  const t = quoteIdent(tableName);
  const path = sqlString(csvPath);
  const columnCount = async () =>
    Number((await conn.runAndReadAll(`SELECT count(*) AS c FROM (DESCRIBE ${t})`)).getRowObjects()[0]?.c ?? 0);
  // Only consulted when the sniffer collapses the file to one column.
  const headerHasDelim = async () => {
    if (!opts.expectedDelim) return false;
    const { createReadStream } = await import("node:fs");
    const head: string = await new Promise((resolve, reject) => {
      const rs = createReadStream(csvPath, { encoding: "utf8", start: 0, end: 8191 });
      let buf = "";
      rs.on("data", (c: string | Buffer) => { buf += String(c); });
      rs.on("end", () => resolve(buf));
      rs.on("error", reject);
    });
    return head.split(/\r?\n/, 1)[0].includes(opts.expectedDelim);
  };
  const rowCount = async (name: string) =>
    Number((await conn.runAndReadAll(`SELECT count(*) AS c FROM ${quoteIdent(name)}`)).getRowObjects()[0]?.c ?? 0);
  const forcedDelim =
    opts.expectedDelim && !opts.extra.includes("delim=") ? `, delim=${sqlString(opts.expectedDelim)}` : "";
  const tier2 = (name: string) =>
    conn.run(
      `CREATE TABLE ${quoteIdent(name)} AS SELECT * FROM read_csv_auto(${path}, all_varchar=true, null_padding=true, strict_mode=false${opts.extra}${forcedDelim})`,
    );
  try {
    await conn.run(`CREATE TABLE ${t} AS SELECT * FROM read_csv_auto(${path}, sample_size=-1${opts.extra})`);
    // The sniffer can "succeed" on garbage: a stray quote swallows the rest
    // of the file into one field, or a comma file reads as a single column.
    // When the row count falls short of what the file holds, compare with
    // the tolerant parse and keep whichever kept more rows.
    const kept = await rowCount(tableName);
    const suspicious = kept < opts.dataRows || ((await columnCount()) === 1 && (await headerHasDelim()));
    if (!suspicious) return;
    const alt = `${tableName}__tolerant`;
    try {
      await tier2(alt);
      if ((await rowCount(alt)) > kept) {
        await conn.run(`DROP TABLE ${t}`);
        await conn.run(`ALTER TABLE ${quoteIdent(alt)} RENAME TO ${t}`);
        opts.notes.push(`${opts.label}: irregular rows; columns treated as text so no rows were lost.`);
      } else {
        await conn.run(`DROP TABLE ${quoteIdent(alt)}`);
      }
      return;
    } catch {
      await conn.run(`DROP TABLE IF EXISTS ${quoteIdent(alt)}`);
      return; // keep the inferred table
    }
  } catch {
    await conn.run(`DROP TABLE IF EXISTS ${t}`);
  }
  try {
    await tier2(tableName);
    opts.notes.push(`${opts.label}: types could not be inferred; columns treated as text.`);
    return;
  } catch {
    await conn.run(`DROP TABLE IF EXISTS ${t}`);
  }
  await conn.run(
    `CREATE TABLE ${t} AS SELECT * FROM read_csv_auto(${path}, all_varchar=true, ignore_errors=true${opts.extra}${forcedDelim})`,
  );
  const kept = Number(
    (await conn.runAndReadAll(`SELECT count(*) AS c FROM ${t}`)).getRowObjects()[0]?.c ?? 0,
  );
  const lost = Math.max(0, opts.dataRows - kept);
  opts.notes.push(
    lost > 0
      ? `${opts.label}: ${lost} of ${opts.dataRows} rows could not be parsed and were dropped; columns treated as text.`
      : `${opts.label}: types could not be inferred; columns treated as text.`,
  );
}

/** Newline count of a text file, streamed (files can be up to the upload cap). */
async function countLines(path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    let n = 0;
    let sawAny = false;
    let endedWithNewline = false;
    createReadStream(path)
      .on("data", (chunk: Buffer | string) => {
        const b = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        sawAny = sawAny || b.length > 0;
        for (let i = 0; i < b.length; i++) if (b[i] === 10) n++;
        if (b.length > 0) endedWithNewline = b[b.length - 1] === 10;
      })
      .on("end", () => resolve(sawAny && !endedWithNewline ? n + 1 : n))
      .on("error", reject);
  });
}

/** What Excel shows in the cell: rich text flattened, formula results, ISO dates, "" for empty. */
function cellDisplayText(cell: ExcelJS.Cell): string {
  const v = cell.value as unknown;
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object") {
    const o = v as { result?: unknown; richText?: unknown; text?: unknown; error?: unknown };
    if (o.result instanceof Date) return o.result.toISOString();
    if (o.result !== undefined && o.result !== null && typeof o.result !== "object") return String(o.result);
  }
  try {
    // Not always text: a cell that is a link over a number gives the number,
    // and a workbook with one such cell could not be taken in at all.
    return String(cell.text ?? "");
  } catch {
    return typeof v === "object" ? "" : String(v);
  }
}

function csvField(s: string): string {
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}


/** A cell value as CSV text: null and undefined are empty, everything else as-is. */
function csvText(v: unknown): string {
  return v === null || v === undefined ? "" : String(v);
}


/**
 * NDJSON → table. Types are inferred from the whole file, not a sample: a
 * column that is empty for its first 20k rows must not come out as JSON text.
 * If inference still fails (a late "N/A" in a number column), everything loads
 * as text instead of the whole photo failing and parking an alert. Returns
 * true when that fallback was used.
 */
async function loadJsonTable(conn: DuckDBConnection, table: string, path: string, columns: string[]): Promise<boolean> {
  const source = `${sqlString(path)}, format='newline_delimited', maximum_object_size=16777216`;
  try {
    await conn.run(`CREATE TABLE ${table} AS SELECT * FROM read_json_auto(${source}, sample_size=-1)`);
    // A column whose values disagree (numbers, then "N/A") comes out as JSON,
    // which reads back as quoted text. Plain text is what a person and the
    // agent expect; convert it in place and say so.
    // An all-NULL column also comes out as JSON; it becomes text quietly.
    const jsonColumns = (await conn.runAndReadAll(`SELECT column_name FROM (DESCRIBE ${table}) WHERE column_type = 'JSON'`))
      .getRowObjects()
      .map((r) => String(r.column_name));
    let mixed = false;
    for (const c of jsonColumns) {
      const filled = (await conn.runAndReadAll(`SELECT count(*) AS n FROM ${table} WHERE ${quoteIdent(c)} IS NOT NULL`)).getRowObjects()[0];
      if (Number(filled?.n ?? 0) > 0) mixed = true;
      await conn.run(`ALTER TABLE ${table} ALTER COLUMN ${quoteIdent(c)} SET DATA TYPE VARCHAR USING ${quoteIdent(c)}->>'$'`);
    }
    return mixed;
  } catch (err) {
    const cols = columns.filter((c) => /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(c));
    if (cols.length === 0) throw err;
    const asText = cols.map((c) => `${sqlString(c)}: 'VARCHAR'`).join(", ");
    await conn.run(`CREATE TABLE ${table} AS SELECT * FROM read_json(${source}, columns={${asText}})`);
    return true;
  }
}

/**
 * Write one worksheet as CSV from display text. Only populated rows are
 * visited and only cells that exist — never the declared range, which one
 * stray value at row 20,000 can stretch into millions of empty cells (each
 * one an object). Leading rows carrying at most one distinct value (a merged
 * title, a blank spacer) are skipped until the first row with two or more
 * distinct cells — that row is the header. Trailing all-empty columns are
 * trimmed; columns past MAX_SHEET_COLUMNS are dropped and counted. Returns
 * dataRows = -1 for a sheet with no usable rows at all.
 */
async function writeSheetCsv(
  ws: ExcelJS.Worksheet,
  csvPath: string,
  maxRows: number,
): Promise<{ dataRows: number; skippedTitleRows: number; droppedColumns: number }> {
  if (ws.actualRowCount > maxRows) {
    throw new FileStoreError(
      413,
      `Sheet "${ws.name}" has too many rows (${ws.actualRowCount.toLocaleString()}). Maximum is ${maxRows.toLocaleString()}.`,
    );
  }
  const rows: string[][] = [];
  let width = 0;
  let maxCol = 0;
  ws.eachRow({ includeEmpty: false }, (row) => {
    const vals: string[] = [];
    row.eachCell({ includeEmpty: false }, (cell, col) => {
      if (col > maxCol) maxCol = col;
      if (col > MAX_SHEET_COLUMNS) return;
      const text = stripNulls(cellDisplayText(cell));
      if (text === "") return;
      while (vals.length < col - 1) vals.push("");
      vals.push(text);
    });
    if (vals.length > width) width = vals.length;
    rows.push(vals);
  });
  while (rows.length > 0 && rows[rows.length - 1].length === 0) rows.pop();
  if (rows.length === 0 || width === 0) return { dataRows: -1, skippedTitleRows: 0, droppedColumns: 0 };

  const distinct = (vals: string[]) => new Set(vals.filter((v) => v !== "")).size;
  const firstWide = rows.findIndex((vals) => distinct(vals) >= 2);
  // A one-column sheet has no "wide" row; keep everything from the first non-empty row.
  const headerIndex = firstWide >= 0 ? firstWide : rows.findIndex((vals) => distinct(vals) >= 1);
  const skippedTitleRows = firstWide >= 0 ? rows.slice(0, headerIndex).filter((vals) => distinct(vals) === 1).length : 0;

  const out = lineWriter(csvPath);
  const CHUNK = 5000;
  try {
    for (let i = headerIndex; i < rows.length; i += CHUNK) {
      const text = rows
        .slice(i, i + CHUNK)
        .map((vals) => {
          const padded = vals.length < width ? vals.concat(new Array(width - vals.length).fill("")) : vals;
          return padded.map(csvField).join(",");
        })
        .join("\n") + "\n";
      await out.write(text);
    }
    await out.end();
  } catch (err) {
    out.destroy();
    throw err;
  }
  return { dataRows: rows.length - headerIndex - 1, skippedTitleRows, droppedColumns: Math.max(0, maxCol - MAX_SHEET_COLUMNS) };
}

function selectTable(manifest: FileManifest, name?: string): FileTableManifest {
  if (!name) {
    const t = manifest.tables[0];
    if (!t) throw new FileStoreError(404, "Artifact has no data table.");
    return t;
  }
  const t = manifest.tables.find((x) => x.name === name || x.sheetName === name);
  if (!t) {
    const have = manifest.tables.map((x) => x.sheetName || x.name).join(", ");
    throw new FileStoreError(404, `Sheet "${name}" not found. Available: ${have || "(none)"}.`);
  }
  return t;
}

/**
 * SQL expression that coerces a numeric-looking value to DOUBLE for sorting and
 * comparison, even when the column is stored as text because of display
 * formatting — "98.20%", "4,600", "₱1,234". Strips a whitelist of formatting
 * characters (percent, thousands separators, currency symbols, spaces) then
 * TRY_CASTs; the minus sign is preserved so negatives still parse. Genuine text
 * (e.g. "May 2026") doesn't reduce to a number → NULL, so callers fall back to
 * a text comparison. `expr` must already be a quoted identifier or literal.
 */
/** The filter/sort a table page or export honours. Shared so "Download as…"
 *  produces exactly the rows the user is looking at: the desktop sends the
 *  same _cf_/sort on both, and this is the one place they turn into SQL. */
export type RowsClauseOpts = {
  sort?: { key: string; direction: "asc" | "desc" };
  filters?: { column: string; operator: string; value: string }[];
};

/** WHERE/ORDER BY for a snapshot table. Only recognized columns/operators;
 *  values are escaped. Semantics mirror the client's inline filters
 *  (case-insensitive contains/equals, numeric gt/lt, empty/not_empty). */
function buildRowsClauses(table: FileTableManifest, opts: RowsClauseOpts): { where: string; orderBy: string } {
  const validCols = new Set(table.columns.map((c) => c.name));
  const clauses: string[] = [];
  for (const f of opts.filters ?? []) {
    if (!validCols.has(f.column)) continue;
    const col = quoteIdent(f.column);
    const val = sqlString(f.value ?? "");
    switch (f.operator) {
      case "contains":
        clauses.push(`strpos(lower(CAST(${col} AS VARCHAR)), lower(${val})) > 0`);
        break;
      case "equals":
        clauses.push(`lower(CAST(${col} AS VARCHAR)) = lower(${val})`);
        break;
      case "gt":
        clauses.push(`${numericCoerce(col)} > ${numericCoerce(val)}`);
        break;
      case "lt":
        clauses.push(`${numericCoerce(col)} < ${numericCoerce(val)}`);
        break;
      case "empty":
        clauses.push(`(${col} IS NULL OR CAST(${col} AS VARCHAR) = '')`);
        break;
      case "not_empty":
        clauses.push(`(${col} IS NOT NULL AND CAST(${col} AS VARCHAR) <> '')`);
        break;
      default:
        break;
    }
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

  let orderBy = "";
  if (opts.sort && validCols.has(opts.sort.key)) {
    const dir = opts.sort.direction === "desc" ? "DESC" : "ASC";
    const col = quoteIdent(opts.sort.key);
    // Sort numerically even when the column is stored as text because of
    // display formatting ("98.20%", "4,600", "₱1,234") — otherwise ORDER BY
    // collates as strings and "8.71%" lands above "78.16%". Genuine text
    // (e.g. "May 2026") coerces to NULL, so it falls through to the
    // lexicographic tie-break; native numeric columns are unaffected.
    orderBy = `ORDER BY ${numericCoerce(col)} ${dir} NULLS LAST, ${col} ${dir} NULLS LAST`;
  }
  return { where, orderBy };
}

function numericCoerce(expr: string): string {
  return `TRY_CAST(regexp_replace(CAST(${expr} AS VARCHAR), '[%,$€£₱ ]', '', 'g') AS DOUBLE)`;
}

/**
 * True when `dir` resolves at or under the OS temp dir. Checks both the raw
 * temp path and its realpath (on macOS `/tmp` → `/private/tmp`, and `$TMPDIR`
 * lives under `/var/folders/...`) so a symlinked or canonical form is caught
 * either way. Used to reject a store dir that the OS would wipe on reboot.
 */
async function isUnderTmp(dir: string): Promise<boolean> {
  const target = resolvePath(dir);
  const roots = new Set<string>([resolvePath(tmpdir())]);
  try {
    roots.add(await realpath(tmpdir()));
  } catch {
    /* tmpdir always exists in practice; ignore */
  }
  for (const root of roots) {
    const rel = relative(root, target);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) return true;
  }
  return false;
}

/**
 * Decode an uploaded text file (CSV/TSV) to a clean UTF-8 buffer. Excel often
 * exports CSV as UTF-16 (LE/BE, usually with a BOM) or UTF-8-with-BOM; DuckDB's
 * read_csv_auto assumes UTF-8 and produces garbage (null-byte-laden column
 * names) otherwise. Detect the encoding and transcode, stripping any BOM.
 * Returns the (possibly unchanged) buffer plus a label when re-encoded.
 */
function decodeTextBufferToUtf8(buffer: Buffer): { data: Buffer; reencoded?: string } {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return { data: Buffer.from(new TextDecoder("utf-16le").decode(buffer), "utf8"), reencoded: "UTF-16" };
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return { data: Buffer.from(new TextDecoder("utf-16be").decode(buffer), "utf8"), reencoded: "UTF-16" };
  }
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return { data: buffer.subarray(3), reencoded: "UTF-8 (BOM stripped)" }; // strip UTF-8 BOM
  }
  // No BOM: sniff for UTF-16 by null-byte density. ASCII text in UTF-16 has a
  // null byte for (almost) every character — a strong, cheap signal.
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  let nullCount = 0;
  for (let i = 0; i < sample.length; i++) if (sample[i] === 0x00) nullCount++;
  if (sample.length > 0 && nullCount / sample.length > 0.2) {
    // Guess LE vs BE: UTF-16LE puts the null in odd byte positions for ASCII.
    let oddNulls = 0;
    for (let i = 1; i < sample.length; i += 2) if (sample[i] === 0x00) oddNulls++;
    const enc = oddNulls > nullCount / 2 ? "utf-16le" : "utf-16be";
    return { data: Buffer.from(new TextDecoder(enc).decode(buffer), "utf8"), reencoded: "UTF-16" };
  }
  return { data: buffer };
}


function detectKind(filename: string): "csv" | "tsv" | "xlsx" | null {
  const ext = extname(filename).toLowerCase();
  if (ext === ".csv") return "csv";
  if (ext === ".tsv" || ext === ".tab") return "tsv";
  if (ext === ".xlsx") return "xlsx";
  return null;
}

function mb(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}


/** Double-quote a SQL identifier, escaping embedded double quotes. */
function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Derive a SQL-friendly table name from a sheet name and ensure uniqueness
 * within a workbook. Lowercases, replaces non-alphanumerics with `_`,
 * ensures it doesn't start with a digit, and de-duplicates with a suffix.
 */
function uniqueIdent(raw: string, used: Set<string>): string {
  let base = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (base.length === 0) base = "sheet";
  if (/^[0-9]/.test(base)) base = `s_${base}`;
  let name = base;
  let n = 2;
  while (used.has(name)) name = `${base}_${n++}`;
  used.add(name);
  return name;
}

/** fileIds are UUIDs we generate — reject anything that isn't, to keep paths safe. */
function isSafeId(id: string): boolean {
  return /^[0-9a-fA-F-]{8,64}$/.test(id);
}

/**
 * Loose RFC 6838 media-type shape: `type/subtype[+suffix][; parameter]`. The
 * strict grammar is fiddly and we only need enough validation to reject
 * control characters (which would corrupt the `Content-Type` header at read
 * time) and obviously-malformed strings. Kept permissive on parameter syntax
 * because real-world uploads include quoted charsets, boundary marks, etc.
 */
function isSafeMimeType(m: string): boolean {
  if (typeof m !== "string" || m.length === 0 || m.length > 255) return false;
  // No control chars, no CR/LF (header injection).
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(m)) return false;
  return /^[a-zA-Z0-9][a-zA-Z0-9!#$&^_\-.+]*\/[a-zA-Z0-9!#$&^_\-.+]+(;.*)?$/.test(m);
}






