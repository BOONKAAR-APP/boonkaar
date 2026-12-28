import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import { createPool } from "../src/db.js";

test("the status page opens and health reports the database", async () => {
  const pool = createPool(process.env.TEST_DATABASE_URL);
  const app = buildApp(pool);
  const home = await app.inject("/");
  assert.equal(home.statusCode, 200);
  assert.match(home.body, /The app is running/);
  assert.deepEqual((await app.inject("/health")).json(), { status: "ok" });
  await pool.end();
});

test("health reports a problem when the database is down", async () => {
  const pool = createPool("postgres://nobody@127.0.0.1:1/none_test");
  const response = await buildApp(pool).inject("/health");
  assert.equal(response.statusCode, 503);
  await pool.end();
});
