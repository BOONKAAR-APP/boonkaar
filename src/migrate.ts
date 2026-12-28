import { readdir, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import type pg from "pg";
import { createPool, inTransaction } from "./db.js";

const FOLDER = new URL("../migrations/", import.meta.url);
const LOCK_ID = 720_251;

/** Applies each new file in migrations/ once, in name order. */
export async function migrate(pool: pg.Pool): Promise<string[]> {
  const files = (await readdir(FOLDER)).filter((f) => f.endsWith(".sql")).sort();
  return inTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK_ID]);
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
    );
    const { rows } = await client.query<{ name: string }>("SELECT name FROM schema_migrations");
    const done = new Set(rows.map((r) => r.name));
    const pending = files.filter((f) => !done.has(f));
    for (const file of pending) {
      await client.query(await readFile(new URL(file, FOLDER), "utf8"));
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
    }
    return pending;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pool = createPool();
  try {
    const applied = await migrate(pool);
    console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Database is up to date");
  } finally {
    await pool.end();
  }
}
