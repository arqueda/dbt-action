/**
 * What the Action does: sends target/'s dbt files to Arqueda with a CI token, through the same
 * import as an upload in the app (BD-34), then optionally waits for the import (BD-35).
 *
 *   POST /api/ci/uploads                        → { id, workspace }
 *   PUT  /api/ci/uploads/{id}/files?name=<file>  (the file's bytes, up to 500 MB)
 *   POST /api/ci/uploads/{id}/import            → 202 queued, or 200 { unchanged, importId }
 *   GET  /api/ci/uploads/{id}                   → the upload and its import's status and counts
 *
 * Arqueda reads metadata only. The token is never written to the log.
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { Runner } from "./github.ts";

export const VERSION = "1.0.0";
const TOKEN = /^arq_live_[A-Za-z0-9]{32}$/;
const SLUG = /^[a-z0-9-]+$/;
const MAX_BYTES = 500 * 1024 * 1024;

const FILES = [
  { name: "manifest.json", required: true },
  { name: "catalog.json", required: true },
  { name: "run_results.json", required: false },
  { name: "sources.json", required: false },
] as const;

export type Options = {
  token: string;
  workspace: string;
  targetPath: string;
  url: string;
  wait: boolean;
  timeoutMinutes: number;
};

export type Deps = {
  runner: Runner;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** How often to look again while another import runs, and while waiting for this one. */
  retryMs?: number;
  pollMs?: number;
};

export type Result = {
  workspace: string;
  uploadId: string;
  result: "queued" | "imported" | "unchanged";
  importUrl: string | null;
  counts: Record<string, number>;
  /** The files sent, as dbt names them. */
  files: string[];
};

/** A failure with a message for the person reading the job's log. */
export class ActionError extends Error {}

type ApiError = { code?: string; message?: string; title?: string };
type Reply = { status: number; body: Record<string, unknown> };

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;

const size = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;

/** Checks the inputs before anything is sent. */
export function checkOptions(options: Options): URL {
  if (!options.token)
    throw new ActionError(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions' own expression syntax
      "The token input is empty. Create a CI token in Arqueda (Bring in your data → Send from CI), save it as the repository secret ARQUEDA_TOKEN and pass token: ${{ secrets.ARQUEDA_TOKEN }}.",
    );
  if (!TOKEN.test(options.token))
    throw new ActionError(
      "That isn't an Arqueda CI token: it starts arq_live_ and has 32 letters and digits after it. Create one in Arqueda (Bring in your data → Send from CI).",
    );
  if (options.workspace && !SLUG.test(options.workspace))
    throw new ActionError(
      `workspace is the workspace's address, as in app.arqueda.com/halcyon: lowercase letters, digits and hyphens. “${options.workspace}” isn't one.`,
    );
  let base: URL;
  try {
    base = new URL(options.url);
  } catch {
    throw new ActionError(`url isn't an address: “${options.url}”.`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  if (base.protocol !== "https:" && !(local && base.protocol === "http:"))
    throw new ActionError(
      `url must start https:// so the token isn't sent in the clear: “${options.url}”.`,
    );
  if (!Number.isFinite(options.timeoutMinutes) || options.timeoutMinutes <= 0)
    throw new ActionError("timeout-minutes must be a number of minutes above 0.");
  return base;
}

export async function send(options: Options, deps: Deps): Promise<Result> {
  const { runner } = deps;
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const retryMs = deps.retryMs ?? 15_000;
  const pollMs = deps.pollMs ?? 5_000;
  const deadline = now() + options.timeoutMinutes * 60_000;

  if (options.token) runner.mask(options.token);
  const base = checkOptions(options);
  const root = base.href.endsWith("/") ? base.href : `${base.href}/`;
  const api = new URL("api/ci/uploads", root);

  // The files, before anything is sent, so a missing one stops the step at once.
  const files: { name: string; path: string; bytes: number }[] = [];
  for (const file of FILES) {
    const path = join(options.targetPath, file.name);
    const found = await stat(path).catch(() => null);
    if (!found?.isFile()) {
      if (file.required)
        throw new ActionError(
          `There's no ${file.name} in ${options.targetPath}/. Run dbt docs generate before this step, in the same job, and set target-path if dbt writes somewhere else.`,
        );
      continue;
    }
    if (found.size > MAX_BYTES)
      throw new ActionError(
        `${file.name} is ${size(found.size)}; Arqueda takes up to 500 MB a file. Send the files from a smaller project.`,
      );
    files.push({ name: file.name, path, bytes: found.size });
  }

  /**
   * One call to Arqueda. Network failures, 429 and 5xx are tried three more times, waiting 2,
   * 4 and 8 seconds (or what Retry-After says); the body is made again for each try.
   */
  const call = async (
    method: string,
    path: string,
    body?: () => { stream: ReadableStream<Uint8Array>; bytes: number },
  ): Promise<Reply> => {
    const target = new URL(api.href + path);
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        const payload = body?.();
        res = await doFetch(target, {
          method,
          headers: {
            authorization: `Bearer ${options.token}`,
            "user-agent": `arqueda-dbt-action/${VERSION}`,
            accept: "application/json",
            ...(payload
              ? {
                  "content-type": "application/octet-stream",
                  "content-length": String(payload.bytes),
                }
              : {}),
          },
          ...(payload ? { body: payload.stream, duplex: "half" } : {}),
        } as RequestInit);
      } catch (error) {
        if (attempt < 3) {
          await sleep(2000 * 2 ** attempt);
          continue;
        }
        throw new ActionError(
          `Couldn't reach Arqueda at ${base.origin}: ${error instanceof Error ? error.message : String(error)}.`,
        );
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 3) {
        await res.body?.cancel();
        const after = Number(res.headers.get("retry-after"));
        await sleep(Number.isFinite(after) && after > 0 ? after * 1000 : 2000 * 2 ** attempt);
        continue;
      }
      const text = await res.text();
      let parsed: Record<string, unknown> = {};
      try {
        parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {
        parsed = {};
      }
      return { status: res.status, body: parsed };
    }
  };

  const problem = (reply: Reply, doing: string): ActionError => {
    const error = (reply.body["error"] ?? {}) as ApiError;
    const said = [error.title, error.message].filter(Boolean).join(": ");
    return new ActionError(
      said
        ? `${doing}: ${said}`
        : `${doing}: Arqueda answered ${reply.status}${reply.status >= 500 ? ". Try again in a few minutes." : "."}`,
    );
  };

  // 1. Start an upload. The token decides the workspace.
  const started = await call("POST", "");
  if (started.status !== 201) throw problem(started, "Arqueda refused the token");
  const uploadId = String(started.body["id"] ?? "");
  const workspace = String(started.body["workspace"] ?? options.workspace);
  if (!uploadId) throw new ActionError("Arqueda didn't start an upload. Try again.");
  if (options.workspace && started.body["workspace"] && workspace !== options.workspace)
    throw new ActionError(
      `This token sends to the workspace “${workspace}”, not “${options.workspace}”. Use a token made in ${options.workspace} (Bring in your data → Send from CI), or change workspace.`,
    );
  runner.info(
    `Sending ${files.map((f) => f.name).join(", ")} to ${workspace ? `${base.host}/${workspace}` : base.host}`,
  );

  // 2. Send each file; Arqueda checks each is dbt's as it arrives.
  for (const file of files) {
    const sent = await call(
      "PUT",
      `/${uploadId}/files?name=${encodeURIComponent(file.name)}`,
      () => ({
        stream: Readable.toWeb(createReadStream(file.path)) as ReadableStream<Uint8Array>,
        bytes: file.bytes,
      }),
    );
    if (sent.status !== 200) throw problem(sent, `Arqueda didn't take ${file.name}`);
    runner.info(`  ${file.name} · ${size(file.bytes)}`);
  }

  // 3. Import. One import runs at a time in a workspace: wait for one that's running.
  let imported: Reply;
  for (;;) {
    imported = await call("POST", `/${uploadId}/import`);
    const code = ((imported.body["error"] ?? {}) as ApiError).code;
    if (imported.status !== 409 || code !== "import_running") break;
    if (now() + retryMs > deadline)
      throw new ActionError(
        `Another import was still running in ${workspace || "the workspace"} after ${plural(options.timeoutMinutes, "minute")}. Run the job again once it has finished.`,
      );
    runner.info("Another import is running in the workspace; trying again shortly…");
    await sleep(retryMs);
  }
  const link = (importId: unknown) =>
    workspace && typeof importId === "string" && importId
      ? new URL(`${workspace}/imports/${importId}`, root).href
      : null;
  const sent = files.map((f) => f.name);

  if (imported.status === 200 && imported.body["unchanged"] === true) {
    runner.info("Nothing changed since the last import: these are the same files.");
    return {
      workspace,
      uploadId,
      result: "unchanged",
      importUrl: link(imported.body["importId"]),
      counts: {},
      files: sent,
    };
  }
  if (imported.status !== 202) throw problem(imported, "Arqueda couldn't import the files");
  runner.info(
    options.wait
      ? "Arqueda is importing the files; waiting for it to finish…"
      : "Arqueda is importing the files.",
  );
  if (!options.wait)
    return { workspace, uploadId, result: "queued", importUrl: null, counts: {}, files: sent };

  // 4. With wait: until the import succeeds or fails.
  let waitable = false;
  for (;;) {
    const status = await call("GET", `/${uploadId}`);
    // An Arqueda from before GET /api/ci/uploads/{id} answers as for any unknown address.
    if (status.status !== 200 && status.status < 500 && !status.body["upload"] && !waitable) {
      runner.warning(
        "This Arqueda doesn't report how imports go yet, so the Action can't wait. The import carries on in Arqueda.",
      );
      return { workspace, uploadId, result: "queued", importUrl: null, counts: {}, files: sent };
    }
    if (status.status !== 200) throw problem(status, "Couldn't check the import");
    waitable = true;
    const upload = String(status.body["upload"] ?? "");
    const job = status.body["import"] as {
      id: string;
      status: string;
      step: number;
      counts?: Record<string, number>;
      error?: { code: string | null; message: string | null } | null;
    } | null;
    if (upload === "cancelled")
      throw new ActionError("The import was cancelled in Arqueda. Nothing changed.");
    if (job?.status === "failed")
      throw new ActionError(
        `The import didn't finish: ${job.error?.message ?? "Arqueda didn't say why"} Nothing changed: the workspace keeps the last import.`,
      );
    if (job?.status === "succeeded")
      return {
        workspace,
        uploadId,
        result: "imported",
        importUrl: link(job.id),
        counts: job.counts ?? {},
        files: sent,
      };
    if (now() + pollMs > deadline) {
      runner.warning(
        `The import was still running after ${plural(options.timeoutMinutes, "minute")}. It carries on in Arqueda.`,
      );
      return {
        workspace,
        uploadId,
        result: "queued",
        importUrl: null,
        counts: job?.counts ?? {},
        files: sent,
      };
    }
    await sleep(pollMs);
  }
}

/** One line for what happened, as the log and the summary say it. */
export function headline(result: Result): string {
  const c = result.counts;
  const counts = [
    c["models"] !== undefined ? plural(c["models"], "model") : null,
    c["sources"] !== undefined ? plural(c["sources"], "source") : null,
    c["columns"] !== undefined ? plural(c["columns"], "column") : null,
    c["tests"] !== undefined ? plural(c["tests"], "test") : null,
  ].filter(Boolean);
  return {
    queued: "Sent. Arqueda is importing the files.",
    imported: `Imported${counts.length ? `: ${counts.join(", ")}` : ""}.`,
    unchanged: "Nothing changed since the last import.",
  }[result.result];
}

/** The job summary: what was sent and what happened. */
export function summary(result: Result): string {
  return [
    "### Arqueda",
    "",
    headline(result),
    "",
    `- Workspace: ${result.workspace || "the token's"}`,
    `- Files: ${result.files.join(", ")}`,
    ...(result.importUrl ? [`- [See what changed](${result.importUrl})`] : []),
  ].join("\n");
}
