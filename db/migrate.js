/**
 * Run this once (and again any time schema.sql changes) to create/update
 * the database tables.
 *
 *   npm run migrate
 */
const fs = require("fs");
const path = require("path");
require("dotenv").config();
const db = require("./pool");

async function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  console.log("[migrate] Applying schema.sql ...");
  await db.query(sql);
  console.log("[migrate] Done.");
  await db.pool.end();
}

migrate().catch((err) => {
  console.error("[migrate] Failed:", err.message);
  process.exit(1);
});
