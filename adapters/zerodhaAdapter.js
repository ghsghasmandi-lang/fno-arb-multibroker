/**
 * Zerodha Kite Connect adapter.
 *
 * Confirmed real endpoints (verified via official Kite Connect v3 docs,
 * https://kite.trade/docs/connect/v3/):
 *   - Login URL:   GET  https://kite.zerodha.com/connect/login?v=3&api_key=...
 *     -> on success, broker redirects to YOUR registered redirect_uri with
 *        a `request_token` query param (single-use, short-lived).
 *   - Token exchange: POST https://api.kite.trade/session/token
 *        body: api_key, request_token, checksum
 *        checksum = SHA-256(api_key + request_token + api_secret)
 *   - Quotes (LTP):   GET https://api.kite.trade/quote/ltp?i=NSE:INFY&i=...
 *        up to 250 instruments per call; auth header "token api_key:access_token"
 *
 * Access tokens expire daily (Zerodha resets sessions every morning) --
 * sessionExpiresDaily: true.
 *
 * IMPORTANT -- SYMBOL FORMAT MISMATCH:
 * Our symbolMaster.js produces Fyers-style symbols (e.g.
 * "MCX:GOLDM26AUGFUT", "NSE:RELIANCE25DECFUT"). Zerodha's `i=` parameter
 * for derivatives expects ITS OWN tradingsymbol (e.g. "NFO:RELIANCE25DECFUT"
 * for stock futures -- note the exchange prefix "NFO" not "NSE", and
 * Zerodha's expiry/strike naming can differ in edge cases). This adapter
 * currently does a BEST-EFFORT translation (translateSymbol below) by
 * swapping the exchange prefix and reusing the same trailing contract code,
 * since in practice Fyers and Zerodha both derive their tradingsymbol from
 * the same NSE/MCX contract naming convention. This has NOT been verified
 * symbol-by-symbol against Zerodha's live instruments dump
 * (https://api.kite.trade/instruments) -- if quotes come back empty for a
 * particular underlying, fetch that dump and confirm the exact
 * tradingsymbol Zerodha uses, then adjust translateSymbol().
 */
const crypto = require("crypto");
const axios = require("axios");

const QUOTE_LTP_URL = "https://api.kite.trade/quote/ltp";
const BATCH_SIZE = 250; // Kite allows up to 250 instruments per /quote/ltp call
const BATCH_DELAY_MS = 350;

function getLoginStart({ apiKey }) {
  return { loginUrl: `https://kite.zerodha.com/connect/login?v=3&api_key=${apiKey}` };
}

/**
 * input: { requestToken, apiKey, apiSecret }
 */
async function completeLogin({ requestToken, apiKey, apiSecret }) {
  const checksum = crypto
    .createHash("sha256")
    .update(`${apiKey}${requestToken}${apiSecret}`)
    .digest("hex");

  const resp = await axios.post(
    "https://api.kite.trade/session/token",
    new URLSearchParams({ api_key: apiKey, request_token: requestToken, checksum }),
    {
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Kite-Version": "3",
      },
    }
  );

  if (!resp.data || resp.data.status !== "success") {
    throw new Error(`Zerodha login failed: ${JSON.stringify(resp.data || {}).slice(0, 300)}`);
  }

  const data = resp.data.data;

  // Zerodha sessions are reset every day in the early morning -- store a
  // conservative same-day expiry (end of day IST) as an approximation.
  const endOfDayIST = new Date();
  endOfDayIST.setUTCHours(18, 25, 0, 0); // ~23:55 IST
  if (endOfDayIST.getTime() < Date.now()) {
    endOfDayIST.setUTCDate(endOfDayIST.getUTCDate() + 1);
  }

  return {
    access_token: data.access_token,
    client_id: apiKey, // Kite's auth header needs api_key:access_token
    extra: { kite_user_id: data.user_id },
    expires_at: endOfDayIST.toISOString(),
  };
}

/**
 * Best-effort translation from our Fyers-style symbol to a Zerodha-style
 * tradingsymbol. See file header -- NOT independently verified per-symbol.
 *   "MCX:GOLDM26AUGFUT"     -> "MCX:GOLDM26AUGFUT"   (MCX prefix unchanged)
 *   "NSE:RELIANCE25DECFUT"  -> "NFO:RELIANCE25DECFUT" (stock/index futures live on NFO in Kite)
 *   "NSE:EURINR26JUNFUT"    -> "CDS:EURINR26JUNFUT"   (currency derivatives live on CDS in Kite)
 */
function translateSymbol(fyersSymbol) {
  const [exchange, rest] = fyersSymbol.split(":");
  if (exchange === "MCX") return fyersSymbol; // Kite also uses MCX prefix for commodities
  if (rest && /INR/.test(rest)) return `CDS:${rest}`; // currency pairs
  if (exchange === "NSE") return `NFO:${rest}`; // stock/index F&O
  return fyersSymbol;
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * tokenBundle: { access_token, client_id }  (client_id here = Kite api_key)
 */
async function getQuotes(symbols, tokenBundle) {
  const { access_token: accessToken, client_id: apiKey } = tokenBundle;

  // Map translated-symbol -> original Fyers-style symbol so we can return
  // results keyed the same way every other adapter does.
  const translatedToOriginal = {};
  const translatedSymbols = symbols.map((s) => {
    const t = translateSymbol(s);
    translatedToOriginal[t] = s;
    return t;
  });

  const result = {};
  const batches = chunk(translatedSymbols, BATCH_SIZE);

  for (const batch of batches) {
    try {
      const params = new URLSearchParams();
      batch.forEach((s) => params.append("i", s));

      const resp = await axios.get(`${QUOTE_LTP_URL}?${params.toString()}`, {
        headers: {
          Authorization: `token ${apiKey}:${accessToken}`,
          "X-Kite-Version": "3",
        },
        timeout: 15000,
      });

      if (!resp.data || resp.data.status !== "success") {
        console.error("[zerodhaAdapter] non-success response:", resp.data);
        continue;
      }

      for (const [key, val] of Object.entries(resp.data.data || {})) {
        const originalSymbol = translatedToOriginal[key];
        if (originalSymbol && val.last_price !== undefined) {
          result[originalSymbol] = parseFloat(val.last_price);
        }
      }
    } catch (err) {
      console.error(
        "[zerodhaAdapter] batch failed:",
        err.response ? err.response.data : err.message
      );
      if (err.response && err.response.status === 403) {
        throw Object.assign(new Error("Zerodha session expired"), { authExpired: true });
      }
    }
    await sleep(BATCH_DELAY_MS);
  }

  return result;
}

module.exports = {
  brokerName: "zerodha",
  sessionExpiresDaily: true,
  getLoginStart,
  completeLogin,
  getQuotes,
  translateSymbol, // exported for testing/inspection
};
