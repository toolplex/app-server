import type { FastifyInstance } from "fastify";
import type { AppServerConfig, PaginatedResponse } from "../types.js";
import { parseFetchParams } from "../parsing.js";
import { validateFetchResponse } from "../validation.js";
import { readUserHeaders } from "../user.js";
import { filterList, multiValueKeys } from "../filterValues.js";

export function registerDataRoutes(
  fastify: FastifyInstance,
  config: AppServerConfig,
): void {
  // Filter keys declared `multiple`, read once: their values are checked and
  // made canonical before any handler sees them.
  const multiKeys = multiValueKeys(config.pages);
  // Said once per resource and key, so a busy page does not fill the log.
  const warned = new Set<string>();
  fastify.get<{
    Params: { resource: string };
    Querystring: Record<string, string>;
  }>("/data/:resource", async (request, reply) => {
    const { resource } = request.params;
    const definition = Object.hasOwn(config.resources, resource) ? config.resources[resource] : undefined;

    if (!definition) {
      return reply.code(404).send({ error: `Resource "${resource}" not found` });
    }

    // parseFetchParams splits _cf_* keys out of the filter bag into a typed
    // params.columnFilters array. Handlers MUST apply them themselves; the
    // framework no longer post-filters here. (The old post-filter only saw
    // the rows the handler already returned for the requested page, so it
    // produced wrong results for any DB-backed handler.)
    const params = parseFetchParams(request.query, multiKeys);
    const user = readUserHeaders(request);
    const response = await definition.fetch({ ...params, user });

    validateFetchResponse(resource, response);

    // Several values and nothing found is what a handler that still compares
    // the whole string to one value returns. Said while developing, once.
    if (response.total === 0 && multiKeys.size > 0 && process.env.NODE_ENV !== "production") {
      for (const key of multiKeys.keys()) {
        if (filterList(params.filters, key).length < 2 || warned.has(`${resource}\u0000${key}`)) continue;
        warned.add(`${resource}\u0000${key}`);
        request.log.warn(
          { resource, filter: key },
          `app-server: "${resource}" found no rows for several values of filter "${key}". Does its handler read filterList(req.filters, "${key}")?`,
        );
      }
    }

    const result: PaginatedResponse = {
      rows: response.rows,
      total: response.total,
      page: params.page,
      pageSize: params.pageSize,
      totalPages: Math.ceil(response.total / params.pageSize),
      ...(response.meta ? { meta: response.meta } : {}),
      ...(response.inputDefaults ? { inputDefaults: response.inputDefaults } : {}),
    };

    return reply.send(result);
  });
}
