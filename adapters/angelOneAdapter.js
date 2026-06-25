/**
 * Angel One SmartAPI adapter.
 *
 * Confirmed real endpoints (verified via official SmartAPI docs/forum,
 * smartapi.angelone.in):
 *   - Login:   POST https://apiconnect.angelone.in/rest/auth/angelbroking/user/v1/loginByPassword
 *        body: { clientcode, password (PIN), totp }
 *        -> returns { data: { jwtToken, refreshToken, feedToken } }
 *   - Quotes:  POST https://apiconnect.angelone.in/rest/secure/angelbroking/market/v1/quote/
 *        body: { mode: "LTP", exchangeTokens: { "NSE": ["3045", ...], "MCX": [...] } }
 *        auth header: "Bearer <jwtToken>"
 *   - Instrument/scrip master (for symbol -> symboltoken lookup):
 *        GET https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json
 *        entries look like:
 *        { "token":"37743","symbol":"NIFTY02SEP2117500PE","name":"NIFTY",
 *          "expiry":"02SEP2021","strike":"1750000.000000","lotsize":"50",
 *          "instrumenttype":"OPTIDX","exch_seg":"NFO","tick_size":"5.000000" }
 *
 * IMPORTANT DIFFERENCES FROM FYERS/ZERODHA:
 *
 * 1. NO OAUTH REDIRECT. Login is credential-based: client code + PIN + a
 *    TOTP code the user reads off their own authenticator app (the same
 *    app they set up at https://smartapi.angelone.in/enable-totp). This
 *    means getLoginStart() is not used for Angel One -- the Android app
 *    must show a form (client code, PIN, TOTP) and call completeLogin()
 *    directly. The TOTP changes every 30 seconds, so this is a true
 *    "type it in right now" field, not something we can store and reuse.
 *
 * 2. SYMBOL FORMAT: Angel One identifies instruments by a NUMERIC
 *    "symboltoken" (e.g. "3045"), not by a name string. There is no way
 *    to query quotes by symbol name directly -- we MUST first resolve our
 *    Fyers-style symbol (e.g. "MCX:GOLDM26AUGFUT") to Angel's token via
 *    their scrip master dump, then group tokens by exch_seg ("NSE", "MCX",
 *    "CDS", "NFO") for the quote request. This mapping is built once and
 *    cached (same TTL pattern as symbolMaster.js).
 *
 * 3. SESSION LENGTH: session is valid until midnight, then a fresh
 *    clientcode+PIN+TOTP login is required -- sessionExpiresDaily: true,
 *    same as the other two brokers, but there's no "remember me" refresh
 *    flow as smooth as Fyers/Zerodha's redirect-based one.
 */
const axios = require("axios");

const LOGIN_URL = "https://apiconnect.angelone.in/rest/auth/angelbroking/user/v1/loginByPassword";
const QUOTE_URL = "https://apiconnect.angelone.in/rest/secure/angelbroking/market/v1/quote/";
const SCRIP_MASTER_URL = "https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json";

const SCRIP_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours, same as symbolMaster.js
let _scripCache = null; // { bySymbol: Map<fyersStyleSymbol, {token, exch_seg}>, fetchedAt }

// Angel One requires these headers on every authenticated call. Local/public
// IP and MAC address are nominally required but in practice placeholder
// values work fine for server-side (non-browser) usage -- if Angel One
// starts rejecting requests with a header-related error, these are the
// first things to revisit.
function buildHeaders(apiKey, jwtToken) {
  return {
    Authorization: `Bearer ${jwtToken}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    "X-UserType": "USER",
    "X-SourceID": "WEB",
    "X-ClientLocalIP": "127.0.0.1",
    "X-ClientPublicIP": "127.0.0.1",
    "X-MACAddress": "00:00:00:00:00:00",
    "X-PrivateKey": apiKey,
  };
}

/**
 * Angel One has no redirect-based login start -- the Android app collects
 * clientCode/pin/totp directly and calls completeLogin(). This function
 * exists only to satisfy the common interface; callers should skip it for
 * this broker.
 */
function getLoginStart() {
  return null;
}

/**
 * input: { clientCode, pin, totp, apiKey }
 */
async function completeLogin({ clientCode, pin, totp, apiKey }) {
  const resp = await axios.post(
    LOGIN_URL,
    { clientcode: clientCode, password: pin, totp },
    {
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-UserType": "USER",
        "X-SourceID": "WEB",
        "X-ClientLocalIP": "127.0.0.1",
        "X-ClientPublicIP": "127.0.0.1",
        "X-MACAddress": "00:00:00:00:00:00",
        "X-PrivateKey": apiKey,
      },
    }
  );

  if (!resp.data || resp.data.status !== true) {
    throw new Error(
      `Angel One login failed: ${JSON.stringify(resp.data || {}).slice(0, 300)}`
    );
  }

  const { jwtToken, refreshToken, feedToken } = resp.data.data;

  // Angel One sessions are valid until midnight.
  const midnight = new Date();
  midnight.setHours(23, 59, 0, 0);

  return {
    access_token: jwtToken,
    refresh_token: refreshToken,
    feed_token: feedToken,
    client_id: apiKey, // needed again on every quote call as X-PrivateKey
    extra: { client_code: clientCode },
    expires_at: midnight.toISOString(),
  };
}

async function loadScripMaster() {
  const now = Date.now();
  if (_scripCache && now - _scripCache.fetchedAt < SCRIP_CACHE_TTL_MS) {
    return _scripCache.bySymbol;
  }

  const resp = await axios.get(SCRIP_MASTER_URL, { timeout: 30000 });
  const rows = resp.data;
  const bySymbol = new Map();

  // Index by the raw Angel "symbol" string (e.g. "GOLDM26AUGFUT") combined
  // with exch_seg, since Angel's own symbol naming closely mirrors the
  // contract-month-code convention Fyers/MCX/NSE use.
  for (const row of rows) {
    if (!row || !row.symbol || !row.token) continue;
    const key = `${row.exch_seg}:${row.symbol}`;
    bySymbol.set(key, { token: row.token, exch_seg: row.exch_seg });
  }

  _scripCache = { bySymbol, fetchedAt: now };
  return bySymbol;
}

/**
 * Best-effort translation from our Fyers-style symbol to Angel's
 * exch_seg + symbol naming, then resolved to a numeric token via the
 * scrip master. NOT independently verified per-symbol against live Angel
 * One data -- if a particular underlying never resolves, fetch the scrip
 * master yourself and confirm Angel's exact symbol string for it.
 */
function fyersToAngelLookupKey(fyersSymbol) {
  const [exchange, rest] = fyersSymbol.split(":");
  if (exchange === "MCX") return `MCX:${rest}`;
  if (rest && /INR/.test(rest)) return `CDS:${rest}`;
  if (exchange === "NSE") return `NFO:${rest}`;
  return `${exchange}:${rest}`;
}

async function getQuotes(symbols, tokenBundle) {
  const { access_token: jwtToken, client_id: apiKey } = tokenBundle;
  const scripMap = await loadScripMaster();

  // Resolve each Fyers-style symbol to { exch_seg, token }, grouped by
  // exchange (required shape for the /quote/ request body), and keep a
  // reverse lookup so we can return results keyed by our canonical symbol.
  const tokensByExchange = {};
  const tokenToOriginalSymbol = {};
  const unresolved = [];

  for (const sym of symbols) {
    const lookupKey = fyersToAngelLookupKey(sym);
    const entry = scripMap.get(lookupKey);
    if (!entry) {
      unresolved.push(sym);
      continue;
    }
    if (!tokensByExchange[entry.exch_seg]) tokensByExchange[entry.exch_seg] = [];
    tokensByExchange[entry.exch_seg].push(entry.token);
    tokenToOriginalSymbol[`${entry.exch_seg}:${entry.token}`] = sym;
  }

  if (unresolved.length > 0) {
    console.warn(
      `[angelOneAdapter] ${unresolved.length} symbol(s) could not be resolved via scrip master ` +
      `(showing up to 5): ${unresolved.slice(0, 5).join(", ")}`
    );
  }

  const result = {};
  const headers = buildHeaders(apiKey, jwtToken);

  // Angel's /quote/ endpoint takes ALL requested exchangeTokens in one
  // POST body rather than being split into our usual fixed-size batches --
  // but very large requests should still be chunked per-exchange to stay
  // well under any undocumented payload limits.
  for (const [exchSeg, tokens] of Object.entries(tokensByExchange)) {
    const CHUNK = 50;
    for (let i = 0; i < tokens.length; i += CHUNK) {
      const tokenChunk = tokens.slice(i, i + CHUNK);
      try {
        const resp = await axios.post(
          QUOTE_URL,
          { mode: "LTP", exchangeTokens: { [exchSeg]: tokenChunk } },
          { headers, timeout: 15000 }
        );

        if (!resp.data || resp.data.status !== true) {
          console.error("[angelOneAdapter] non-success response:", resp.data);
          continue;
        }

        const fetched = (resp.data.data && resp.data.data.fetched) || [];
        for (const item of fetched) {
          const originalSymbol = tokenToOriginalSymbol[`${exchSeg}:${item.symbolToken}`];
          if (originalSymbol && item.ltp !== undefined) {
            result[originalSymbol] = parseFloat(item.ltp);
          }
        }
      } catch (err) {
        console.error(
          "[angelOneAdapter] quote batch failed:",
          err.response ? err.response.data : err.message
        );
        if (err.response && (err.response.status === 401 || err.response.status === 403)) {
          throw Object.assign(new Error("Angel One session expired"), { authExpired: true });
        }
      }
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  return result;
}

module.exports = {
  brokerName: "angelone",
  sessionExpiresDaily: true,
  requiresManualTotp: true, // flag the Android app UI needs to show a TOTP field
  getLoginStart,
  completeLogin,
  getQuotes,
  fyersToAngelLookupKey,
};
