/**
 * Per-user refresh manager.
 *
 * Unlike the single-user version (one global setInterval), each user who
 * has an active broker connection gets their OWN independent refresh
 * cycle, using THEIR OWN broker token. This is what actually solves the
 * rate-limit problem from before -- there's no longer one shared account
 * whose requests all users pile onto; each user's Fyers/Zerodha/Angel One
 * account has its own independent rate limit.
 *
 * Design:
 *   - userLoops: Map<userId, { intervalHandle, inProgress, cooldownUntil }>
 *   - startLoopForUser(userId) / stopLoopForUser(userId) are called when a
 *     user connects/disconnects a broker, or on server startup for anyone
 *     already connected.
 *   - Each tick: load user's settings + active broker connection, fetch
 *     futures groupings (shared across users via symbolMaster's own
 *     cache -- the symbol MASTER list is the same for everyone regardless
 *     of broker, only the QUOTES differ), fetch quotes via that user's
 *     adapter+token, compute spreads, write to spread_cache.
 */
const db = require("./db/pool");
const crypto = require("./middleware/crypto");
const symbolMaster = require("./symbolMaster");
const { evaluateSpread } = require("./arbitrageEngine");
const { ADAPTERS } = require("./routes/broker");

const PAIRS = [
  ["near", "next", "near_next"],
  ["next", "far", "next_far"],
  ["near", "far", "near_far"],
];

const userLoops = new Map(); // userId -> { handle, inProgress, cooldownUntil }

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function loadDecryptedConnection(userId, broker) {
  const result = await db.query(
    "SELECT client_id, access_token, refresh_token, feed_token, extra, token_expires_at FROM broker_connections WHERE user_id = $1 AND broker = $2",
    [userId, broker]
  );
  if (result.rows.length === 0) return null;

  const row = result.rows[0];
  let extra = null;
  try {
    const decryptedExtra = crypto.decrypt(row.extra);
    extra = decryptedExtra ? JSON.parse(decryptedExtra) : null;
  } catch (e) {
    extra = null;
  }

  return {
    client_id: row.client_id,
    access_token: crypto.decrypt(row.access_token),
    refresh_token: crypto.decrypt(row.refresh_token),
    feed_token: crypto.decrypt(row.feed_token),
    extra,
    expires_at: row.token_expires_at,
  };
}

async function refreshOneUser(userId) {
  const settingsResult = await db.query(
    "SELECT * FROM user_settings WHERE user_id = $1",
    [userId]
  );
  if (settingsResult.rows.length === 0) return;
  const settings = settingsResult.rows[0];

  if (!settings.active_broker) {
    await db.query(
      "UPDATE spread_cache SET last_error = $1 WHERE user_id = $2",
      ["No active broker selected. Connect a broker and set it active.", userId]
    );
    return;
  }

  const adapter = ADAPTERS[settings.active_broker];
  const tokenBundle = await loadDecryptedConnection(userId, settings.active_broker);

  if (!adapter || !tokenBundle || !tokenBundle.access_token) {
    await db.query(
      "UPDATE spread_cache SET last_error = $1 WHERE user_id = $2",
      [`${settings.active_broker} is not connected. Please log in again.`, userId]
    );
    return;
  }

  // Symbol master (which underlyings/contracts exist) is broker-agnostic --
  // same Fyers-sourced list is reused for everyone regardless of which
  // broker they fetch QUOTES from. symbolMaster.js's own internal cache
  // (6h TTL) means this is cheap even with many concurrent users.
  const allGrouped = await symbolMaster.getAllSegmentsGrouped();

  const allSymbols = [];
  for (const grouped of Object.values(allGrouped)) {
    for (const months of Object.values(grouped)) {
      for (const label of ["near", "next", "far"]) {
        if (months[label]) allSymbols.push(months[label].symbol);
      }
    }
  }

  let quotes;
  try {
    quotes = await adapter.getQuotes(allSymbols, tokenBundle);
  } catch (err) {
    if (err.authExpired) {
      await db.query(
        "UPDATE spread_cache SET last_error = $1 WHERE user_id = $2",
        [`Your ${settings.active_broker} session expired. Please log in again.`, userId]
      );
      stopLoopForUser(userId); // no point retrying every cycle until they re-auth
      return;
    }
    await db.query("UPDATE spread_cache SET last_error = $1 WHERE user_id = $2", [
      err.message,
      userId,
    ]);
    return;
  }

  const results = [];
  for (const [segmentKey, grouped] of Object.entries(allGrouped)) {
    for (const [underlying, months] of Object.entries(grouped)) {
      for (const [labelA, labelB, pairLabel] of PAIRS) {
        const contractA = months[labelA];
        const contractB = months[labelB];
        if (!contractA || !contractB) continue;

        const priceA = quotes[contractA.symbol];
        const priceB = quotes[contractB.symbol];
        if (priceA === undefined || priceB === undefined) continue;

        const legA = {
          label: labelA,
          symbol: contractA.symbol,
          price: priceA,
          daysToExpiry: symbolMaster.daysToExpiry(contractA.expiry),
        };
        const legB = {
          label: labelB,
          symbol: contractB.symbol,
          price: priceB,
          daysToExpiry: symbolMaster.daysToExpiry(contractB.expiry),
        };

        const result = evaluateSpread({
          underlying,
          pairLabel,
          legA,
          legB,
          lotSize: contractA.lotSize,
          riskFreeRatePct: parseFloat(settings.risk_free_rate),
          minProfitThreshold: parseFloat(settings.min_profit_threshold),
          costPct: parseFloat(settings.cost_pct),
        });
        result.segment = segmentKey;
        result.segment_label = symbolMaster.getSegmentLabel(segmentKey);
        results.push(result);
      }
    }
  }

  await db.query(
    `INSERT INTO spread_cache (user_id, spreads, last_refresh, last_error)
     VALUES ($1, $2, now(), NULL)
     ON CONFLICT (user_id) DO UPDATE SET spreads = $2, last_refresh = now(), last_error = NULL`,
    [userId, JSON.stringify(results)]
  );
}

async function tickUser(userId) {
  const loop = userLoops.get(userId);
  if (!loop || loop.inProgress) return;

  loop.inProgress = true;
  try {
    await refreshOneUser(userId);
  } catch (err) {
    console.error(`[refresh] user ${userId} failed:`, err.message);
    await db.query("UPDATE spread_cache SET last_error = $1 WHERE user_id = $2", [
      err.message,
      userId,
    ]).catch(() => {});
  } finally {
    const stillExists = userLoops.get(userId);
    if (stillExists) stillExists.inProgress = false;
  }
}

async function startLoopForUser(userId) {
  if (userLoops.has(userId)) return; // already running

  const settingsResult = await db.query(
    "SELECT refresh_interval_secs FROM user_settings WHERE user_id = $1",
    [userId]
  );
  const intervalSecs = settingsResult.rows[0]
    ? settingsResult.rows[0].refresh_interval_secs
    : 20;

  // Ensure a spread_cache row exists so /api/spreads has something to read
  // immediately even before the first tick completes.
  await db.query(
    "INSERT INTO spread_cache (user_id, spreads) VALUES ($1, '[]') ON CONFLICT (user_id) DO NOTHING",
    [userId]
  );

  const handle = setInterval(() => tickUser(userId), intervalSecs * 1000);
  userLoops.set(userId, { handle, inProgress: false });

  // Kick off an immediate first tick rather than waiting a full interval.
  tickUser(userId);

  console.log(`[refresh] started loop for user ${userId} (every ${intervalSecs}s)`);
}

function stopLoopForUser(userId) {
  const loop = userLoops.get(userId);
  if (loop) {
    clearInterval(loop.handle);
    userLoops.delete(userId);
    console.log(`[refresh] stopped loop for user ${userId}`);
  }
}

/**
 * Call once at server startup: starts a refresh loop for every user who
 * already has an active_broker set (e.g. after a server restart).
 */
async function startAllExistingUserLoops() {
  const result = await db.query(
    "SELECT user_id FROM user_settings WHERE active_broker IS NOT NULL"
  );
  for (const row of result.rows) {
    await startLoopForUser(row.user_id);
    // Small stagger so we don't fire every user's first tick in the same
    // instant on a cold server start.
    await sleep(250);
  }
  console.log(`[refresh] started ${result.rows.length} user loop(s) on startup`);
}

module.exports = {
  startLoopForUser,
  stopLoopForUser,
  startAllExistingUserLoops,
  refreshOneUser, // exported for an on-demand "refresh now" route if wanted
};
