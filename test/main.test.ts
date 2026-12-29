/**
 * The Action as GitHub runs it: the built dist/main.js with INPUT_* variables, writing its
 * outputs and summary to the files the runner names.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";
import { input } from "../src/github.ts";
import { type Fake, fakeArqueda, TOKEN, UPLOAD_ID } from "./fake-arqueda.ts";

const run = promisify(execFile);
const ENTRY = existsSync("dist/main.js") ? "dist/main.js" : "src/main.ts";

let fake: Fake;
let dir: string;
beforeEach(async () => {
  fake = await fakeArqueda();
  dir = mkdtempSync(join(tmpdir(), "dbt-action-"));
  writeFileSync(join(dir, "manifest.json"), "{}");
  writeFileSync(join(dir, "catalog.json"), "{}");
  writeFileSync(join(dir, "output"), "");
  writeFileSync(join(dir, "summary"), "");
});
afterEach(() => fake.close());

const action = (inputs: Record<string, string>) =>
  run(process.execPath, [ENTRY], {
    env: {
      PATH: process.env["PATH"],
      GITHUB_OUTPUT: join(dir, "output"),
      GITHUB_STEP_SUMMARY: join(dir, "summary"),
      ...Object.fromEntries(
        Object.entries(inputs).map(([k, v]) => [`INPUT_${k.toUpperCase()}`, v]),
      ),
    },
  }).then(
    ({ stdout }) => ({ code: 0, stdout }),
    (e: { code: number; stdout: string }) => ({ code: e.code, stdout: e.stdout }),
  );

test(`${ENTRY} sends the files and writes its outputs`, async () => {
  const { code, stdout } = await action({
    token: TOKEN,
    workspace: "halcyon",
    "target-path": dir,
    url: fake.url,
  });
  expect(code).toBe(0);
  expect(stdout).toContain(`::add-mask::${TOKEN}`);
  expect(stdout.replace(`::add-mask::${TOKEN}`, "")).not.toContain(TOKEN);
  const output = readFileSync(join(dir, "output"), "utf8");
  expect(output).toMatch(/^upload-id<<arqueda_[0-9a-f-]+\n6a1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d\n/m);
  expect(output).toMatch(/^result<<arqueda_[0-9a-f-]+\nqueued\n/m);
  expect(output).toContain(UPLOAD_ID);
  expect(readFileSync(join(dir, "summary"), "utf8")).toContain(
    "Sent. Arqueda is importing the files.",
  );
});

test(`${ENTRY} fails the step with an annotation`, async () => {
  const { code, stdout } = await action({ token: TOKEN, "target-path": join(dir, "nope") });
  expect(code).toBe(1);
  expect(stdout).toMatch(
    /^::error::There's no manifest\.json in .*nope\/\. Run dbt docs generate/m,
  );
});

test("inputs come from INPUT_ variables, trimmed", () => {
  expect(input("target-path", { "INPUT_TARGET-PATH": "  dbt/target \n" })).toBe("dbt/target");
  expect(input("wait", {})).toBe("");
});
