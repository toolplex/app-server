import type { FastifyInstance } from "fastify";
import type { PageDefinition, AppServerConfig, Filter } from "../types.js";
import { readUserHeaders } from "../user.js";
import type { RecordSourceInfo } from "../apps/records/resource.js";
import { decodeFilterValues, encodeFilterValues, maxSelectedOf } from "../filterValues.js";

/**
 * Serves page definitions. Context handlers are stripped since they're
 * server-side functions that can't be serialized to JSON.
 */
export function registerPageRoutes(
  fastify: FastifyInstance,
  config: AppServerConfig,
  /**
   * Per page, which of its sources read an app's records (see
   * apps/records/resource.ts). Asked for when the first request arrives:
   * what a client's own query returns is only known once its app is running.
   */
  recordSources: () => Record<string, Record<string, RecordSourceInfo>> = () => ({}),
): void {
  let built: SerializablePage[] | null = null;
  const pages = (): SerializablePage[] => (built ??= buildSerializablePages(config, recordSources()));

  fastify.get("/pages", async (_request, reply) => {
    return reply.send(pages());
  });

  /**
   * Freshness for EVERY page in one call.
   *
   * The page list itself is precomputed and free, but freshness comes from each
   * page's context handler, which is a live query. Fetching it per card would
   * be N round trips from the desktop; running it inline on /pages would make
   * the list as slow as its slowest handler and defeat that route's caching.
   *
   * So: one route, handlers run in PARALLEL, and the result cached briefly —
   * freshness moves on the order of minutes, and the pill it feeds rounds to
   * minutes anyway. A handler that throws or omits lastSync simply has no
   * entry, and the card renders without a pill rather than failing.
   */
  const FRESHNESS_TTL_MS = 60_000;
  let freshnessCache: { at: number; data: Record<string, string> } | null = null;

  fastify.get<{ Querystring: { fresh?: string } }>("/pages/freshness", async (request, reply) => {
    const now = Date.now();
    // ?fresh=1 bypasses the cache: the alert poller needs the real value so
    // poll-only alerting is ~1–2 min end to end, not cache TTL + poll tick.
    const bypass = request.query?.fresh === "1";
    if (!bypass && freshnessCache && now - freshnessCache.at < FRESHNESS_TTL_MS) {
      return reply.send(freshnessCache.data);
    }

    const user = readUserHeaders(request);
    const entries = await Promise.all(
      Object.entries(config.pages).map(async ([id, page]) => {
        if (!page.context) return null;
        try {
          // `sections` is required by the contract; empty means "page level
          // only", which is all the freshness timestamp needs.
          const ctx = await page.context({ sections: [], user });
          return ctx?.lastSync ? ([id, ctx.lastSync] as const) : null;
        } catch {
          // One page's handler failing must not cost every other page its
          // freshness — this whole response is decorative.
          return null;
        }
      }),
    );

    const data: Record<string, string> = {};
    for (const e of entries) if (e) data[e[0]] = e[1];
    freshnessCache = { at: now, data };
    return reply.send(data);
  });

  fastify.get<{ Params: { pageId: string } }>(
    "/pages/:pageId",
    async (request, reply) => {
      const page = pages().find((p) => p.id === request.params.pageId);
      if (!page) {
        return reply.code(404).send({ error: "Page not found" });
      }
      return reply.send(page);
    },
  );
}

// ---------------------------------------------------------------------------
// Strip non-serializable fields and inject the id from the config key
// ---------------------------------------------------------------------------

type SerializablePage = Omit<PageDefinition, "context" | "filters"> & {
  filters?: SerializableFilter[];
  /** Sources of this page that read an app's records, by resource name. Absent when it has none. */
  record_sources?: Record<string, RecordSourceInfo>;
};

/**
 * A filter as clients receive it. One declared `multiple` always has
 * `max_selected`, its starting values as `default_values`, and `default`
 * only as a single string, which is what a client that predates `multiple`
 * shows in its single dropdown.
 */
type SerializableFilter = Omit<Filter, "default"> & {
  default?: string;
  /** `multiple` only: every starting value, canonical (de-duplicated, sorted). */
  default_values?: string[];
};

function buildSerializablePages(
  config: AppServerConfig,
  recordSources: Record<string, Record<string, RecordSourceInfo>>,
): SerializablePage[] {
  return Object.entries(config.pages).map(([id, page]) => {
    const { context: _context, ...rest } = page;
    const out = { id, ...rest, ...(recordSources[id] ? { record_sources: recordSources[id] } : {}) } as SerializablePage;
    // Only a page with a `multiple` filter is sent any differently.
    if (Array.isArray(page.filters) && page.filters.some((f) => f?.multiple === true)) out.filters = page.filters.map(serializeFilter);
    return out;
  });
}

/**
 * A filter without `multiple` goes out exactly as declared. One with it:
 * `default` is sent as a string when there is exactly one starting value,
 * or when the filter is required (its first value: a required filter needs
 * one in an old client's single dropdown); otherwise it is left out, and an
 * old client starts at All. Every starting value is in `default_values`.
 */
export function serializeFilter(filter: Filter): SerializableFilter {
  if (filter.multiple !== true) return filter as SerializableFilter;
  const { default: given, ...rest } = filter;
  const authored = (given === undefined ? [] : Array.isArray(given) ? given : [given]).filter((v): v is string => typeof v === "string" && v !== "");
  const values = decodeFilterValues(encodeFilterValues(authored));
  const single = values.length === 1 ? values[0] : filter.required === true && authored.length > 0 ? authored[0] : undefined;
  return {
    ...rest,
    ...(single !== undefined ? { default: single } : {}),
    ...(values.length > 0 ? { default_values: values } : {}),
    max_selected: maxSelectedOf(filter),
  };
}
