/**
 * CI's "Runs as an Action" job: the stand-in Arqueda on a fixed port, so the workflow can run
 * the Action itself (`uses: ./`) against it. Stops after 10 minutes in case the job doesn't.
 */
import { fakeArqueda } from "./fake-arqueda.ts";

const fake = await fakeArqueda(Number(process.env["PORT"] ?? 4499));
console.log(`stand-in Arqueda at ${fake.url}`);
setTimeout(() => process.exit(0), 10 * 60_000).unref();
await new Promise(() => {});
