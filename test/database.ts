import { createPool } from "../src/db.js";
import { migrate } from "../src/migrate.js";

/** Opens an empty test database. Refuses any database whose name does not end in _test. */
export async function freshDatabase() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("Set TEST_DATABASE_URL to run the tests");
  if (!new URL(url).pathname.endsWith("_test")) {
    throw new Error("TEST_DATABASE_URL must name a database ending in _test, because it is wiped");
  }
  const pool = createPool(url);
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  await migrate(pool);
  return pool;
}
