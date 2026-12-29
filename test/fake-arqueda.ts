/**
 * A stand-in for Arqueda's /api/ci/uploads, answering as the app does (arqueda-app's
 * apps/api/src/routes/ci.ts), with knobs for the cases the tests need.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const TOKEN = "arq_live_TestTokenForTheStandInArquedaOk1";

export type Fake = {
  url: string;
  /** Every request: method, path and the header the token goes in. */
  requests: { method: string; path: string; authorization: string; length: string }[];
  /** Files received, by name, as text. */
  files: Map<string, string>;
  /** Knobs. */
  workspace: string;
  /** Answers to POST …/import, in order; then 202. */
  importAnswers: { status: number; body: unknown }[];
  /** Answers to GET …/{id}, in order; the last one repeats. */
  statusAnswers: { status: number; body: unknown }[];
  /** Answers to POST /api/ci/uploads before the 201, in order. */
  startAnswers: { status: number; body: unknown }[];
  /** Refuse a file by name with this answer. */
  refuse: Map<string, { status: number; body: unknown }>;
  close(): Promise<void>;
};

const ID = "6a1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

export async function fakeArqueda(port = 0): Promise<Fake> {
  const fake = {
    requests: [],
    files: new Map(),
    workspace: "halcyon",
    importAnswers: [],
    statusAnswers: [],
    startAnswers: [],
    refuse: new Map(),
  } as unknown as Fake;

  const reply = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const readBody = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    fake.requests.push({
      method: req.method ?? "",
      path: url.pathname + url.search,
      authorization: req.headers.authorization ?? "",
      length: req.headers["content-length"] ?? "",
    });
    const body = await readBody(req);
    if (req.headers.authorization !== `Bearer ${TOKEN}`)
      return reply(res, 401, {
        error: {
          code: "unauthorised",
          message:
            "That CI token isn’t valid. Create one in Arqueda (Bring in your data → Send from CI) and save it as ARQUEDA_TOKEN.",
        },
      });
    if (url.pathname === "/api/ci/uploads" && req.method === "POST") {
      const next = fake.startAnswers.shift();
      if (next) return reply(res, next.status, next.body);
      return reply(res, 201, { id: ID, workspace: fake.workspace });
    }
    if (url.pathname === `/api/ci/uploads/${ID}/files` && req.method === "PUT") {
      const name = url.searchParams.get("name") ?? "";
      const refused = fake.refuse.get(name);
      if (refused) return reply(res, refused.status, refused.body);
      fake.files.set(name, body);
      return reply(res, 200, { kind: name.replace(".json", ""), name, bytes: body.length });
    }
    if (url.pathname === `/api/ci/uploads/${ID}/import` && req.method === "POST") {
      const next = fake.importAnswers.shift();
      if (next) return reply(res, next.status, next.body);
      return reply(res, 202, { uploadId: ID });
    }
    if (url.pathname === `/api/ci/uploads/${ID}` && req.method === "GET") {
      const next =
        fake.statusAnswers.length > 1 ? fake.statusAnswers.shift() : fake.statusAnswers[0];
      if (next) return reply(res, next.status, next.body);
    }
    return reply(res, 404, { error: { code: "not_found", message: "Not found." } });
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.close = () => new Promise((resolve) => server.close(() => resolve()));
  return fake;
}

export const UPLOAD_ID = ID;
