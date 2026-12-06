// ---------------------------------------------------------------------------
// What a failure tells the caller, and what only this server's log is told.
//
// The words of this server's own errors are written for the person who reads
// them. What went wrong underneath (a system error, a database's message, a
// path on this machine) is kept on the error as `detail`, which the log
// shows and no reply ever carries. And whatever words a reply does carry, a
// path on this machine is taken out of them on the way.
// ---------------------------------------------------------------------------

/** `error`, with what caused it kept as `detail`: for the log, never for the caller. */
export function withDetail<E extends Error>(error: E, cause: unknown): E & { detail: string } {
  return Object.assign(error, { detail: cause instanceof Error ? cause.message : String(cause) });
}

/** An error's words and, after them, its detail: for the log. */
export function inFull(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const detail = (err as { detail?: unknown }).detail;
  return typeof detail === "string" && detail !== "" ? `${err.message} (${detail})` : err.message;
}

// A path on this machine: one that starts at the root (two parts at least, so
// "1 / 2" and "/2" are left alone), in a home folder, or on a Windows drive.
// Not when it is part of a word ("a/b/c", "2026/03/15").
const PATHS = /(^|[^\w/.~-])((?:\/|~\/|[A-Za-z]:\\|\\\\)[^\s"'`<>()[\]{},;]*[/\\][^\s"'`<>()[\]{},;]*)/g;

/** `text` with every path on this machine in it said as "(path)". */
export function withoutPaths(text: string): string {
  return text.replace(PATHS, (_all, before: string) => `${before}(path)`);
}
