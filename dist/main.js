/** The Action's entry point: reads its inputs, sends the files, and reports. */
import { githubRunner, input } from "./github.js";
import { ActionError, headline, send, summary } from "./send.js";
const runner = githubRunner();
try {
    const result = await send({
        token: input("token"),
        workspace: input("workspace"),
        targetPath: input("target-path") || "target",
        url: input("url") || "https://app.arqueda.com",
        wait: /^(true|yes|1)$/i.test(input("wait")),
        timeoutMinutes: Number(input("timeout-minutes") || "15"),
    }, { runner });
    runner.output("workspace", result.workspace);
    runner.output("upload-id", result.uploadId);
    runner.output("result", result.result);
    runner.output("import-url", result.importUrl ?? "");
    if (result.result === "imported")
        runner.info(headline(result));
    if (result.importUrl)
        runner.info(`See what changed: ${result.importUrl}`);
    runner.summary(summary(result));
}
catch (error) {
    runner.error(error instanceof ActionError
        ? error.message
        : `Something went wrong in the Action: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
}
