import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { Runner } from "../src/github.ts";
import { ActionError, type Options, send, summary } from "../src/send.ts";
import { type Fake, fakeArqueda, TOKEN, UPLOAD_ID } from "./fake-arqueda.ts";

let fake: Fake;
let target: string;
let log: string[];
let masked: string[];
let clock: number;
let slept: number[];

const runner: Runner = {
  info: (line) => log.push(line),
  warning: (message) => log.push(`warning: ${message}`),
  error: (message) => log.push(`error: ${message}`),
  mask: (secret) => masked.push(secret),
  output: () => {},
  summary: () => {},
};
const deps = () => ({
  runner,
  sleep: async (ms: number) => {
    slept.push(ms);
    clock += ms;
  },
  now: () => clock,
});

const dbtFile = (name: string, body: object) =>
  writeFileSync(join(target, name), JSON.stringify(body));

beforeEach(async () => {
  fake = await fakeArqueda();
  target = mkdtempSync(join(tmpdir(), "dbt-target-"));
  dbtFile("manifest.json", { metadata: { dbt_schema_version: "manifest/v12" } });
  dbtFile("catalog.json", { metadata: { dbt_schema_version: "catalog/v1" } });
  log = [];
  masked = [];
  clock = 0;
  slept = [];
});
afterEach(() => fake.close());

const options = (more: Partial<Options> = {}): Options => ({
  token: TOKEN,
  workspace: "halcyon",
  targetPath: target,
  url: fake.url,
  wait: false,
  timeoutMinutes: 15,
  ...more,
});

const failure = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ActionError);
  return (error as Error).message;
};

test("sends the manifest and catalog with the token, then imports", async () => {
  const result = await send(options(), deps());
  expect(result).toEqual({
    workspace: "halcyon",
    uploadId: UPLOAD_ID,
    result: "queued",
    importUrl: null,
    counts: {},
    files: ["manifest.json", "catalog.json"],
  });
  expect(fake.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
    "POST /api/ci/uploads",
    `PUT /api/ci/uploads/${UPLOAD_ID}/files?name=manifest.json`,
    `PUT /api/ci/uploads/${UPLOAD_ID}/files?name=catalog.json`,
    `POST /api/ci/uploads/${UPLOAD_ID}/import`,
  ]);
  expect(fake.requests.every((r) => r.authorization === `Bearer ${TOKEN}`)).toBe(true);
  expect(fake.files.get("manifest.json")).toContain("manifest/v12");
  expect(fake.requests[1]?.length).toBe(String(fake.files.get("manifest.json")?.length));
  expect(masked).toEqual([TOKEN]);
  expect(log.join("\n")).not.toContain(TOKEN);
});

test("sends run_results.json and sources.json when dbt wrote them", async () => {
  dbtFile("run_results.json", { metadata: { dbt_schema_version: "run-results/v6" } });
  dbtFile("sources.json", { metadata: { dbt_schema_version: "sources/v3" } });
  const result = await send(options(), deps());
  expect(result.files).toEqual([
    "manifest.json",
    "catalog.json",
    "run_results.json",
    "sources.json",
  ]);
  expect([...fake.files.keys()]).toEqual(result.files);
});

test("stops before sending anything when a required file is missing", async () => {
  const empty = mkdtempSync(join(tmpdir(), "dbt-empty-"));
  expect(await failure(send(options({ targetPath: empty }), deps()))).toMatch(
    /There's no manifest\.json in .*\/\. Run dbt docs generate before this step/,
  );
  writeFileSync(join(empty, "manifest.json"), "{}");
  expect(await failure(send(options({ targetPath: empty }), deps()))).toMatch(/no catalog\.json/);
  expect(fake.requests).toEqual([]);
});

test("checks the inputs, and never sends a token in the clear", async () => {
  expect(await failure(send(options({ token: "" }), deps()))).toMatch(/token input is empty/);
  expect(await failure(send(options({ token: "arq_live_short" }), deps()))).toMatch(
    /isn't an Arqueda CI token/,
  );
  expect(await failure(send(options({ url: "http://arqueda.example" }), deps()))).toMatch(
    /must start https:\/\//,
  );
  expect(await failure(send(options({ workspace: "Halcyon Analytics" }), deps()))).toMatch(
    /lowercase letters, digits and hyphens/,
  );
  expect(await failure(send(options({ timeoutMinutes: 0 }), deps()))).toMatch(/timeout-minutes/);
  expect(fake.requests).toEqual([]);
});

test("stops when the token belongs to another workspace", async () => {
  fake.workspace = "northwind";
  expect(await failure(send(options(), deps()))).toBe(
    "This token sends to the workspace “northwind”, not “halcyon”. Use a token made in halcyon (Bring in your data → Send from CI), or change workspace.",
  );
  expect(fake.files.size).toBe(0);
  // Without a workspace input, the token's is used.
  expect((await send(options({ workspace: "" }), deps())).workspace).toBe("northwind");
});

test("says what Arqueda said when it refuses", async () => {
  expect(
    await failure(send(options({ token: "arq_live_00000000000000000000000000000000" }), deps())),
  ).toBe(
    "Arqueda refused the token: That CI token isn’t valid. Create one in Arqueda (Bring in your data → Send from CI) and save it as ARQUEDA_TOKEN.",
  );
  fake.refuse.set("catalog.json", {
    status: 422,
    body: {
      error: {
        code: "not_dbt",
        title: "That file is not from dbt",
        message:
          "catalog.json isn’t a dbt artifact. Upload manifest.json and catalog.json from target/.",
      },
    },
  });
  expect(await failure(send(options(), deps()))).toBe(
    "Arqueda didn't take catalog.json: That file is not from dbt: catalog.json isn’t a dbt artifact. Upload manifest.json and catalog.json from target/.",
  );
});

test("waits while another import runs, then imports", async () => {
  const running = {
    status: 409,
    body: {
      error: {
        code: "import_running",
        message:
          "Another import is running in this workspace. Wait for it to finish, then try again.",
      },
    },
  };
  fake.importAnswers.push(running, running);
  expect((await send(options(), deps())).result).toBe("queued");
  expect(slept).toEqual([15_000, 15_000]);

  fake.importAnswers.push(...Array.from({ length: 100 }, () => running));
  expect(await failure(send(options({ timeoutMinutes: 1 }), deps()))).toBe(
    "Another import was still running in halcyon after 1 minute. Run the job again once it has finished.",
  );
});

test("the same files as last time change nothing", async () => {
  fake.importAnswers.push({ status: 200, body: { unchanged: true, importId: "imp-1" } });
  const result = await send(options(), deps());
  expect(result.result).toBe("unchanged");
  expect(result.importUrl).toBe(`${fake.url}/halcyon/imports/imp-1`);
});

test("tries again on network errors and 5xx, then gives up with the address", async () => {
  fake.startAnswers.push({ status: 503, body: {} }, { status: 502, body: {} });
  expect((await send(options(), deps())).result).toBe("queued");
  expect(slept).toEqual([2000, 4000]);

  slept = [];
  const down = await failure(
    send(options({ url: "http://127.0.0.1:9" }), {
      ...deps(),
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    }),
  );
  expect(down).toBe("Couldn't reach Arqueda at http://127.0.0.1:9: fetch failed.");
  expect(slept).toEqual([2000, 4000, 8000]);
});

test("wait: follows the import to the end and reports its counts", async () => {
  const counts = { models: 214, sources: 38, tests: 412, columns: 1804 };
  fake.statusAnswers.push(
    { status: 200, body: { workspace: "halcyon", upload: "importing", import: null } },
    {
      status: 200,
      body: {
        workspace: "halcyon",
        upload: "importing",
        import: { id: "imp-2", status: "running", step: 3, counts, error: null },
      },
    },
    {
      status: 200,
      body: {
        workspace: "halcyon",
        upload: "imported",
        import: { id: "imp-2", status: "succeeded", step: 5, counts, error: null },
      },
    },
  );
  const result = await send(options({ wait: true }), { ...deps(), pollMs: 1000 });
  expect(result).toMatchObject({
    result: "imported",
    importUrl: `${fake.url}/halcyon/imports/imp-2`,
    counts,
  });
  expect(slept).toEqual([1000, 1000]);
  expect(summary(result)).toBe(
    [
      "### Arqueda",
      "",
      "Imported: 214 models, 38 sources, 1,804 columns, 412 tests.",
      "",
      "- Workspace: halcyon",
      "- Files: manifest.json, catalog.json",
      `- [See what changed](${fake.url}/halcyon/imports/imp-2)`,
    ].join("\n"),
  );
});

test("wait: a failed import fails the step, in Arqueda's words", async () => {
  fake.statusAnswers.push({
    status: 200,
    body: {
      workspace: "halcyon",
      upload: "importing",
      import: {
        id: "imp-3",
        status: "failed",
        step: 3,
        counts: {},
        error: { code: "project_mismatch", message: "catalog.json is from another dbt project." },
      },
    },
  });
  expect(await failure(send(options({ wait: true }), deps()))).toBe(
    "The import didn't finish: catalog.json is from another dbt project. Nothing changed: the workspace keeps the last import.",
  );
});

test("wait: gives up after the timeout without failing, and copes with an older Arqueda", async () => {
  fake.statusAnswers.push({
    status: 200,
    body: { workspace: "halcyon", upload: "importing", import: null },
  });
  expect((await send(options({ wait: true, timeoutMinutes: 1 }), deps())).result).toBe("queued");
  expect(log.at(-1)).toBe(
    "warning: The import was still running after 1 minute. It carries on in Arqueda.",
  );

  fake.statusAnswers.length = 0;
  log = [];
  expect((await send(options({ wait: true }), deps())).result).toBe("queued");
  expect(log.at(-1)).toMatch(/^warning: This Arqueda doesn't report how imports go yet/);
});

test("the summary for a queued import", () => {
  expect(
    summary({
      workspace: "halcyon",
      uploadId: UPLOAD_ID,
      result: "queued",
      importUrl: null,
      counts: {},
      files: ["manifest.json", "catalog.json"],
    }),
  ).toBe(
    "### Arqueda\n\nSent. Arqueda is importing the files.\n\n- Workspace: halcyon\n- Files: manifest.json, catalog.json",
  );
});
