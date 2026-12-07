import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import type { Note } from "../lib/db/schema";
import { ensureModelLeaseSchema } from "../server/model-lease-schema";
import { ensureTermCheckSchema } from "../server/term-check-schema";
import { consentTermCheck, createTermCheck } from "../server/term-check";

async function main() {
  const path = "output/term-check-endpoint-measure.db";
  rmSync(path, { force: true });
  const db = new Database(path);
  (globalThis as unknown as { shiyeDatabase: Database.Database }).shiyeDatabase = db;
  ensureTermCheckSchema(db);
  ensureModelLeaseSchema(db);
  const note: Note = {
    courseId: "endpoint-measure",
    summary: "AI 摘要",
    sections: [],
    terms: [{ en: "AI", zh: "人工智能" }],
    version: 1,
    status: "confirmed",
    contentHash: "measure-hash",
    updatedAt: new Date().toISOString(),
  };
  const delays: number[] = [];
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const started = Date.now();
      setTimeout(() => {
        delays.push(Date.now() - started);
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ choices: [{ message: { content: "{\"suggestions\":[]}" } }] }));
      }, 25);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const config = { baseUrl: `http://127.0.0.1:${address.port}`, model: "local-measure-model", apiKey: "test-only-not-a-secret", allowLocal: true };
  const samples = 12;
  let timeouts = 0;
  const startedAt = Date.now();
  try {
    for (let index = 0; index < samples; index += 1) {
      const id = crypto.randomUUID();
      const input = { id, clientId: "endpoint-measure-client", note, term: note.terms[0], scopes: ["summary" as const], modelConfig: config };
      await createTermCheck(input);
      const result = await consentTermCheck(id, input.clientId, config);
      if (result.status === "timeout") timeouts += 1;
      assert.equal(result.status, "done");
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  console.log(JSON.stringify({
    endpoint: "loopback HTTP Chat Completions mock",
    externalProviderMeasured: false,
    samples,
    timeouts,
    timeoutRate: timeouts / samples,
    elapsedMs: Date.now() - startedAt,
    maxSimulatedLatencyMs: Math.max(...delays),
    configuredTimeoutMs: 60_000,
  }, null, 2));
  db.close();
}

main().catch((reason) => {
  console.error(reason);
  process.exit(1);
});
