/**
 * Loads Fyers symbol master files for multiple segments (Stock F&O,
 * MCX Commodity, NSE Currency Derivatives) and extracts FUTURES contracts,
 * grouping each underlying into near/next/far month contracts.
 *
 * SCHEMA CONFIRMED on real Fyers data (verified 2026-06-22 via
 * inspectSymbolMaster.js against each live symbol master):
 *   - Instrument type field is "exInstType" (NOT "exSeries" -- exSeries is
 *     always "XX" for futures and does not distinguish contract type).
 *   - NSE_FO: exInstType = 11 -> index futures (BANKNIFTY, NIFTY)
 *             exInstType = 13 -> stock futures (RELIANCE, TCS)
 *   - MCX_COM: exInstType = 11 -> commodity futures (e.g. MCXBULLDEX, GOLDM)
 *   - NSE_CD:  exInstType = 16 -> currency futures (e.g. EURINR)
 *   Note MCX_COM reuses the number "11" that NSE_FO uses for index futures --
 *   each segment's symbol master file has its own independent numbering, so
 *   this is correct and not a conflict (the SEGMENTS table below keys
 *   instType sets per-segment, not globally).
 *
 * As an extra safety net beyond the confirmed instType values, contracts are
 * also matched by a name-pattern fallback (symbol ending in "FUT", and not
 * ending in "CE"/"PE") -- this means new/renamed underlyings or any
 * not-yet-seen instType value still get picked up automatically. If a
 * segment ever comes back empty, run `npm run inspect:commodity` or
 * `npm run inspect:currency` (see inspectSymbolMaster.js) to re-check the
 * live field values.
 */
const axios = require("axios");

const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

const INST_TYPE_FIELDS = ["exInstType", "instType", "instrument_type"];
const UNDERLYING_FIELDS = ["underSym", "underlyingSymbol", "exSymName", "underlying_symbol"];
const EXPIRY_FIELDS = ["expiryDate", "symbolExpiryDate", "expiry"];
const LOT_SIZE_FIELDS = ["minLotSize", "lot_size", "lotSize"];

// One entry per segment we pull futures from. Add/remove segments here.
const SEGMENTS = {
  STOCK: {
    label: "Stock Futures",
    url: "https://public.fyers.in/sym_details/NSE_FO_sym_master.json",
    // Confirmed via live data: 13 = stock futures (FUTSTK equivalent).
    futureInstTypes: new Set(["13", "FUTSTK", "FUT"]),
  },
  COMMODITY: {
    label: "MCX Commodity Futures",
    url: "https://public.fyers.in/sym_details/MCX_COM_sym_master.json",
    // Confirmed via live data (2026-06-22): exInstType = 11 for MCX futures
    // (e.g. MCXBULLDEX26JUNFUT). Note this is the SAME numeric value NSE_FO
    // uses for index futures -- each segment's file has its own independent
    // numbering, so this is correct and not a conflict.
    futureInstTypes: new Set(["11", "13", "20", "FUTCOM", "FUT"]),
  },
  CURRENCY: {
    label: "Currency Futures",
    url: "https://public.fyers.in/sym_details/NSE_CD_sym_master.json",
    // Confirmed via live data (2026-06-22): exInstType = 16 for NSE currency
    // futures (e.g. EURINR26JUNFUT).
    futureInstTypes: new Set(["16", "13", "10", "FUTCUR", "FUT"]),
  },
};

let _cache = {}; // segmentKey -> { data, fetchedAt }

function getField(info, candidates, fallback = null) {
  for (const field of candidates) {
    if (info[field] !== undefined && info[field] !== null && info[field] !== "") {
      return info[field];
    }
  }
  return fallback;
}

// Fallback futures detector used when a segment's exInstType values are
// unconfirmed: most Fyers futures symbols end like "...25DECFUT" or contain
// "FUT" right before the end, and are NOT options (no "CE"/"PE" suffix).
function looksLikeFuturesSymbol(symKey) {
  const s = symKey.toUpperCase();
  if (s.endsWith("CE") || s.endsWith("PE")) return false;
  return s.endsWith("FUT");
}

async function fetchRawMaster(segmentKey) {
  const seg = SEGMENTS[segmentKey];
  const now = Date.now();
  const cached = _cache[segmentKey];
  if (cached && cached.data && now - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.data;
  }
  const resp = await axios.get(seg.url, { timeout: 30000 });
  _cache[segmentKey] = { data: resp.data, fetchedAt: now };
  return resp.data;
}

/**
 * Extracts and groups futures for one segment into near/next/far per underlying.
 */
async function getFuturesGroupedForSegment(segmentKey) {
  const seg = SEGMENTS[segmentKey];
  if (!seg) throw new Error(`Unknown segment: ${segmentKey}`);

  let raw;
  try {
    raw = await fetchRawMaster(segmentKey);
  } catch (e) {
    console.error(`[symbolMaster] failed to fetch ${segmentKey} symbol master:`, e.message);
    return {};
  }

  const byUnderlying = {};

  for (const [symKey, info] of Object.entries(raw)) {
    if (typeof info !== "object" || info === null) continue;

    const instType = getField(info, INST_TYPE_FIELDS);
    const instTypeMatches =
      instType !== null && seg.futureInstTypes.has(String(instType).toUpperCase());

    if (!instTypeMatches && !looksLikeFuturesSymbol(symKey)) {
      continue;
    }

    let underlying = getField(info, UNDERLYING_FIELDS);
    if (!underlying) {
      const desc = info.symbolDesc || info.description || "";
      underlying = desc.split(" ")[0] || null;
    }

    const expiryEpoch = getField(info, EXPIRY_FIELDS);
    const lotSize = getField(info, LOT_SIZE_FIELDS, 1);

    if (!underlying || !expiryEpoch) continue;

    if (!byUnderlying[underlying]) byUnderlying[underlying] = [];
    byUnderlying[underlying].push({
      symbol: symKey,
      expiry: parseInt(expiryEpoch, 10),
      lotSize: parseInt(lotSize, 10) || 1,
    });
  }

  const grouped = {};
  for (const [underlying, contracts] of Object.entries(byUnderlying)) {
    contracts.sort((a, b) => a.expiry - b.expiry);
    const top3 = contracts.slice(0, 3);
    const entry = { near: null, next: null, far: null };
    const labels = ["near", "next", "far"];
    top3.forEach((c, i) => {
      entry[labels[i]] = c;
    });
    grouped[underlying] = entry;
  }

  return grouped;
}

// Back-compat wrapper -- old call sites that only knew about stock futures.
async function getStockFuturesGrouped() {
  return getFuturesGroupedForSegment("STOCK");
}

/**
 * Fetches futures for ALL configured segments at once.
 * Returns { STOCK: {grouped}, COMMODITY: {grouped}, CURRENCY: {grouped} }
 */
async function getAllSegmentsGrouped() {
  const segmentKeys = Object.keys(SEGMENTS);
  const results = await Promise.all(
    segmentKeys.map((key) => getFuturesGroupedForSegment(key))
  );
  const out = {};
  segmentKeys.forEach((key, i) => {
    out[key] = results[i];
  });
  return out;
}

function getSegmentLabel(segmentKey) {
  return SEGMENTS[segmentKey] ? SEGMENTS[segmentKey].label : segmentKey;
}

function getSpotSymbol(underlying) {
  return `NSE:${underlying}-EQ`;
}

function daysToExpiry(expiryEpoch) {
  const now = Date.now() / 1000;
  return Math.max((expiryEpoch - now) / 86400, 0);
}

module.exports = {
  SEGMENTS,
  getStockFuturesGrouped,
  getFuturesGroupedForSegment,
  getAllSegmentsGrouped,
  getSegmentLabel,
  getSpotSymbol,
  daysToExpiry,
};
