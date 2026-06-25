const express = require("express");
const db = require("../db/pool");
const { requireAuth } = require("../middleware/auth");
const { startLoopForUser, stopLoopForUser } = require("../refreshManager");

const router = express.Router();

router.get("/spreads", requireAuth, async (req, res) => {
  const { segment } = req.query;
  const result = await db.query(
    "SELECT spreads, last_refresh FROM spread_cache WHERE user_id = $1",
    [req.userId]
  );

  if (result.rows.length === 0) {
    return res.json({ spreads: [], last_refresh: null });
  }

  let spreads = result.rows[0].spreads || [];
  if (segment) {
    spreads = spreads.filter((s) => s.segment === segment.toUpperCase());
  }

  res.json({ spreads, last_refresh: result.rows[0].last_refresh });
});

router.get("/status", requireAuth, async (req, res) => {
  const settingsResult = await db.query(
    "SELECT * FROM user_settings WHERE user_id = $1",
    [req.userId]
  );
  const cacheResult = await db.query(
    "SELECT spreads, last_refresh, last_error FROM spread_cache WHERE user_id = $1",
    [req.userId]
  );
  const connectionsResult = await db.query(
    "SELECT broker FROM broker_connections WHERE user_id = $1",
    [req.userId]
  );

  const settings = settingsResult.rows[0] || {};
  const cache = cacheResult.rows[0] || {};
  const spreads = cache.spreads || [];

  const segmentCounts = {};
  for (const s of spreads) {
    segmentCounts[s.segment] = (segmentCounts[s.segment] || 0) + 1;
  }

  res.json({
    active_broker: settings.active_broker || null,
    connected_brokers: connectionsResult.rows.map((r) => r.broker),
    last_refresh: cache.last_refresh || null,
    last_error: cache.last_error || null,
    risk_free_rate: settings.risk_free_rate,
    min_profit_threshold: settings.min_profit_threshold,
    cost_pct: settings.cost_pct,
    refresh_interval: settings.refresh_interval_secs,
    spread_count: spreads.length,
    segment_counts: segmentCounts,
  });
});

router.put("/settings", requireAuth, async (req, res) => {
  const { riskFreeRate, minProfitThreshold, costPct, refreshIntervalSecs } = req.body || {};

  const fields = [];
  const values = [];
  let i = 1;

  if (riskFreeRate !== undefined) {
    fields.push(`risk_free_rate = $${i++}`);
    values.push(riskFreeRate);
  }
  if (minProfitThreshold !== undefined) {
    fields.push(`min_profit_threshold = $${i++}`);
    values.push(minProfitThreshold);
  }
  if (costPct !== undefined) {
    fields.push(`cost_pct = $${i++}`);
    values.push(costPct);
  }
  if (refreshIntervalSecs !== undefined) {
    if (refreshIntervalSecs < 5) {
      return res.status(400).json({ error: "refreshIntervalSecs must be at least 5 to avoid rate limits" });
    }
    fields.push(`refresh_interval_secs = $${i++}`);
    values.push(refreshIntervalSecs);
  }

  if (fields.length === 0) {
    return res.status(400).json({ error: "No valid settings fields provided" });
  }

  fields.push("updated_at = now()");
  values.push(req.userId);

  await db.query(
    `UPDATE user_settings SET ${fields.join(", ")} WHERE user_id = $${i}`,
    values
  );

  // If refresh interval changed, restart the loop so it picks up the new
  // interval immediately rather than waiting for the old interval's tick.
  if (refreshIntervalSecs !== undefined) {
    stopLoopForUser(req.userId);
    await startLoopForUser(req.userId);
  }

  res.json({ updated: true });
});

module.exports = router;
