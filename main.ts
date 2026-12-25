import { runBars } from "./vendor/makefun-bars.ts";

/**
 * Minimal deterministic trading bot implementing the strategy described in the bounty spec.
 * The bot maintains its own internal state across batches (closes, meta, pending, etc.)
 * and decides on orders according to the entry/exit rules.
 */

// ---------- Internal bookkeeping ----------
type Meta = {
  entrySeq: number;
  entryPrice: number;
  peak: number;
  kind: string;
};

const closes: Map<string, number[]> = new Map(); // symbol -> array of close prices (as numbers)
const meta: Map<string, Meta> = new Map(); // held positions (symbol -> meta)
const pending: Set<string> = new Set(); // symbols with a pending order
const pendingKind: Map<string, string> = new Map(); // pending symbol -> entry kind
let filledCount = 0;
let lastProbe = -Infinity;
let probes = 0;
let leaderDone = false;

// ---------- Helper functions ----------
function getCloses(sym: string): number[] {
  return closes.get(sym) ?? [];
}
function pushClose(sym: string, priceStr: string) {
  const price = Number(priceStr);
  if (!closes.has(sym)) closes.set(sym, []);
  closes.get(sym)!.push(price);
}
function lastClose(sym: string): number | null {
  const arr = getCloses(sym);
  return arr.length ? arr[arr.length - 1] : null;
}
/**
 * Return (last / last-n-1) - 1, i.e. n‑bar return as a decimal, or null if insufficient data.
 */
function ret(sym: string, n: number): number | null {
  const arr = getCloses(sym);
  if (arr.length < n + 2) return null;
  const last = arr[arr.length - 1];
  const prev = arr[arr.length - n - 2];
  return last / prev - 1;
}
/** RSI over the last 7 *price* changes, expressed 0‑100, null if not enough data. */
function rsi7(sym: string): number | null {
  const arr = getCloses(sym);
  if (arr.length < 8) return null; // need 7 changes => 8 closes
  let gain = 0,
    loss = 0;
  for (let i = arr.length - 7; i < arr.length; i++) {
    const change = arr[i] / arr[i - 1] - 1;
    if (change > 0) gain += change;
    else loss -= change; // loss is positive
  }
  const avgGain = gain / 7;
  const avgLoss = loss / 7;
  if (avgLoss === 0) return 100;
  if (avgGain === 0) return 0;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}
/** Return the median n‑bar return across symbols that have a defined value. */
function medRet(symList: string[], n: number): number | null {
  const vals: number[] = [];
  for (const s of symList) {
    const r = ret(s, n);
    if (r !== null) vals.push(r);
  }
  return vals.length ? median(vals) : null;
}
/** Count of symbols with positive n‑bar return. */
function countPosRet(symList: string[], n: number): number {
  let cnt = 0;
  for (const s of symList) {
    const r = ret(s, n);
    if (r !== null && r > 0) cnt++;
  }
  return cnt;
}
/** Compute breadth = number of symbols with positive 12‑bar return. */
function breadth(symList: string[]): number {
  return countPosRet(symList, 12);
}
/** Compute PnL for a held position. */
function pnl(sym: string): number | null {
  const close = lastClose(sym);
  const m = meta.get(sym);
  if (close === null || !m) return null;
  return close / m.entryPrice - 1;
}
/** Update peak price for a held position. */
function updatePeak(sym: string) {
  const close = lastClose(sym);
  const m = meta.get(sym);
  if (close !== null && m && close > m.peak) m.peak = close;
}
/** Helper to create a buy order input. */
function makeBuy(sym: string, notional: bigint): any {
  return { side: "buy", symbol: sym, notional_quote_units: notional, max_slippage_bps: 300 };
}
/** Helper to create a sell order input. */
function makeSell(sym: string, qty: bigint): any {
  return { side: "sell", symbol: sym, qty, max_slippage_bps: 300 };
}
/** Compute notional for a given kind (bps) respecting equity, cash and weight limits. */
function computeNotional(state: any, sym: string, bps: number): bigint {
  const equity = BigInt(state.equity);
  const cash = BigInt(state.cash);
  const weightRoom = BigInt(state.weightRoom(sym));
  const notionalFromEquity = (equity * BigInt(bps)) / 10000n;
  const notionalFromWeight = (weightRoom * 99n) / 100n; // 99%
  const notionalFromCash = (cash * 98n) / 100n; // 98%
  let notional = notionalFromEquity;
  if (notionalFromWeight < notional) notional = notionalFromWeight;
  if (notionalFromCash < notional) notional = notionalFromCash;
  return notional;
}

// ---------- Bot definition ----------
const bot = {
  async onBatch(state: any, batch: any) {
    // If the competition is still warming up, do nothing.
    if (state.warmingUp) return [];

    const seq: number = batch.seq;
    const t = seq - state.warmupBars; // elapsed bars since warmup
    const symbols = ["FARTCOIN", "JITOSOL", "POPCAT", "RAY", "SOL", "WETH", "WIF"];

    // Record closes for each bar.
    for (const bar of batch.bars) {
      pushClose(bar.symbol, bar.c);
    }

    // Process fills from previous orders.
    for (const fill of batch.fills) {
      const sym = fill.symbol;
      // Clear pending regardless of outcome.
      pending.delete(sym);
      pendingKind.delete(sym);

      if (fill.status !== "filled") continue; // rejected or other – just clear pending.

      const priceNum = Number(BigInt(fill.price)); // price given as integer string.
      if (fill.side === "buy") {
        const kind = pendingKind.get(sym) ?? "washout"; // fallback if missing (should not happen)
        meta.set(sym, {
          entrySeq: seq,
          entryPrice: priceNum,
          peak: priceNum,
          kind,
        });
        filledCount++;
      } else if (fill.side === "sell") {
        meta.delete(sym);
        filledCount++;
      }
    }

    // Update peaks for held positions.
    for (const s of meta.keys()) updatePeak(s);

    const orders: any[] = [];

    // ---------- EXIT LOGIC ----------
    for (const [sym, m] of meta.entries()) {
      if (pending.has(sym)) continue; // already have an order pending for this symbol.
      const close = lastClose(sym);
      if (close === null) continue;
      const currentPnl = close / m.entryPrice - 1;
      const peakRet = m.peak / m.entryPrice - 1;
      const age = seq - m.entrySeq;

      const probeCond = currentPnl >= 0.02 || currentPnl <= -0.02 || age >= 18;
      const leaderCond =
        currentPnl >= 0.09 ||
        currentPnl <= -0.05 ||
        (ret(sym, 6) !== null && ret(sym, 6)! < -0.01 && currentPnl > 0) ||
        (peakRet >= 0.04 && close <= m.peak * 0.975) ||
        age >= 36;
      const washoutCond =
        currentPnl >= 0.05 ||
        currentPnl <= -0.05 ||
        (rsi7(sym) ?? 0) >= 76 ||
        (peakRet >= 0.03 && close <= m.peak * 0.982) ||
        age >= 30;
      const trendCond =
        currentPnl >= 0.07 ||
        currentPnl <= -0.04 ||
        (rsi7(sym) ?? 0) >= 78 ||
        (peakRet >= 0.035 && close <= m.peak * 0.98) ||
        age >= 30;

      // Determine which exit condition applies (priority order as listed).
      // Exit rules are kind-specific: each sleeve uses only its own thresholds.
      let exit = false;
      if (m.kind === "probe") exit = probeCond;
      else if (m.kind === "leader") exit = leaderCond;
      else if (m.kind === "trend") exit = trendCond;
      else exit = washoutCond;

      if (exit) {
        // Create a sell order for the full quantity held.
        const position = state.positions?.get?.(sym) ?? state.positions?.[sym];
        if (position && position.qty) {
          orders.push(makeSell(sym, BigInt(position.qty)));
          pending.add(sym);
          // Remember that we sold this position (no further action needed here).
        }
      }
    }

    // ---------- ENTRY LOGIC ----------
    // Helper to check whether we have any open or pending positions.
    const hasOpenOrPending = meta.size > 0 || pending.size > 0;

    // 1. Leader basket (once).
    if (!leaderDone && t >= 6 && t <= 18 && !hasOpenOrPending) {
      const medRet6 = medRet(symbols, 6);
      const cntRet6Pos = countPosRet(symbols, 6);
      if (medRet6 !== null && medRet6 > 0 && cntRet6Pos >= 4) {
        // Rank symbols by ret(6) descending, tie‑break alphabetically.
        const ranked = symbols
          .map((s) => ({ s, r: ret(s, 6) ?? -Infinity }))
          .filter((x) => x.r !== -Infinity)
          .sort((a, b) => b.r - a.r || a.s.localeCompare(b.s))
          .slice(0, 4);
        for (const { s } of ranked) {
          const notional = computeNotional(state, s, 2400);
          if (notional >= 2000000n) {
            orders.push(makeBuy(s, notional));
            pending.add(s);
            pendingKind.set(s, "leader");
          }
        }
        leaderDone = true;
      }
    }
    if (t > 18) leaderDone = true; // ensure we never try again after window.

    // If we just sent leader orders, skip other entry categories for this batch.
    const sentLeader = orders.some((o) => pendingKind.get(o.symbol) === "leader");

    // Helper to count how many new buy orders we have already added this batch (excluding leader).
    const buysAdded = () => orders.filter((o) => o.side === "buy").length;

    if (!sentLeader) {
      // 2. Washout entry (up to 3 per batch, but we limit to 1 for simplicity).
      const washoutCandidates = symbols.filter((s) => {
        const r24 = ret(s, 24);
        const rsi = rsi7(s);
        return r24 !== null && r24 <= -0.05 && rsi !== null && rsi <= 48;
      });
      if (washoutCandidates.length && buysAdded() < 3) {
        const sorted = washoutCandidates
          .map((s) => ({ s, r: ret(s, 24)! }))
          .sort((a, b) => a.r - b.r) // most negative first
          .slice(0, 1);
        for (const { s } of sorted) {
          const notional = computeNotional(state, s, 2400);
          if (notional >= 2000000n) {
            orders.push(makeBuy(s, notional));
            pending.add(s);
            pendingKind.set(s, "washout");
          }
        }
      }

      // 3. Rebound entry (up to 1).
      const reboundCandidates = symbols.filter((s) => {
        const r24 = ret(s, 24);
        const r3 = ret(s, 3);
        const rsi = rsi7(s);
        return (
          r24 !== null && r24 <= -0.07 && r3 !== null && r3 > 0 && rsi !== null && rsi >= 40 && rsi <= 62
        );
      });
      if (reboundCandidates.length && buysAdded() < 3) {
        const sorted = reboundCandidates
          .map((s) => ({ s, r: ret(s, 24)! }))
          .sort((a, b) => a.r - b.r)
          .slice(0, 1);
        for (const { s } of sorted) {
          const notional = computeNotional(state, s, 2200);
          if (notional >= 2000000n) {
            orders.push(makeBuy(s, notional));
            pending.add(s);
            pendingKind.set(s, "rebound");
          }
        }
      }

      // 4. Trend entry (up to 1).
      const trendCandidates = symbols.filter((s) => {
        const br = breadth(symbols) >= 4;
        const r12 = ret(s, 12);
        const r6 = ret(s, 6);
        const rsi = rsi7(s);
        return (
          br &&
          r12 !== null && r12 >= 0.025 &&
          r6 !== null && r6 > 0 &&
          rsi !== null && rsi >= 55 && rsi <= 70
        );
      });
      if (trendCandidates.length && buysAdded() < 3) {
        const sorted = trendCandidates
          .map((s) => ({ s, r: ret(s, 12)! }))
          .sort((a, b) => b.r - a.r || a.s.localeCompare(b.s))
          .slice(0, 1);
        for (const { s } of sorted) {
          const notional = computeNotional(state, s, 1800);
          if (notional >= 2000000n) {
            orders.push(makeBuy(s, notional));
            pending.add(s);
            pendingKind.set(s, "trend");
          }
        }
      }
    }

    // 5. Probe entry (once per batch, after other entries have been considered).
    const hasOpenOrPendingAfter = meta.size > 0 || pending.size > 0;
    const probeOpen = Array.from(pendingKind.values()).some((k) => k === "probe");
    if (
      t >= 36 &&
      filledCount < 8 &&
      !probeOpen &&
      seq - lastProbe >= 4 &&
      probes < 6 &&
      !hasOpenOrPendingAfter
    ) {
      // Choose highest ret6, fallback to SOL.
      let candidate = "SOL";
      let best = -Infinity;
      for (const s of symbols) {
        const r6 = ret(s, 6);
        if (r6 !== null && r6 > best) {
          best = r6;
          candidate = s;
        }
      }
      const notional = computeNotional(state, candidate, 500);
      if (notional >= 2000000n) {
        orders.push(makeBuy(candidate, notional));
        pending.add(candidate);
        pendingKind.set(candidate, "probe");
        lastProbe = seq;
        probes++;
      }
    }

    return orders;
  },
};

async function main() {
  try {
    await runBars(bot);
  } catch (err) {
    console.error("Bot error:", err);
    process.exit(1);
  }
}

void main();
