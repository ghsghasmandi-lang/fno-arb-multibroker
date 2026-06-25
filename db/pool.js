/**
 * Postgres connection pool. Reads DATABASE_URL from env (this is what
 * Render's free Postgres add-on provides automatically once linked to
 * your web service -- see SETUP_GUIDE.txt).
 */
const { Pool } = require("pg");

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  console.error(
    "[db] DATABASE_URL is not set. Add a Postgres database and link its " +
    "connection string into this service's environment variables."
  );
}

// Render's managed Postgres requires SSL but uses a self-signed-style
// chain that the default strict verification rejects -- this is the
// standard workaround recommended by Render's own docs.
const pool = new Pool({
  connectionString,
  ssl: connectionString && connectionString.includes("render.com")
    ? { rejectUnauthorized: false }
    : undefined,
});

pool.on("error", (err) => {
  console.error("[db] Unexpected error on idle Postgres client:", err.message);
});

module.exports = {
  query: (text, params) => pool.query(text, params),
  pool,
};
