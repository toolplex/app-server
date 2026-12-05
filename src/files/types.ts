// ---------------------------------------------------------------------------
// File attachments — smart handling for tabular uploads (CSV / XLSX)
//
// Instead of dumping a file's raw text into the agent's context (which is
// token-heavy and hallucination-prone for tabular data), an uploaded file is
// ingested into an isolated, read-only DuckDB database. The agent receives a
// compact MANIFEST (sheets/tables · columns + inferred types · row counts ·
// a few sample rows) and pulls exactly what it needs on demand via read-only
// SQL against that one file.
//
// Isolation: one DuckDB database per upload, opened for queries with external
// filesystem access disabled and configuration locked — so a query can reach
// neither the host filesystem, the app's own reporting DB, nor another
// upload's data. See store.ts for the sandbox config.
// ---------------------------------------------------------------------------

/** The most rows a file in the store may hold unless files.maxIngestRows says otherwise. */
export const DEFAULT_MAX_INGEST_ROWS = 2_000_000;

export interface FilesConfig {
  /**
   * On unless set to false. File handling is part of what an app server is —
   * chat attachments, page snapshots, alerts and history all live in its
   * store — so a server that omits `files` entirely still has it. Set
   * `enabled: false` only for a server that must run without DuckDB.
   */
  enabled?: boolean;
  /**
   * The single persistent store holding uploaded files (smart attachments) AND
   * durable pinned snapshots (artifacts), their per-file DuckDB databases, and
   * sidecar manifests. Created on demand. Default:
   * `<process.cwd()>/.toolplex-app-files`.
   *
   * MUST be on durable storage — it is a startup error for this to resolve
   * under the OS temp dir. Lifecycle is app-controlled only (our TTL sweep of
   * abandoned attachments + explicit deletes); the OS must never delete our
   * data. macOS in particular clears `$TMPDIR` on reboot and prunes it after
   * ~3 days, which would silently destroy saved reports, charts, and in-use
   * attachments.
   */
  dir?: string;
  /**
   * @deprecated No-op since 0.8.12. Records are never swept: a file lives
   * until it is deleted. Accepted so existing configs keep compiling.
   */
  ttlMinutes?: number;
  /** Reject uploads larger than this. Default: 100 MB. */
  maxUploadBytes?: number;
  /** Hard cap on rows returned by a single query. Default: 1000. */
  maxQueryRows?: number;
  /** Refuse new snapshots when the volume has less free space than this (default 2 GB). */
  minFreeBytes?: number;
  /**
   * Hard cap on the serialized byte size of a query result. Rows are dropped
   * (and `truncated` set) until the payload fits. Default: 512 KB.
   */
  maxResultBytes?: number;
  /** Per-query wall-clock timeout in ms. Default: 15000. */
  queryTimeoutMs?: number;
  /** Sample rows embedded per table in the manifest. Default: 5. */
  manifestSampleRows?: number;
  // --- Resource guards (DoS hardening) ---
  /**
   * Max ingests running concurrently in this process: uploads, workbooks
   * built by POST /documents, and query results being loaded. Bounds peak
   * memory (the main lever against zip-bomb / many-large-file memory
   * exhaustion). Default: 4.
   */
  maxConcurrentIngests?: number;
  /**
   * How long an ingest waits for one of those turns before it is answered
   * 503 "busy", in ms. Waiters are served first come, first served.
   * Default 10000; at most 15000. The ToolPlex API gives an upload or a
   * workbook 30 s in all, and the work itself needs most of that once its
   * turn comes. 0 answers busy at once, as before 0.11.0.
   */
  ingestWaitMs?: number;
  /**
   * How many ingests may wait for a turn at once. One more is answered 503
   * at once: a waiting request holds its body in memory. Default: twice
   * maxConcurrentIngests, and at least 2.
   */
  maxQueuedIngests?: number;
  /**
   * @deprecated No-op since 0.8.0. The total-bytes cap was removed: user
   * files are durable by default and disk headroom is an operational
   * concern (monitor/alert on the host), not an upload-time rejection.
   * Accepted so existing configs keep compiling; ignored.
   */
  maxTotalBytes?: number;
  /**
   * Reject a file whose ingested table exceeds this row count. Prevents
   * absurdly large tables reaching the query layer. Default: 2,000,000.
   */
  maxIngestRows?: number;
  /**
   * Allowlisted root directories the app-server may read report files from
   * when resolving a dataset pointer (`POST /datasets/resolve`). A pointer
   * path is canonicalized (symlinks resolved) and must live under one of
   * these roots — otherwise resolution is refused. Empty/absent (default)
   * disables path-based resolution entirely. This is the ONLY place an
   * external-ish filesystem path enters the un-sandboxed ingest instance, so
   * the allowlist is mandatory, not advisory.
   */
  reportDirs?: string[];
}

/** Resolved config with defaults applied — what the store actually uses. */
export interface ResolvedFilesConfig {
  dir: string;
  maxUploadBytes: number;
  maxQueryRows: number;
  minFreeBytes: number;
  maxResultBytes: number;
  queryTimeoutMs: number;
  manifestSampleRows: number;
  maxConcurrentIngests: number;
  ingestWaitMs: number;
  maxQueuedIngests: number;
  maxIngestRows: number;
  reportDirs: string[];
}

export interface FileColumn {
  /** Column name — the identifier the agent uses in SQL. */
  name: string;
  /** DuckDB-inferred type, e.g. "BIGINT", "VARCHAR", "DATE", "DOUBLE". */
  type: string;
}

export interface FileTableManifest {
  /**
   * SQL table name the agent queries. For CSV this is always `data`; for
   * XLSX it is the sanitized sheet name (or `sheet1`, `sheet2`, … on
   * collision / empty names — see `sheetName` for the original label).
   */
  name: string;
  /** Original worksheet name (XLSX only). */
  sheetName?: string;
  rowCount: number;
  columns: FileColumn[];
  /** First N rows, value-normalized and length-capped for compactness. */
  sampleRows: Record<string, unknown>[];
}

export interface FileManifest {
  fileId: string;
  filename: string;
  /**
   * Ingest kind. Tabular (csv/tsv/xlsx) files land in an isolated DuckDB db
   * and are queryable via `POST /files/:id/query`. `text` files (PDF/docx
   * with a successful text extraction — either from an embedded text stream
   * or from an OCR pass) skip DuckDB but keep an extracted-text sidecar,
   * served by `GET /files/:id/text`; the raw bytes are still available on
   * `/raw` for callers that need the image. `raw` files (images, scanned
   * PDFs where extraction failed, anything else non-tabular) skip DuckDB
   * entirely — the bytes are stored as-is and streamed back via
   * `GET /files/:id/raw`. Both `text` and `raw` carry `mimeType`; `text`
   * additionally carries `textStats` with overview counts + a first-page
   * preview so the agent can decide what to fetch. Both `text` and `raw`
   * have an empty `tables[]`.
   */
  kind: "csv" | "tsv" | "xlsx" | "raw" | "text";
  sizeBytes: number;
  tables: FileTableManifest[];
  /** IANA MIME type. Populated for `kind === "raw" | "text"`; absent for tabular kinds. */
  mimeType?: string;
  /**
   * Overview of the extracted text — populated only for `kind === "text"`.
   * Lets the agent see totals + a snippet without fetching the whole text
   * blob. `firstPagePreview` is the first ~500 chars of page 1.
   * `ocrApplied` is true iff Stage 2 (OCRmyPDF) ran during ingest, meaning
   * the source was image-based and the text came from OCR rather than an
   * embedded text stream — useful for the agent to know when accuracy is
   * lower than usual.
   */
  textStats?: {
    pageCount: number;
    wordCount: number;
    charCount: number;
    firstPagePreview: string;
    ocrApplied: boolean;
  };
  /** ISO timestamp of ingestion. */
  createdAt: string;
  /**
   * Non-fatal ingestion notes surfaced to the agent — e.g. "types could not
   * be inferred; all columns are text" or "skipped empty sheet 'Notes'".
   */
  notes?: string[];
}

export interface FileQueryResult {
  columns: FileColumn[];
  rows: Record<string, unknown>[];
  /** Rows returned after caps applied. */
  rowCount: number;
  /** True when the result was capped by row count or byte size. */
  truncated: boolean;
}
