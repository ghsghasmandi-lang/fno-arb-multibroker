/**
 * CALENDAR SPREAD arbitrage engine.
 *
 * Unlike cash-and-carry (which compares futures vs spot), a calendar
 * spread compares one futures contract against another futures contract
 * of the SAME underlying but a DIFFERENT expiry (near/next/far).
 *
 * Theory: under cost-of-carry, a longer-dated future should trade at a
 * premium over a shorter-dated one, roughly equal to the extra interest
 * cost for the additional days to expiry:
 *
 *     Fair Spread (far - near) = Near_Price * (e^(r * (t_far - t_near)/365) - 1)
 *
 * We compute the actual spread (longer leg price - shorter leg price) and
 * compare it to this fair spread:
 *
 *   - If ACTUAL spread > FAIR spread -> the longer-dated leg is relatively
 *     overpriced vs the shorter leg -> SELL the longer leg, BUY the shorter leg
 *   - If ACTUAL spread < FAIR spread -> the longer-dated leg is relatively
 *     underpriced vs the shorter leg -> BUY the longer leg, SELL the shorter leg
 *
 * This is a pure futures-vs-futures trade -- no spot/cash market leg needed,
 * and both legs are easily executable (you can always buy or sell futures).
 */

function fairSpread(shorterLegPrice, riskFreeRatePct, extraDays) {
  const r = riskFreeRatePct / 100;
  const t = extraDays / 365;
  return shorterLegPrice * (Math.exp(r * t) - 1);
}

function estimateRoundtripCost(tradeValue, costPct) {
  return tradeValue * (costPct / 100);
}

/**
 * Evaluate one calendar-spread pair (e.g. Near vs Next, Next vs Far, Near vs Far).
 *
 * legA = shorter-dated contract (e.g. "near")
 * legB = longer-dated contract (e.g. "next")
 */
function evaluateSpread({
  underlying,
  pairLabel,        // "near_next" / "next_far" / "near_far"
  legA,             // { label, symbol, price, daysToExpiry }
  legB,             // { label, symbol, price, daysToExpiry }
  lotSize,
  riskFreeRatePct,
  minProfitThreshold,
  costPct,
}) {
  const extraDays = legB.daysToExpiry - legA.daysToExpiry;
  const actualSpread = legB.price - legA.price;
  const fairSpreadVal = fairSpread(legA.price, riskFreeRatePct, extraDays);

  const deviation = actualSpread - fairSpreadVal;
  const deviationPct = legA.price ? (deviation / legA.price) * 100 : 0;

  const tradeValue = (legA.price + legB.price) * lotSize;
  const grossPnlPerLot = Math.abs(deviation) * lotSize;
  const costPerLot = estimateRoundtripCost(tradeValue, costPct);
  const netPnlPerLot = grossPnlPerLot - costPerLot;

  let signal = "NO_SIGNAL";
  let signalLabel = "Fairly priced spread";
  if (deviation > 0) {
    signal = "SELL_FAR_BUY_NEAR";
    signalLabel = `SELL ${legB.label.toUpperCase()} + BUY ${legA.label.toUpperCase()}`;
  } else if (deviation < 0) {
    signal = "BUY_FAR_SELL_NEAR";
    signalLabel = `BUY ${legB.label.toUpperCase()} + SELL ${legA.label.toUpperCase()}`;
  }

  const involvesFar = legA.label === "far" || legB.label === "far";
  const liquidityFlag = involvesFar ? "LOW_LIQUIDITY" : null;

  const isActionable = netPnlPerLot >= minProfitThreshold && signal !== "NO_SIGNAL";

  return {
    underlying,
    pair_label: pairLabel,
    leg_a_label: legA.label,
    leg_a_symbol: legA.symbol,
    leg_a_price: round2(legA.price),
    leg_a_dte: round2(legA.daysToExpiry),
    leg_b_label: legB.label,
    leg_b_symbol: legB.symbol,
    leg_b_price: round2(legB.price),
    leg_b_dte: round2(legB.daysToExpiry),
    extra_days: round2(extraDays),
    actual_spread: round2(actualSpread),
    fair_spread: round2(fairSpreadVal),
    deviation: round2(deviation),
    deviation_pct: round3(deviationPct),
    lot_size: lotSize,
    gross_pnl_per_lot: round2(grossPnlPerLot),
    estimated_cost_per_lot: round2(costPerLot),
    net_pnl_per_lot: round2(netPnlPerLot),
    signal,
    signal_label: signalLabel,
    is_actionable: isActionable,
    liquidity_flag: liquidityFlag,
  };
}

function round2(v) {
  return Math.round(v * 100) / 100;
}
function round3(v) {
  return Math.round(v * 1000) / 1000;
}

module.exports = {
  fairSpread,
  estimateRoundtripCost,
  evaluateSpread,
};
