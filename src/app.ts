import Fastify, { type FastifyInstance } from "fastify";
import type pg from "pg";

const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>Boonkaar system</title>
  <style>
    body { font: 18px/1.5 system-ui, sans-serif; margin: 15vh auto; max-width: 30rem; padding: 0 1rem; }
  </style>
</head>
<body><h1>Boonkaar system</h1><p>The app is running.</p></body>
</html>`;

export function buildApp(pool: pg.Pool, options: { logger?: boolean } = {}): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false });

  app.get("/", (_request, reply) => reply.type("text/html; charset=utf-8").send(page));

  app.get("/health", async (request, reply) => {
    try {
      await pool.query("SELECT 1");
      return { status: "ok" };
    } catch (error) {
      request.log.error(error, "Database check failed");
      return reply.code(503).send({ status: "database_unavailable" });
    }
  });

  return app;
}
