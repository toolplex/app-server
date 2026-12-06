import { createReadStream } from "node:fs";
import { rm } from "node:fs/promises";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { AppServerConfig, UploadedFile } from "../types.js";
import { readUserHeaders, readOrgHeader } from "../user.js";
import { FileStore, FileStoreError, type Requester } from "../files/store.js";
import { withoutPaths } from "../errors.js";
import type { XlsxDocSpec } from "../files/documents.js";

/**
 * The body limit of the routes that take rows inline (POST /artifacts,
 * POST /documents): what the ToolPlex API itself accepts. The host's own
 * default (1 MB in Fastify) refused saves the API had let through.
 */
const JSON_BODY_LIMIT = 16 * 1024 * 1024;

/** The desktop's page-data contract, shared by /rows and /export:
 *  sort=key,dir and column filters as _cf_<col>__<op>=value. */
function parseRowsQuery(q: Record<string, string>): {
  sort?: { key: string; direction: "asc" | "desc" };
  filters: { column: string; operator: string; value: string }[];
} {
  let sort: { key: string; direction: "asc" | "desc" } | undefined;
  if (typeof q.sort === "string" && q.sort.includes(",")) {
    const [key, dir] = q.sort.split(",");
    if (key) sort = { key, direction: dir === "desc" ? "desc" : "asc" };
  }
  const filters: { column: string; operator: string; value: string }[] = [];
  for (const [k, v] of Object.entries(q)) {
    if (!k.startsWith("_cf_") || typeof v !== "string") continue;
    const rest = k.slice(4);
    const idx = rest.indexOf("__");
    if (idx === -1) continue;
    const operator = rest.slice(idx + 2);
    // empty / not_empty carry no value; the rest need one.
    if (v === "" && operator !== "empty" && operator !== "not_empty") continue;
    filters.push({ column: rest.slice(0, idx), operator, value: v });
  }
  return { sort, filters };
}

// ---------------------------------------------------------------------------
// File routes — upload, manifest, read-only query, delete.
//
// Mounted only when config.files?.enabled. All routes inherit the plugin's
// bearer-token auth hook. The FileStore owns ingestion, the DuckDB sandbox,
// and TTL cleanup. See src/files/ for the implementation.
// ---------------------------------------------------------------------------

export function registerFileRoutes(
  fastify: FastifyInstance,
  config: AppServerConfig,
  store: FileStore,
): void {
  // POST /files — multipart upload. Field name is flexible: the first file
  // part wins. Returns the manifest the desktop injects into chat context.
  //
  // Uploads are PINNED (durable) by default since 0.8.0: user files are
  // never TTL-swept — they live until explicitly deleted. A caller that
  // genuinely wants scratch semantics opts out with ?pinned=false.
  //
  // An `X-Upload-Id` header (a UUID the client minted) makes the upload
  // idempotent — see FileStore.ingest.
  fastify.post<{ Querystring: { pinned?: string } }>("/files", async (request, reply) => {
    const file = await readFirstFile(request, store.config.maxUploadBytes);
    if (!file) {
      return reply.code(400).send({ error: "No file found in the upload." });
    }
    const pinned = request.query?.pinned !== "false";
    const manifest = await store.ingest(file.filename, file.buffer, requesterOf(request), {
      pinned,
      fileId: uploadIdOf(request),
    });
    if (await forgetIfGone(request, reply, store, manifest.fileId, { keepIfRetried: true })) return reply;
    return reply.send({ manifest });
  });

  // POST /files/raw — JSON upload of a non-tabular ("raw") file. Body is
  // { filename, mimeType, dataBase64 }. Used by the cloud-agent to persist
  // PDF/image/docx bytes the desktop sent as base64 so the agent can re-read
  // them across turns via read_attachment. Multipart is not required because
  // the caller (cloud-agent) already has the bytes in memory as base64.
  //
  // bodyLimit follows maxUploadBytes: base64 expands the payload by 4/3, plus
  // the JSON envelope. The host Fastify instance's default bodyLimit is 1MB —
  // without this per-route override, real-world PDFs (5MB+) would be rejected
  // before reaching the handler with an unhelpful "Request body is too large".
  fastify.post<{
    Body: { filename?: string; mimeType?: string; dataBase64?: string; pinned?: boolean };
  }>("/files/raw", { bodyLimit: Math.ceil(store.config.maxUploadBytes * 1.4) + 1024 * 1024 }, async (request, reply) => {
    const body = request.body || {};
    if (typeof body.filename !== "string" || body.filename.length === 0) {
      return reply.code(400).send({ error: "Body must include a 'filename' string." });
    }
    if (typeof body.mimeType !== "string" || body.mimeType.length === 0) {
      return reply.code(400).send({ error: "Body must include a 'mimeType' string." });
    }
    if (typeof body.dataBase64 !== "string" || body.dataBase64.length === 0) {
      return reply.code(400).send({ error: "Body must include a 'dataBase64' string." });
    }
    // `Buffer.from(str, "base64")` silently decodes garbage — never throws. So
    // the try/catch that was here before was dead code, and malformed input
    // would become a partial-junk buffer that later failed PDF extraction with
    // an inscrutable error. Validate the shape up front: base64 alphabet only,
    // length %4 with at most two `=` pad chars. Whitespace is tolerated (some
    // clients wrap long payloads) but explicit control chars are rejected.
    const compact = body.dataBase64.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 !== 0) {
      return reply.code(400).send({ error: "Invalid base64 payload." });
    }
    const buffer = Buffer.from(compact, "base64");
    // Durable by default (see POST /files above); body.pinned === false opts out.
    const manifest = await store.ingest(body.filename, buffer, requesterOf(request), {
      rawMimeType: body.mimeType,
      pinned: body.pinned !== false,
      fileId: uploadIdOf(request),
    });
    if (await forgetIfGone(request, reply, store, manifest.fileId, { keepIfRetried: true })) return reply;
    return reply.send({ manifest });
  });

  // GET /files — list the caller's uploaded files (manifests).
  fastify.get("/files", async (request, reply) => {
    const files = await store.list(requesterOf(request));
    return reply.send({ files });
  });

  // GET /files/:id/manifest — re-fetch a single manifest.
  fastify.get<{ Params: { id: string } }>(
    "/files/:id/manifest",
    async (request, reply) => {
      const manifest = await store.getManifest(request.params.id, requesterOf(request));
      return reply.send({ manifest });
    },
  );

  // POST /files/:id/query — run one read-only SQL statement against the file.
  // An artifact is a file in the same store, so /artifacts/:id/query is the
  // same handler under its older name.
  // `whole: true` is for a reader that turns the rows into something a person
  // receives: the whole result in one execution, or a refusal, never a result
  // cut at the small cap that suits showing rows to the assistant.
  const queryHandler = async (
    request: FastifyRequest<{ Params: { id: string }; Body: { sql?: string; whole?: boolean } }>,
    reply: FastifyReply,
  ) => {
    const sql = request.body?.sql;
    if (typeof sql !== "string") {
      return reply.code(400).send({ error: "Body must include a 'sql' string." });
    }
    if (request.body?.whole === true) {
      return reply.send({ ...(await store.queryWhole(request.params.id, sql, requesterOf(request))), whole: true });
    }
    return reply.send(await store.query(request.params.id, sql, requesterOf(request)));
  };
  fastify.post("/files/:id/query", queryHandler);
  fastify.post("/artifacts/:id/query", queryHandler);

  // GET /files/:id/raw — stream a file's ORIGINAL bytes, any kind. Raw/text
  // serves the cloud-agent's read_attachment (re-inject bytes into a later
  // LLM turn); tabular serves the original workbook/CSV for downloads from
  // chat file links, attachment tiles, and page file cells (queries still go
  // through /query).
  fastify.get<{ Params: { id: string } }>(
    "/files/:id/raw",
    async (request, reply) => {
      const { manifest, uploadPath, sizeBytes } = await store.getRawOrTextBytes(
        request.params.id,
        requesterOf(request),
      );
      reply.header("Content-Type", manifest.mimeType || "application/octet-stream");
      reply.header("Content-Length", String(sizeBytes));
      reply.header("Content-Disposition", contentDisposition(manifest.filename));
      return reply.send(createReadStream(uploadPath));
    },
  );

  // GET /files/:id/text — return the extracted text of a text-kind file
  // (PDF that succeeded pdfjs or ocrmypdf extraction). Optional `?page=N`
  // (1-indexed) returns a single page; omitted or out-of-range returns all
  // pages joined by blank lines. Rejects non-text-kind fileIds with 400 so
  // callers routing /raw fileIds to /text fail loudly.
  //
  // Response shape: { manifest, text, page?, pageCount }.
  fastify.get<{ Params: { id: string }; Querystring: { page?: string } }>(
    "/files/:id/text",
    async (request, reply) => {
      const pageNum = request.query.page ? Number(request.query.page) : undefined;
      const page = pageNum !== undefined && Number.isFinite(pageNum) ? pageNum : undefined;
      const result = await store.getFileText(
        request.params.id,
        requesterOf(request),
        page,
      );
      return reply.send(result);
    },
  );

  // DELETE /files/:id — remove an upload (powers the desktop's cancel/remove).
  // Idempotent: deleting an unknown / expired file is a success.
  // DELETE /files/:id — remove a file and its data. Idempotent; /artifacts/:id
  // is the same handler under its older name.
  const deleteHandler = async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    await store.delete(request.params.id, requesterOf(request));
    return reply.send({ deleted: true });
  };
  fastify.delete("/files/:id", deleteHandler);
  fastify.delete("/artifacts/:id", deleteHandler);

  // -------------------------------------------------------------------------
  // Artifacts — durable, pinned snapshots (never TTL-swept). Same DuckDB store
  // as files, so an artifact is queryable exactly like a smart file.
  // -------------------------------------------------------------------------

  // POST /artifacts — materialize JSON rows into a pinned DuckDB snapshot.
  //
  // Four body shapes:
  //   { tableName?, rows[] }   single dataset (original; still the common case)
  //   { datasets: [{ name, rows[] } | { name, fromFile: { fileId, table? } }, …] }
  //       several, for composite artifacts; a `fromFile` dataset is a table of
  //       a file already here (a query's result, the previous version),
  //       copied database to database
  //   { tableName?, source: { fileId, sql } }   the result of a read-only query
  //       over an existing file, streamed server-side (an attachment → report)
  //   { adopt: { fileId, tableName? } }   a query's result (POST /results)
  //       becomes the artifact where it is: pinned, its table renamed
  //
  // With `datasets`, ORDER MATTERS: the first is what a client that doesn't
  // understand sections will render, because `selectTable` defaults to
  // tables[0]. Put the primary dataset first.
  //
  // Rows sent inline may be large: the body limit is 16 MB (the host's own
  // default of 1 MB refused saves the API had accepted).
  fastify.post<{
    Body: {
      tableName?: string;
      rows?: Record<string, unknown>[];
      datasets?: { name?: string; rows?: Record<string, unknown>[]; fromFile?: { fileId?: string; table?: string } }[];
      source?: { fileId?: string; sql?: string };
      adopt?: { fileId?: string; tableName?: string };
    };
  }>(
    "/artifacts",
    { bodyLimit: JSON_BODY_LIMIT },
    async (request, reply) => {
      const adopt = request.body?.adopt;
      if (adopt !== undefined) {
        if (!adopt || typeof adopt.fileId !== "string" || !adopt.fileId) {
          return reply.code(400).send({ error: "'adopt' must include a 'fileId' string." });
        }
        const manifest = await store.adopt(
          adopt.fileId,
          typeof adopt.tableName === "string" ? adopt.tableName : request.body?.tableName,
          requesterOf(request),
        );
        // Adopted in place for no one: a result again, so asking again adopts it as before.
        if (manifest.fileId === adopt.fileId && callerGone(request)) {
          await store.unadopt(adopt.fileId, requesterOf(request)).catch(() => {});
          request.log.warn(`POST /artifacts: the caller had gone before the result ${adopt.fileId} was adopted; it is a result again`);
          return reply.code(499).send({ error: "The caller had gone; nothing was kept." });
        }
        if (await forgetIfGone(request, reply, store, manifest.fileId)) return reply;
        return reply.send({ manifest });
      }

      const source = request.body?.source;
      if (source) {
        if (typeof source.fileId !== "string" || typeof source.sql !== "string") {
          return reply.code(400).send({ error: "'source' must include 'fileId' and 'sql' strings." });
        }
        const manifest = await store.materializeFromQuery(
          source.fileId,
          source.sql,
          request.body?.tableName || "data",
          requesterOf(request),
        );
        if (await forgetIfGone(request, reply, store, manifest.fileId)) return reply;
        return reply.send({ manifest });
      }

      const datasets = request.body?.datasets;

      if (Array.isArray(datasets)) {
        if (datasets.length === 0) {
          return reply.code(400).send({ error: "'datasets' must not be empty." });
        }
        const fromFile = (d: (typeof datasets)[number]) => !!d && !!d.fromFile && typeof d.fromFile === "object";
        const bad = datasets.findIndex((d) => !d || (!Array.isArray(d.rows) && !fromFile(d)));
        if (bad !== -1) {
          return reply
            .code(400)
            .send({ error: datasets[bad]?.fromFile !== undefined ? `datasets[${bad}].fromFile must include a 'fileId' string.` : `datasets[${bad}] must include a 'rows' array.` });
        }
        const badFile = datasets.findIndex((d) => fromFile(d) && (typeof d.fromFile!.fileId !== "string" || !d.fromFile!.fileId));
        if (badFile !== -1) {
          return reply.code(400).send({ error: `datasets[${badFile}].fromFile must include a 'fileId' string.` });
        }
        const manifest = await store.materializeDatasets(
          datasets.map((d, i) => ({
            name: d.name || (i === 0 ? "data" : `data${i + 1}`),
            ...(fromFile(d)
              ? { fromFile: { fileId: d.fromFile!.fileId as string, ...(typeof d.fromFile!.table === "string" ? { table: d.fromFile!.table } : {}) } }
              : { rows: d.rows as Record<string, unknown>[] }),
          })),
          requesterOf(request),
        );
        if (await forgetIfGone(request, reply, store, manifest.fileId)) return reply;
        return reply.send({ manifest });
      }

      const rows = request.body?.rows;
      if (!Array.isArray(rows)) {
        return reply
          .code(400)
          .send({ error: "Body must include a 'rows' array or a 'datasets' array." });
      }
      const manifest = await store.materialize(
        request.body?.tableName || "data",
        rows,
        requesterOf(request),
      );
      if (await forgetIfGone(request, reply, store, manifest.fileId)) return reply;
      return reply.send({ manifest });
    },
  );

  // POST /documents — render an xlsx artifact from a spec: a blank build
  // (sheets from data sources) or a copy-forward (copy a base binary + ops).
  // Returns the same manifest shape as /artifacts, so it's queryable like any
  // snapshot. The agent never emits OOXML — see files/documents.ts.
  fastify.post<{ Body: { spec?: XlsxDocSpec } }>(
    "/documents",
    { bodyLimit: JSON_BODY_LIMIT },
    async (request, reply) => {
      const spec = request.body?.spec;
      if (!spec || typeof spec !== "object") {
        return reply.code(400).send({ error: "Body must include a 'spec' object." });
      }
      // `report` says what each op of a copy-forward did (cells written, rows
      // matched and not): the caller's account of the workbook it now has.
      const { manifest, report } = await store.renderXlsx(spec, requesterOf(request));
      // A workbook built after the caller gave up (it waited its turn, then
      // built) would be pinned and belong to nothing: it is not kept.
      if (await forgetIfGone(request, reply, store, manifest.fileId)) return reply;
      return reply.send({ manifest, ...(report ? { report } : {}) });
    },
  );

  // POST /artifacts/:id/query — run one read-only SQL statement (ask follow-ups).
  // GET /artifacts/:id/data — the artifact's rows for the viewer (SELECT * LIMIT).
  // ?table= selects a sheet (name or original sheetName); default = first.
  fastify.get<{ Params: { id: string }; Querystring: { limit?: string; table?: string } }>(
    "/artifacts/:id/data",
    async (request, reply) => {
      const manifest = await store.getManifest(request.params.id, requesterOf(request));
      const wanted = request.query.table;
      const table = wanted
        ? manifest.tables.find((t) => t.name === wanted || t.sheetName === wanted)
        : manifest.tables[0];
      if (!table) {
        return reply.code(404).send({ error: "Artifact has no matching data table." });
      }
      const limit = Math.min(Math.max(Number(request.query.limit) || 1000, 1), 5000);
      const result = await store.query(
        request.params.id,
        `SELECT * FROM "${table.name}" LIMIT ${limit}`,
        requesterOf(request),
      );
      return reply.send({ manifest, table: table.name, ...result });
    },
  );

  // GET /artifacts/:id/file — stream the pinned workbook binary (xlsx download).
  fastify.get<{ Params: { id: string } }>(
    "/artifacts/:id/file",
    async (request, reply) => {
      const info = await store.getBinaryInfo(request.params.id, requesterOf(request));
      reply.header(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      reply.header("Content-Disposition", contentDisposition(info.filename));
      return reply.send(createReadStream(info.path));
    },
  );

  // GET /artifacts/:id/export?format=csv|xlsx&table= — on-the-fly rendition of a
  // report snapshot (NOT persisted). Powers "Download as…" on table artifacts.
  // Accepts the same sort=key,dir and _cf_<col>__<op>=value as /rows, so the
  // download is the filtered, sorted view the user is looking at — not the
  // whole table under a filtered table's name.
  fastify.get<{ Params: { id: string }; Querystring: Record<string, string> }>(
    "/artifacts/:id/export",
    async (request, reply) => {
      const q = request.query;
      const format = q.format === "xlsx" ? "xlsx" : "csv";
      const { sort, filters } = parseRowsQuery(q);
      const out = await store.exportRows(request.params.id, requesterOf(request), {
        format,
        table: typeof q.table === "string" ? q.table : undefined,
        sort,
        filters,
      });
      reply.header("Content-Type", out.contentType);
      reply.header("Content-Disposition", contentDisposition(out.filename));
      if ("path" in out) {
        // Streamed from a scratch file that goes away once the bytes are out.
        const stream = createReadStream(out.path);
        stream.once("close", () => void rm(out.path, { force: true }).catch(() => {}));
        return reply.send(stream);
      }
      if (out.truncated) reply.header("X-Truncated", "true");
      return reply.send(out.buffer);
    },
  );

  // GET /artifacts/:id/rows — server-side paginated/sorted/filtered page of an
  // artifact, so tables of any size stream a page at a time. Query params match
  // the desktop's page-data contract: page, pageSize, sort=key,dir, and column
  // filters as _cf_<col>__<op>=value. Returns { rows, total, page, pageSize,
  // totalPages, columns }.
  fastify.get<{ Params: { id: string }; Querystring: Record<string, string> }>(
    "/artifacts/:id/rows",
    async (request, reply) => {
      const q = request.query;
      const page = Math.max(1, Number(q.page) || 1);
      const pageSize = Math.min(Math.max(Number(q.pageSize) || 100, 1), 1000);

      const { sort, filters } = parseRowsQuery(q);

      const result = await store.queryRows(request.params.id, requesterOf(request), {
        page,
        pageSize,
        sort,
        filters,
        table: typeof q.table === "string" ? q.table : undefined,
      });
      const totalPages = Math.max(1, Math.ceil(result.total / pageSize));
      return reply.send({
        rows: result.rows,
        total: result.total,
        page,
        pageSize,
        totalPages,
        columns: result.columns,
      });
    },
  );

  // POST /datasets/resolve — materialize a PINNED snapshot from a report file
  // the app-server can read (the report → artifact "pull" path). The pointer
  // path is allowlisted against config.reportDirs. Returns the same manifest
  // shape as an upload, so downstream it's queryable exactly like a smart file.
  fastify.post<{ Body: { pointer?: { source?: string; ref?: string } } }>(
    "/datasets/resolve",
    async (request, reply) => {
      const pointer = request.body?.pointer;
      if (!pointer || pointer.source !== "path" || typeof pointer.ref !== "string") {
        return reply
          .code(400)
          .send({ error: "Body must include pointer { source: 'path', ref: '<path>' }." });
      }
      const manifest = await store.resolveFromPath(pointer.ref, requesterOf(request));
      return reply.send({ manifest });
    },
  );

  // Map FileStoreError → its HTTP status, scoped to this encapsulated route
  // context. The rule is the plugin handler's: the store's own words at any
  // status but 500 (500 is how it wraps an unexpected failure, words and
  // all), any other 5xx only "Internal server error", and never a path on
  // this machine. What went wrong underneath goes to the log.
  fastify.setErrorHandler((error: Error & { statusCode?: number; detail?: string }, _req, reply: FastifyReply) => {
    const status = typeof error.statusCode === "number" && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500;
    const store = error instanceof FileStoreError;
    if (!store || status === 500) fastify.log.error({ err: error }, "app-server file route error");
    else if (typeof error.detail === "string") fastify.log.warn({ err: error }, "app-server file route refusal");
    if (status >= 500 && !(store && status !== 500)) return reply.code(status).send({ error: "Internal server error" });
    const code = store ? (error as FileStoreError).code : undefined;
    return reply.code(status).send({ error: withoutPaths(error.message), ...(code ? { code } : {}) });
  });

  void config;
}

/**
 * Whether whoever sent the request has gone: the ToolPlex API stops waiting
 * after its own limit, and its connection closes. An answer then reaches no
 * one, and what the request made would be kept for nothing.
 */
export function callerGone(request: FastifyRequest): boolean {
  return request.raw.socket?.destroyed === true;
}

/**
 * When the caller has gone, delete the file the request made and answer
 * 499 (which no one reads). `keepIfRetried`: an upload with its own id is
 * kept, because the caller's retry with that id is answered with it.
 */
async function forgetIfGone(
  request: FastifyRequest,
  reply: FastifyReply,
  store: FileStore,
  fileId: string,
  opts: { keepIfRetried?: boolean } = {},
): Promise<boolean> {
  if (!callerGone(request)) return false;
  if (opts.keepIfRetried && uploadIdOf(request)) return false;
  await store.delete(fileId, requesterOf(request)).catch(() => {});
  request.log.warn(`${request.method} ${request.url}: the caller had gone before the answer; the file it made (${fileId}) was not kept`);
  reply.code(499).send({ error: "The caller had gone; nothing was kept." });
  return true;
}

/** The client-minted upload id, when the request carries one. */
function uploadIdOf(request: FastifyRequest): string | undefined {
  const raw = request.headers["x-upload-id"];
  const id = Array.isArray(raw) ? raw[0] : raw;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

export function requesterOf(request: FastifyRequest): Requester {
  const user = readUserHeaders(request);
  // Org read independently of user identity (see readOrgHeader): step 1 of
  // the fail-closed sequence — once every caller verifiably carries org,
  // ownsRecord can refuse org-less requests instead of allowing them.
  return { userId: user?.id, orgId: user?.orgId ?? readOrgHeader(request) };
}

/**
 * Content-Disposition for a download. Node refuses a header with a character
 * outside Latin-1, so a name like "Q3 — summary.xlsx" or "報告.csv" used to
 * 500 the download. RFC 5987: an ASCII fallback in `filename=` and the real
 * name, percent-encoded UTF-8, in `filename*=`. Every download route uses this.
 */
export function contentDisposition(name: string): string {
  const clean = (name || "download").replace(/[\r\n"]/g, "").slice(0, 200) || "download";
  const ascii = clean.replace(/[^\x20-\x7e]/g, "_");
  // RFC 5987 also wants !'()* percent-encoded; encodeURIComponent leaves them.
  const encoded = encodeURIComponent(clean).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * Pull the first file part out of a multipart request. Mirrors the actions
 * route's parsing but only cares about the file — ids/filters/params aren't
 * meaningful for a raw attachment upload.
 */
async function readFirstFile(request: FastifyRequest, maxBytes: number): Promise<UploadedFile | null> {
  const contentType = request.headers["content-type"] ?? "";
  if (!contentType.startsWith("multipart/form-data")) {
    throw new FileStoreError(
      400,
      "Upload must be multipart/form-data with a file part.",
    );
  }

  type WithParts = FastifyRequest & {
    parts?: () => AsyncIterable<MultipartPart>;
  };
  const reqWithParts = request as WithParts;
  if (typeof reqWithParts.parts !== "function") {
    throw new FileStoreError(
      500,
      "multipart not registered — files feature requires @fastify/multipart.",
    );
  }

  // The store's cap applies at the parser, so an oversized upload is cut off
  // while streaming (413) instead of buffered whole and then refused.
  for await (const part of reqWithParts.parts({ limits: { fileSize: maxBytes } })) {
    if (part.type === "file") {
      const buffer = await part.toBuffer();
      return {
        filename: part.filename ?? "upload",
        mimetype: part.mimetype ?? "application/octet-stream",
        size: buffer.length,
        buffer,
      };
    }
  }
  return null;
}

interface MultipartPart {
  type: "file" | "field";
  fieldname: string;
  filename?: string;
  mimetype?: string;
  value?: unknown;
  toBuffer(): Promise<Buffer>;
}
