/**
 * COMMON BROKER ADAPTER INTERFACE
 * ================================
 * Every broker adapter (fyersAdapter.js, zerodhaAdapter.js,
 * angelOneAdapter.js) implements this same shape, so the rest of the app
 * (refresh loop, routes) never needs to know which broker it's talking to.
 *
 * module.exports = {
 *   brokerName: 'fyers' | 'zerodha' | 'angelone',
 *
 *   // Step 1 of login. Returns whatever the frontend needs to continue
 *   // the login flow.
 *   //   - Fyers / Zerodha (OAuth redirect brokers): returns { loginUrl }
 *   //     the Android app opens in a WebView; broker redirects back to
 *   //     our backend's callback route with a code.
 *   //   - Angel One (credential-based): no separate "start" step needed --
 *   //     the Android app just collects clientCode+pin+totp directly and
 *   //     calls completeLogin() below. getLoginStart() is omitted/unused.
 *   async getLoginStart(connectionParams) -> { loginUrl } | null
 *
 *   // Step 2 of login. Exchanges whatever the broker gave us (authcode,
 *   // or clientCode+pin+totp) for the actual tokens we need to fetch
 *   // quotes later. Returns the raw token bundle -- the CALLER is
 *   // responsible for encrypting before storing in broker_connections.
 *   async completeLogin(input) -> {
 *     access_token, refresh_token?, feed_token?, extra?, expires_at?
 *   }
 *
 *   // Fetches LTP (last traded price) for a batch of symbols. symbols
 *   // are in OUR canonical Fyers-style format (e.g. "NSE:RELIANCE25DECFUT")
 *   // -- each adapter is responsible for translating to its own broker's
 *   // symbol/token format internally if needed.
 *   // tokenBundle is the decrypted broker_connections row for this user.
 *   async getQuotes(symbols, tokenBundle) -> { [symbol]: ltp }
 *
 *   // Optional: true if this adapter needs a fresh login every day
 *   // (e.g. all three currently do -- Fyers/Zerodha tokens expire daily,
 *   // Angel One sessions expire at midnight).
 *   sessionExpiresDaily: boolean
 * }
 */
module.exports = {}; // documentation-only file, not imported directly
