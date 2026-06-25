/**
 * Fyers broker adapter.
 *
 * Confirmed real Fyers v3 REST endpoints (carried over from the
 * single-user version, verified via official docs/community):
 *   - Login URL:        GET  https://api-t1.fyers.in/api/v3/generate-authcode
 *   - Token exchange:   POST https://api-t1.fyers.in/api/v3/validate-authcode
 *   - Quotes:           GET  https://api-t1.fyers.in/data/quotes
 *
 * Access tokens expire daily (~midnight IST) -- sessionExpiresDaily: true.
 *
 * Unlike the single-user version, this adapter is STATELESS: it never
 * caches anything to disk. The caller (routes/broker.js) is responsible
 * for persisting the returned token bundle (encrypted) into
 * broker_connections, and for passing the decrypted bundle back in on
 * every getQuotes() call.
 */
const crypto = require("crypto");
const axios = require("axios");

const BATCH_SIZE = 35;
const BATCH_DELAY_MS = 600;
const QUOTES_URL = "https://api-t1.fyers.in/data/quotes";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getLoginStart({ clientId, redirectUri, state = "fno_arb_app" }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    state,
  });
  return { loginUrl: `https://api-t1.fyers.in/api/v3/generate-authcode?${params.toString()}` };
}

/**
 * input: { authCode, clientId, secretKey }
 */
async function completeLogin({ authCode, clientId, secretKey }) {
  const appIdHash = crypto.createHash("sha256").update(`${clientId}:${secretKey}`).digest("hex");

  const resp = await axios.post(
    "https://api-t1.fyers.in/api/v3/validate-authcode",
    { grant_type: "authorization_code", appIdHash, code: authCode },
    { headers: { "Content-Type": "application/json" } }
  );

  if (!resp.data || !resp.data.access_token) {
    throw new Error(
      `Fyers login failed: ${JSON.stringify(resp.data || {}).slice(0, 300)}`
    );
  }

  // Fyers tokens are valid until ~midnight IST -- store an approximate
  // expiry so we can proactively prompt re-login rather than only
  // discovering it via a failed quotes call.
  const midnightIST = new Date();
  midnightIST.setUTCHours(18, 30, 0, 0); // 00:00 IST == 18:30 UTC previous day
  if (midnightIST.getTime() < Date.now()) {
    midnightIST.setUTCDate(midnightIST.getUTCDate() + 1);
  }

  return {
    access_token: resp.data.access_token,
    client_id: clientId,
    expires_at: midnightIST.toISOString(),
  };
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/**
 * tokenBundle: { access_token, client_id }
 */
async function getQuotes(symbols, tokenBundle) {
  const { access_token: accessToken, client_id: clientId } = tokenBundle;
  const result = {};
  const batches = chunk(symbols, BATCH_SIZE);

  for (const batch of batches) {
    try {
      const resp = await axios.get(QUOTES_URL, {
        params: { symbols: batch.join(",") },
        headers: { Authorization: `${clientId}:${accessToken}` },
        timeout: 15000,
      });

      const data = resp.data;
      if (data.s !== "ok") {
        console.error("[fyersAdapter] non-ok response:", data);
        continue;
      }
      for (const item of data.d || []) {
        const sym = item.n;
        const ltp = item.v && item.v.lp;
        if (sym && ltp !== undefined && ltp !== null) {
          result[sym] = parseFloat(ltp);
        }
      }
    } catch (err) {
      console.error(
        "[fyersAdapter] batch failed:",
        err.response ? err.response.data : err.message
      );
      // Surface auth errors distinctly so the caller can mark this
      // connection as needing re-login instead of silently returning
      // partial data forever.
      if (err.response && (err.response.status === 401 || err.response.status === 403)) {
        throw Object.assign(new Error("Fyers session expired"), { authExpired: true });
      }
    }
    await sleep(BATCH_DELAY_MS);
  }

  return result;
}

module.exports = {
  brokerName: "fyers",
  sessionExpiresDaily: true,
  getLoginStart,
  completeLogin,
  getQuotes,
};
