/**
 * Routes for connecting a broker account to the logged-in app user.
 * All routes here require a valid app JWT (requireAuth), since we need
 * to know WHICH user is connecting WHICH broker.
 */
const express = require("express");
const db = require("../db/pool");
const crypto = require("../middleware/crypto");
const { requireAuth } = require("../middleware/auth");

const fyersAdapter = require("../adapters/fyersAdapter");
const zerodhaAdapter = require("../adapters/zerodhaAdapter");
const angelOneAdapter = require("../adapters/angelOneAdapter");

const ADAPTERS = {
  fyers: fyersAdapter,
  zerodha: zerodhaAdapter,
  angelone: angelOneAdapter,
};

const router = express.Router();

function getAdapterOrFail(broker, res) {
  const adapter = ADAPTERS[broker];
  if (!adapter) {
    res.status(400).json({ error: `Unknown broker '${broker}'. Must be one of: fyers, zerodha, angelone` });
    return null;
  }
  return adapter;
}

/**
 * Persist (encrypted) tokens for a user+broker pair. Upserts so
 * reconnecting/refreshing just overwrites the old tokens.
 */
async function saveConnection(userId, broker, clientId, tokenBundle) {
  const encAccess = crypto.encrypt(tokenBundle.access_token || null);
  const encRefresh = crypto.encrypt(tokenBundle.refresh_token || null);
  const encFeed = crypto.encrypt(tokenBundle.feed_token || null);
  const extraJson = tokenBundle.extra ? JSON.stringify(tokenBundle.extra) : null;
  const encExtra = crypto.encrypt(extraJson);

  await db.query(
    `INSERT INTO broker_connections
       (user_id, broker, client_id, access_token, refresh_token, feed_token, extra, token_expires_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
     ON CONFLICT (user_id, broker) DO UPDATE SET
       client_id = EXCLUDED.client_id,
       access_token = EXCLUDED.access_token,
       refresh_token = EXCLUDED.refresh_token,
       feed_token = EXCLUDED.feed_token,
       extra = EXCLUDED.extra,
       token_expires_at = EXCLUDED.token_expires_at,
       updated_at = now()`,
    [
      userId,
      broker,
      clientId,
      encAccess,
      encRefresh,
      encFeed,
      encExtra, // stored in the JSONB `extra` column as an encrypted string wrapped in JSON quotes
      tokenBundle.expires_at || null,
    ]
  );
}

/**
 * Loads and decrypts a user's stored tokens for one broker. Returns null
 * if not connected.
 */
async function loadConnection(userId, broker) {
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

// -------------------------------------------------------------------
// GET /broker/:broker/login-start
// For OAuth-redirect brokers (fyers, zerodha): returns the URL the
// Android app should open in a WebView. The user's app JWT and chosen
// broker are encoded into `state` so the callback route knows who's
// completing login (since the broker's own redirect carries no auth).
// -------------------------------------------------------------------
router.get("/:broker/login-start", requireAuth, async (req, res) => {
  const { broker } = req.params;
  const adapter = getAdapterOrFail(broker, res);
  if (!adapter) return;

  if (adapter.requiresManualTotp) {
    return res.status(400).json({
      error: "This broker uses direct credential login. POST clientCode/pin/totp to /broker/angelone/login instead.",
    });
  }

  const { clientId, redirectUri, apiKey } = req.query;
  if (!clientId && !apiKey) {
    return res.status(400).json({ error: "clientId (Fyers) or apiKey (Zerodha) query param required" });
  }

  // Encode userId + broker into state so our callback can identify the
  // user when the broker redirects back (no JWT travels through the
  // broker's own redirect).
  const state = Buffer.from(JSON.stringify({ userId: req.userId, broker })).toString("base64url");

  try {
    const { loginUrl } = adapter.getLoginStart({ clientId, apiKey, redirectUri, state });
    res.json({ loginUrl, state });
  } catch (err) {
    console.error(`[broker] ${broker} login-start failed:`, err.message);
    res.status(500).json({ error: "Failed to build broker login URL" });
  }
});

// -------------------------------------------------------------------
// POST /broker/:broker/callback
// For OAuth-redirect brokers: the Android app's WebView intercepts the
// broker's redirect (which contains authCode/request_token + our state),
// and POSTs those values here to complete the token exchange.
// -------------------------------------------------------------------
router.post("/:broker/callback", requireAuth, async (req, res) => {
  const { broker } = req.params;
  const adapter = getAdapterOrFail(broker, res);
  if (!adapter) return;

  try {
    let tokenBundle, clientId;

    if (broker === "fyers") {
      const { authCode, clientId: cid, secretKey } = req.body || {};
      if (!authCode || !cid || !secretKey) {
        return res.status(400).json({ error: "authCode, clientId, secretKey required" });
      }
      tokenBundle = await adapter.completeLogin({ authCode, clientId: cid, secretKey });
      clientId = cid;
    } else if (broker === "zerodha") {
      const { requestToken, apiKey, apiSecret } = req.body || {};
      if (!requestToken || !apiKey || !apiSecret) {
        return res.status(400).json({ error: "requestToken, apiKey, apiSecret required" });
      }
      tokenBundle = await adapter.completeLogin({ requestToken, apiKey, apiSecret });
      clientId = apiKey;
    } else {
      return res.status(400).json({ error: `${broker} does not use the OAuth callback flow` });
    }

    await saveConnection(req.userId, broker, clientId, tokenBundle);
    res.json({ connected: true, broker });
  } catch (err) {
    console.error(`[broker] ${broker} callback failed:`, err.message);
    res.status(401).json({ error: `${broker} login failed: ${err.message}` });
  }
});

// -------------------------------------------------------------------
// POST /broker/angelone/login
// Angel One has no redirect flow -- the Android app collects clientCode,
// PIN, and a live TOTP code directly and posts them here.
// -------------------------------------------------------------------
router.post("/angelone/login", requireAuth, async (req, res) => {
  const { clientCode, pin, totp, apiKey } = req.body || {};
  if (!clientCode || !pin || !totp || !apiKey) {
    return res.status(400).json({ error: "clientCode, pin, totp, apiKey are all required" });
  }

  try {
    const tokenBundle = await angelOneAdapter.completeLogin({ clientCode, pin, totp, apiKey });
    await saveConnection(req.userId, "angelone", apiKey, tokenBundle);
    res.json({ connected: true, broker: "angelone" });
  } catch (err) {
    console.error("[broker] angelone login failed:", err.message);
    res.status(401).json({ error: `Angel One login failed: ${err.message}` });
  }
});

// -------------------------------------------------------------------
// GET /broker/connections
// Lists which brokers the current user has connected (no tokens
// returned, just status) -- the Android app uses this to show
// "Connected" / "Not connected" per broker and to know which one is
// currently active.
// -------------------------------------------------------------------
router.get("/connections", requireAuth, async (req, res) => {
  const result = await db.query(
    "SELECT broker, connected_at, token_expires_at FROM broker_connections WHERE user_id = $1",
    [req.userId]
  );
  const settingsResult = await db.query(
    "SELECT active_broker FROM user_settings WHERE user_id = $1",
    [req.userId]
  );

  res.json({
    connections: result.rows,
    active_broker: settingsResult.rows[0] ? settingsResult.rows[0].active_broker : null,
  });
});

// -------------------------------------------------------------------
// POST /broker/active
// Sets which connected broker should be used to fetch this user's quotes.
// -------------------------------------------------------------------
router.post("/active", requireAuth, async (req, res) => {
  const { broker } = req.body || {};
  if (!ADAPTERS[broker]) {
    return res.status(400).json({ error: "Invalid broker" });
  }

  const existing = await db.query(
    "SELECT 1 FROM broker_connections WHERE user_id = $1 AND broker = $2",
    [req.userId, broker]
  );
  if (existing.rows.length === 0) {
    return res.status(400).json({ error: `You haven't connected ${broker} yet` });
  }

  await db.query(
    "UPDATE user_settings SET active_broker = $1, updated_at = now() WHERE user_id = $2",
    [broker, req.userId]
  );
  res.json({ active_broker: broker });
});

// -------------------------------------------------------------------
// DELETE /broker/:broker
// Disconnects a broker (removes stored tokens).
// -------------------------------------------------------------------
router.delete("/:broker", requireAuth, async (req, res) => {
  const { broker } = req.params;
  await db.query("DELETE FROM broker_connections WHERE user_id = $1 AND broker = $2", [
    req.userId,
    broker,
  ]);

  // If this was the active broker, clear it.
  await db.query(
    "UPDATE user_settings SET active_broker = NULL WHERE user_id = $1 AND active_broker = $2",
    [req.userId, broker]
  );

  res.json({ disconnected: true, broker });
});

module.exports = { router, ADAPTERS, saveConnection, loadConnection };
