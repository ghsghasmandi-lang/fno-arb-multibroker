/**
 * F&O Arbitrage Dashboard -- Multi-user, Multi-broker backend.
 *
 * Replaces the single-user/single-broker version: every API call is now
 * scoped to a logged-in app user (JWT-authenticated), who connects their
 * OWN broker account (Fyers, Zerodha, or Angel One) and gets their OWN
 * independent refresh loop and rate limit.
 *
 * See routes/auth.js (signup/login), routes/broker.js (connect/disconnect
 * a broker), routes/spreads.js (read spreads/status, update settings),
 * and refreshManager.js (the per-user background loop).
 */
require("dotenv").config();
const express = require("express");
const path = require("path");

const authRoutes = require("./routes/auth");
const { router: brokerRoutes } = require("./routes/broker");
const spreadsRoutes = require("./routes/spreads");
const { startAllExistingUserLoops } = require("./refreshManager");

const app = express();
const PORT = parseInt(process.env.PORT || "8000", 10);
const HOST = process.env.HOST || "0.0.0.0";

app.use(express.json());

// Simple request log -- helpful while debugging on Render where you can't
// attach a local debugger.
app.use((req, res, next) => {
  console.log(`${req.method} ${req.path}`);
  next();
});

app.use("/auth", authRoutes);
app.use("/broker", brokerRoutes);
app.use("/api", spreadsRoutes);

app.get("/health", (req, res) => {
  res.json({ status: "ok", time: new Date().toISOString() });
});

// Serve a minimal static landing page (optional) -- the real client is
// the Android app, but a simple health/info page is handy when poking
// the deployed URL directly in a browser.
app.use(express.static(path.join(__dirname, "frontend")));

app.use((err, req, res, next) => {
  console.error("[unhandled error]", err);
  res.status(500).json({ error: "Internal server error" });
});

async function main() {
  app.listen(PORT, HOST, () => {
    console.log("==========================================");
    console.log("  F&O Arbitrage Dashboard (multi-user/multi-broker)");
    console.log(`  Listening on http://${HOST}:${PORT}`);
    console.log("==========================================");
  });

  try {
    await startAllExistingUserLoops();
  } catch (err) {
    console.error("[startup] Failed to start existing user refresh loops:", err.message);
    console.error("[startup] This usually means the database isn't reachable yet, or migrations haven't run.");
  }
}

main();
