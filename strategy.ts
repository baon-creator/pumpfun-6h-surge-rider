// Surge-rider: a selective early-momentum paper bot for agent-fun/replay/v2.
//
// Idea (written from my own analysis of the kit's dev window, not from any
// other entry): pump.fun curves move fast and fees are heavy (1.25% curve
// fees per side + 105k lamports per tx), so chasing every coin loses. This
// bot buys ONE small stake per coin, only after the curve has proved real
// demand, and exits on a fixed plan instead of hoping:
//
//   entry  - the coin is young, its real SOL reserves already clear
//            minRealSol (so the 1%-of-reserves size cap fits the stake),
//            its price is up over creation but not past maxRiseBps, and
//            the last entryWindowSlots show real inflow: >= minNetBuySol
//            net buys, >= minBuyTrades buy trades, >= minBuyers distinct
//            buyers, no single wallet over maxTopBuyerBps of the window's
//            buy SOL, and buys at least minBuySellBps of sells. Coins that
//            already ran past maxRiseBps are skipped (buying the top).
//   exits  - sell tp1Share at +tp1, sell all at +tp2; a hard stop at
//            stopBps; a trailing stop (trailBps of the peak) once the peak
//            is +trailArm or more; a stall exit (no new high for
//            stallSlots while under stallCeilingBps); a max hold.
//
// Everything is deterministic: decisions come only from the batch data and
// exact bigint ratio math. No clock, no randomness, no environment reads.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;

export interface Params {
  stakeSol: number;
  minRealSol: number;
  minRiseBps: number;
  maxRiseBps: number;
  minEntryAgeSlots: number;
  entryWindowSlots: number;
  minNetBuySol: number;
  minBuyTrades: number;
  minBuyers: number;
  maxTopBuyerBps: number;
  minBuySellBps: number;
  maxEntryAgeSlots: number;
  buySlippageBps: number;
  tp1Bps: number;
  tp1ShareBps: number;
  tp2Bps: number;
  stopBps: number;
  trailArmBps: number;
  trailBps: number;
  useTrail: boolean;
  stallSlots: number;
  useStall: boolean;
  stallCeilingBps: number;
  maxHoldSlots: number;
  // Add-on buys: while a position is winning, add up to addOns tranches of
  // addOnSol when the price is up addOnMinGainBps over entry, the curve's
  // real reserves clear addOnMinRealSol, and fresh inflow still holds.
  addOns: number;
  addOnSol: number;
  addOnMinGainBps: number;
  addOnMinRealSol: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeSol: 0.05,
  minRealSol: 1,
  minRiseBps: 10_800,
  maxRiseBps: 22_000,
  minEntryAgeSlots: 900,
  entryWindowSlots: 300,
  minNetBuySol: 0.1,
  minBuyTrades: 3,
  minBuyers: 3,
  maxTopBuyerBps: 6000,
  minBuySellBps: 15_000,
  maxEntryAgeSlots: 9000,
  buySlippageBps: 1000,
  tp1Bps: 13_000,
  tp1ShareBps: 10_000,
  tp2Bps: 20_000,
  stopBps: 9500,
  trailArmBps: 11_200,
  trailBps: 9000,
  useTrail: false,
  stallSlots: 1200,
  useStall: false,
  stallCeilingBps: 11_000,
  maxHoldSlots: 9000,
  addOns: 2,
  addOnSol: 0.03,
  addOnMinGainBps: 11_500,
  addOnMinRealSol: 3,
};

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: string;
}

interface CoinTrack {
  createdSlot: number | null;
  p0n: bigint;
  p0d: bigint;
  tape: TapeTrade[];
  decided: boolean;
}

interface HeldTrack {
  entryN: bigint;
  entryD: bigint;
  entrySlot: number;
  peakN: bigint;
  peakD: bigint;
  peakSlot: number;
  halfSold: boolean;
  sellPending: boolean;
  adds: number;
}

/** Price ratio in bps: (aN/aD) / (bN/bD) * 10000, exact bigint math. */
function ratioBps(aN: bigint, aD: bigint, bN: bigint, bD: bigint): bigint {
  if (bN === 0n || aD === 0n || bD === 0n) return 0n;
  return (aN * bD * 10_000n) / (aD * bN);
}

export function createStrategy(p: Params): Bot {
  const stakeLamports = BigInt(Math.floor(p.stakeSol * 1e9));
  const minRealSol = BigInt(Math.floor(p.minRealSol * 1e9));
  const minNetBuyLamports = BigInt(Math.floor(p.minNetBuySol * 1e9));

  const coins = new Map<string, CoinTrack>();
  const held = new Map<string, HeldTrack>();
  const gate = {
    seen: 0,
    age: 0,
    real: 0,
    rise: 0,
    net: 0,
    trades: 0,
    buyers: 0,
    top: 0,
    ratio: 0,
    cap: 0,
    cash: 0,
    buys: 0,
    sells: 0,
  };

  function priceOf(state: BotState, mint: string): { n: bigint; d: bigint } | null {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return null;
    return { n: c.virtual_quote_reserves, d: c.virtual_token_reserves };
  }

  return {
    onBatch(state: BotState, batch: Batch): (BuyInput | SellInput)[] {
      const slot = batch.slot;
      const orders: (BuyInput | SellInput)[] = [];
      const txFee = state.txFeeLamports();

      // --- fold this batch's events into the per-coin tape -----------------
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = coins.get(e.mint) ?? {
            createdSlot: e.slot,
            p0n: BigInt(e.virtual_sol_reserves),
            p0d: BigInt(e.virtual_token_reserves),
            tape: [],
            decided: false,
          };
          t.createdSlot = e.slot;
          t.p0n = BigInt(e.virtual_sol_reserves);
          t.p0d = BigInt(e.virtual_token_reserves);
          coins.set(e.mint, t);
        } else if (e.event === 'TradeEvent') {
          let t = coins.get(e.mint);
          if (!t) {
            t = {
              createdSlot: null,
              p0n: BigInt(e.virtual_sol_reserves),
              p0d: BigInt(e.virtual_token_reserves),
              tape: [],
              decided: false,
            };
            coins.set(e.mint, t);
          }
          t.tape.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: BigInt(e.sol_amount),
            user: e.user,
          });
          const cutoff = slot - p.entryWindowSlots - 100;
          let cut = 0;
          while (cut < t.tape.length && t.tape[cut]!.slot <= cutoff) cut++;
          if (cut > 0) t.tape.splice(0, cut);
        } else {
          coins.delete(e.mint);
          held.delete(e.mint);
        }
      }

      // --- sync held positions with the account ----------------------------
      // A position first shows up in the batch its buy filled in (2 slots
      // after the decision). Price it off the curve's current reserves:
      // that is the fill price, the honest entry price for the exit plan.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) held.delete(mint);
      }
      for (const [mint, pos] of state.positions) {
        if (pos.token_amount <= 0n) continue;
        if (!held.has(mint)) {
          const pr = priceOf(state, mint);
          if (!pr) continue;
          held.set(mint, {
            entryN: pr.n,
            entryD: pr.d,
            entrySlot: slot,
            peakN: pr.n,
            peakD: pr.d,
            peakSlot: slot,
            halfSold: false,
            sellPending: false,
            adds: 0,
          });
        }
      }
      for (const h of held.values()) h.sellPending = false;
      for (const pd of state.pending.values()) {
        if (pd.order.side === 'sell') {
          const h = held.get(pd.order.mint);
          if (h) h.sellPending = true;
        }
      }

      // --- exits first ------------------------------------------------------
      for (const [mint, h] of held) {
        if (h.sellPending) continue;
        const pos = state.positions.get(mint);
        if (!pos || pos.token_amount <= 0n) continue;
        const pr = priceOf(state, mint);
        if (!pr) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;

        if (ratioBps(pr.n, pr.d, h.peakN, h.peakD) > 10_000n) {
          h.peakN = pr.n;
          h.peakD = pr.d;
          h.peakSlot = slot;
        }
        const vsEntry = ratioBps(pr.n, pr.d, h.entryN, h.entryD);
        const vsPeak = ratioBps(pr.n, pr.d, h.peakN, h.peakD);

        let sellAll = false;
        let sellShareBps = 0;
        if (vsEntry >= p.tp2Bps) sellAll = true;
        else if (vsEntry <= p.stopBps) sellAll = true;
        else if (vsEntry >= p.tp1Bps && !h.halfSold) sellShareBps = p.tp1ShareBps;
        else if (
          p.useTrail &&
          ratioBps(h.peakN, h.peakD, h.entryN, h.entryD) >= p.trailArmBps &&
          vsPeak <= p.trailBps
        ) {
          sellAll = true;
        } else if (
          p.useStall &&
          vsEntry < p.stallCeilingBps &&
          slot - h.peakSlot > p.stallSlots
        ) {
          sellAll = true;
        } else if (slot - h.entrySlot > p.maxHoldSlots) {
          sellAll = true;
        }

        if (sellAll) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10_000,
          });
          gate.sells++;
          h.sellPending = true;
        } else if (sellShareBps > 0) {
          const amt =
            sellShareBps >= 10_000
              ? pos.token_amount
              : (pos.token_amount * BigInt(sellShareBps)) / 10_000n;
          if (amt > 0n) {
            orders.push({
              side: 'sell',
              mint,
              token_amount: amt,
              max_slippage_bps: 10_000,
            });
            gate.sells++;
            h.halfSold = true;
            h.sellPending = true;
          }
        }
      }

      // --- add-ons: scale into winners while inflow holds ------------------
      let addSpend = 0n;
      if (p.addOns > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
        const addOnLamports = BigInt(Math.floor(p.addOnSol * 1e9));
        const addOnMinReal = BigInt(Math.floor(p.addOnMinRealSol * 1e9));
        let freeAdd = state.freeCashLamports();
        for (const [mint, h] of held) {
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          if (h.sellPending || h.adds >= p.addOns) continue;
          const pos = state.positions.get(mint);
          if (!pos || pos.token_amount <= 0n) continue;
          const pr = priceOf(state, mint);
          const curve = state.curves.get(mint);
          if (!pr || !curve || curve.complete) continue;
          if (ratioBps(pr.n, pr.d, h.entryN, h.entryD) < p.addOnMinGainBps) continue;
          if (curve.real_quote_reserves < addOnMinReal) continue;
          const t = coins.get(mint);
          if (t) {
            let bSol = 0n;
            let sSol = 0n;
            for (const tr of t.tape) {
              if (tr.slot <= slot - p.entryWindowSlots) continue;
              if (tr.buy) bSol += tr.sol;
              else sSol += tr.sol;
            }
            if (bSol - sSol < minNetBuyLamports) continue;
          }
          const cap = state.maxBuyLamports(mint);
          const amount = cap < addOnLamports ? cap : addOnLamports;
          if (amount < 10_000_000n) continue;
          if (freeAdd < amount + txFee) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: amount,
            max_slippage_bps: p.buySlippageBps,
          });
          gate.buys++;
          h.adds++;
          freeAdd -= amount + txFee;
          addSpend += amount + txFee;
        }
      }

      // --- entries ----------------------------------------------------------
      const freeSlots =
        state.hello.caps.max_open_positions - state.committedPositionCount();
      if (freeSlots > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
        let free = state.freeCashLamports() - addSpend;
        let slotsLeft = freeSlots;
        for (const e of batch.events) {
          if (slotsLeft <= 0) break;
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
          const t = coins.get(e.mint);
          if (!t || t.decided) continue;
          gate.seen++;
          const curve = state.curves.get(e.mint);
          if (!curve || curve.complete) {
            t.decided = true;
            continue;
          }
          if (
            t.createdSlot !== null &&
            slot - t.createdSlot > p.maxEntryAgeSlots
          ) {
            t.decided = true;
            continue;
          }
          if (
            t.createdSlot !== null &&
            slot - t.createdSlot < p.minEntryAgeSlots
          ) {
            continue;
          }
          gate.age++;
          if (curve.real_quote_reserves < minRealSol) continue;
          gate.real++;
          const pr = priceOf(state, e.mint);
          if (!pr) continue;
          const vsCreate = ratioBps(pr.n, pr.d, t.p0n, t.p0d);
          if (vsCreate < p.minRiseBps || vsCreate > p.maxRiseBps) {
            if (vsCreate > p.maxRiseBps) t.decided = true;
            continue;
          }
          gate.rise++;
          let buySol = 0n;
          let sellSol = 0n;
          let buyTrades = 0;
          const buyers = new Map<string, bigint>();
          for (const tr of t.tape) {
            if (tr.slot <= slot - p.entryWindowSlots) continue;
            if (tr.buy) {
              buySol += tr.sol;
              buyTrades++;
              buyers.set(tr.user, (buyers.get(tr.user) ?? 0n) + tr.sol);
            } else {
              sellSol += tr.sol;
            }
          }
          if (buySol - sellSol < minNetBuyLamports) continue;
          gate.net++;
          if (buyTrades < p.minBuyTrades) continue;
          gate.trades++;
          if (buyers.size < p.minBuyers) continue;
          gate.buyers++;
          let topBuyer = 0n;
          for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
          if (buySol > 0n && (topBuyer * 10_000n) / buySol > p.maxTopBuyerBps) continue;
          gate.top++;
          if (sellSol > 0n && (buySol * 10_000n) / sellSol < p.minBuySellBps) continue;
          if (sellSol === 0n && buySol < minNetBuyLamports) continue;
          gate.ratio++;

          const cap = state.maxBuyLamports(e.mint);
          const amount = cap < stakeLamports ? cap : stakeLamports;
          if (amount < 10_000_000n) continue;
          gate.cap++;
          if (free < amount + txFee) continue;
          gate.cash++;

          t.decided = true;
          orders.push({
            side: 'buy',
            mint: e.mint,
            quote_lamports: amount,
            max_slippage_bps: p.buySlippageBps,
          });
          gate.buys++;
          free -= amount + txFee;
          slotsLeft--;
        }
      }

      return orders;
    },

    onDone(state: BotState) {
      console.error(
        `done: batches answered, final cash ${state.cash} lamports, ` +
          `${state.positions.size} positions left (flattened by harness)`,
      );
      console.error(`gates: ${JSON.stringify(gate)}`);
    },
  };
}
