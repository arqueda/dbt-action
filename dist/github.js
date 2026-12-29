/**
 * The little of GitHub Actions' runner protocol this Action needs, so it has no runtime
 * dependencies: inputs from INPUT_* variables, outputs and the job summary through the files
 * the runner names, and workflow commands on stdout.
 * https://docs.github.com/actions/reference/workflows-and-actions/workflow-commands
 */
import { appendFileSync } from "node:fs";
import { EOL } from "node:os";
export function input(name, env = process.env) {
    return (env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] ?? "").trim();
}
/** Workflow commands escape these so a value can't end the command early. */
const escapeData = (value) => value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
/** The runner when the Action runs on GitHub. */
export function githubRunner(env = process.env) {
    const write = (line) => process.stdout.write(`${line}${EOL}`);
    const append = (file, text) => {
        if (file)
            appendFileSync(file, text, "utf8");
    };
    return {
        info: (line) => write(line),
        warning: (message) => write(`::warning::${escapeData(message)}`),
        error: (message) => write(`::error::${escapeData(message)}`),
        mask: (secret) => write(`::add-mask::${escapeData(secret)}`),
        output: (name, value) => {
            const delimiter = `arqueda_${crypto.randomUUID()}`;
            append(env["GITHUB_OUTPUT"], `${name}<<${delimiter}${EOL}${value}${EOL}${delimiter}${EOL}`);
        },
        summary: (markdown) => append(env["GITHUB_STEP_SUMMARY"], `${markdown}${EOL}`),
    };
}
