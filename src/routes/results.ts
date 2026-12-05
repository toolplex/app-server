// A query's whole result saved to a file here (see ../analytics/results.ts).
// Registered only when analytics.results is configured; a server without it
// answers 404, which ToolPlex reads as "not available".
//
//   POST /results { sql, tool }
//     Waits up to ~20 s for the result, then answers one of:
//       200 { status: "done", id, result: { fileId, table, rowCount, columns: [{ name, type }], ms, notes? } }
//       202 { status: "running", id, rows }            still running: ask GET /results/:id
//       4xx/5xx { status: "failed", id, error, code? } the job failed; nothing was saved
//                                                      (413 code TOO_MANY_ROWS: over maxRows)
//     A refusal before anything ran (bad body, either check, the free-space
//     floor, too many results at once) is { error } with its status.
//
//   GET /results/:id?wait=<seconds>
//     The same three answers, after waiting up to `wait` seconds (at most
//     20) for the job to finish. 404 for an id not known here or not the
//     caller's. A finished job can be asked about for ten minutes.

import type { FastifyInstance, FastifyReply } from "fastify";

import type { ResultJob, ResultRunner } from "../analytics/results.js";
import { requesterOf } from "./files.js";

/** How long a request waits for its result before it is told to ask again. */
const ANSWER_WITHIN_MS = 20_000;

export function registerResultRoutes(fastify: FastifyInstance, runner: ResultRunner, opts: { answerWithinMs?: number } = {}): void {
  const within = opts.answerWithinMs ?? ANSWER_WITHIN_MS;

  const answer = (reply: FastifyReply, job: ResultJob) => {
    if (job.status === "done") return reply.code(200).send({ status: "done", id: job.id, result: job.result });
    if (job.status === "failed") {
      return reply.code(job.error?.statusCode ?? 500).send({
        status: "failed",
        id: job.id,
        error: job.error?.message ?? "The result failed. Nothing was saved.",
        ...(job.error?.code ? { code: job.error.code } : {}),
      });
    }
    return reply.code(202).send({ status: "running", id: job.id, rows: job.rows });
  };

  fastify.post<{ Body: { sql?: unknown; tool?: unknown } }>("/results", async (request, reply) => {
    const requester = requesterOf(request);
    const job = await runner.start(request.body?.sql, request.body?.tool, requester);
    return answer(reply, await runner.wait(job.id, requester, within));
  });

  fastify.get<{ Params: { id: string }; Querystring: { wait?: string } }>("/results/:id", async (request, reply) => {
    const seconds = Number(request.query?.wait ?? 0);
    const ms = Number.isFinite(seconds) ? Math.min(within, Math.max(0, seconds * 1000)) : 0;
    return answer(reply, await runner.wait(request.params.id, requesterOf(request), ms));
  });
}
