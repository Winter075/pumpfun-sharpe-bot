// SteadyScalp: many small, short round trips instead of one moonshot.
//
// The bot watches each bonding curve's own trade tape. A curve is bought when it is past its
// launch chaos, has real SOL behind it, and shows a quiet but persistent stream of small buys
// from several wallets. A position is exited on a small take-profit, a tighter stop, a fading
// tape or a short time limit. A pacing rule opens extra tiny round trips so that the run covers
// at least twenty different coins. Nothing here reads a clock, the environment or randomness.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const CURVE_FEE_BPS = 125n; // 95 protocol + 30 creator

interface Settings {
  /** First buy size, in lamports. */
  stake: bigint;
  /** Minimum real SOL reserve a curve must have (lamports). */
  minReal: bigint;
  maxReal: bigint;
  /** Age window since CreateEvent (slots). */
  minAge: number;
  maxAge: number;
  /** Lookback for the flow test, in slots. */
  window: number;
  /** Minimum net buy flow and distinct buyers in the lookback. */
  minFlow: bigint;
  minBuyers: number;
  /** Maximum share of the flow contributed by one wallet (bps). */
  maxWalletShareBps: number;
  /** Recent sells may not exceed this share of recent buys (bps). */
  maxSellBps: number;
  /** Exit bands around cost, in basis points. */
  takeBps: number;
  stopBps: number;
  trailBps: number;
  /** Oldest position before a time exit, in slots. */
  maxHold: number;
  buySlip: number;
  /** Number of coins the pacing rule aims to close. */
  coinTarget: number;
  /** Slots of block time over which that target is paced. */
  paceSecs: number;
}

const S: Settings = {
  stake: 12_000_000n,
  minReal: 1_500_000_000n,
  maxReal: 60_000_000_000n,
  minAge: 30,
  maxAge: 900,
  window: 18,
  minFlow: 300_000_000n,
  minBuyers: 3,
  maxWalletShareBps: 8000,
  maxSellBps: 4000,
  takeBps: 700,
  stopBps: 400,
  trailBps: 500,
  maxHold: 110,
  buySlip: 1500,
  coinTarget: 24,
  paceSecs: 21_600,
};

interface Tick {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: string;
  price: number;
}

interface Flow {
  net: bigint;
  buys: bigint;
  sells: bigint;
  buyers: number;
  top: bigint;
  start: number;
  last: number;
  high: number;
}

interface Coin {
  created: number | null;
  ticks: Tick[];
  closes: number;
  cooldownUntil: number;
  done: boolean;
}

interface Held {
  opened: number;
  cost: bigint;
  peak: bigint;
  probe: boolean;
}

function closeValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_FEE_BPS) / 10_000n;
}

function netFlow(ticks: Tick[], now: number, window: number): Flow {
  const from = now - window;
  let net = 0n;
  let buys = 0n;
  let sells = 0n;
  let start = 0;
  let last = 0;
  let high = 0;
  const users = new Set<string>();
  const byUser = new Map<string, bigint>();
  for (let i = ticks.length - 1; i >= 0; i--) {
    const t = ticks[i]!;
    if (t.slot <= from) break;
    if (start === 0) start = t.price;
    if (t.buy) {
      net += t.sol;
      buys += t.sol;
      users.add(t.user);
      byUser.set(t.user, (byUser.get(t.user) ?? 0n) + t.sol);
    } else {
      net -= t.sol;
      sells += t.sol;
    }
    if (t.price > high) high = t.price;
    last = t.price;
  }
  let top = 0n;
  for (const v of byUser.values()) if (v > top) top = v;
  return { net, buys, sells, buyers: users.size, top, start, last, high };
}

export function createStrategy(): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const closed = new Set<Pubkey>();
  const seenBuy = new Set<Pubkey>();
  const pendingSell = new Set<Pubkey>();
  let firstTime: number | null = null;
  let nowTime = 0;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: null, ticks: [], closes: 0, cooldownUntil: -1e12, done: false };
      coins.set(mint, c);
    }
    return c;
  };

  const busy = (state: BotState, mint: Pubkey): boolean => {
    if (pendingSell.has(mint)) return true;
    for (const p of state.pending.values()) if (p.order.mint === mint) return true;
    return false;
  };

  const why: Record<string, number> = {};
  const bump = (key: string): void => { why[key] = (why[key] ?? 0) + 1; };

  return {
    onDone(): void {},
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) continue;
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') seenBuy.add(f.mint);
        if (f.side === 'sell' && seenBuy.has(f.mint)) closed.add(f.mint);
        if (f.side === 'buy') {
          const h = held.get(f.mint);
          if (h !== undefined) h.cost += BigInt(f.quote_lamports) + BigInt(f.tx_fee_lamports);
        }
      }
      for (const id of [...pendingSell]) {
        let still = false;
        for (const p of state.pending.values()) if (p.order.client_id === id) still = true;
        if (!still) pendingSell.delete(id);
      }

      const touched = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (e.block_time > nowTime) nowTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          coinOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          c.ticks.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: BigInt(e.sol_amount),
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(BigInt(e.virtual_token_reserves) || 1n),
          });
          touched.add(e.mint);
          while (c.ticks.length > 0 && c.ticks[0]!.slot <= state.slot - S.window - 10) c.ticks.shift();
        } else {
          coinOf(e.mint).done = true;
        }
      }

      const marks = new Map<Pubkey, { vq: bigint; vt: bigint; rq: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, {
          vq: BigInt(m.virtual_quote_reserves),
          vt: BigInt(m.virtual_token_reserves),
          rq: BigInt(m.real_quote_reserves),
        });
      }

      // Close positions first: a fixed profit band, a tighter stop, a trailing stop and a deadline.
      for (const [mint, h] of held) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!busy(state, mint)) held.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk?.vq ?? curve.virtual_quote_reserves;
        const vt = mk?.vt ?? curve.virtual_token_reserves;
        const value = closeValue(pos.token_amount, vq, vt) - tx;
        if (value > h.peak) h.peak = value;
        let exit = false;
        if (h.cost > 0n) {
          if (value * 10_000n >= h.cost * BigInt(10_000 + S.takeBps)) exit = true;
          if (value * 10_000n <= h.cost * BigInt(10_000 - S.stopBps)) exit = true;
          if (h.peak * 10_000n >= h.cost * BigInt(10_000 + S.takeBps / 2) && value * 10_000n <= h.peak * BigInt(10_000 - S.trailBps)) exit = true;
        }
        if (state.slot - h.opened >= S.maxHold) exit = true;
        const tape = coins.get(mint);
        if (!h.probe && tape !== undefined && netFlow(tape.ticks, state.slot, S.window).net < -S.minFlow) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        pendingSell.add(mint);
        if (tape !== undefined) tape.cooldownUntil = state.slot + 20;
      }

      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();

      // Small, steady entries on coins with broad, persistent demand.
      for (const mint of touched) {
        if (orders.length >= cap || open >= state.hello.caps.max_open_positions) break;
        const c = coins.get(mint)!;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || c.done) continue;
        if (state.positions.has(mint) || held.has(mint) || busy(state, mint)) { bump('busy'); continue; }
        if (state.slot < c.cooldownUntil) { bump('cooldown'); continue; }
        if (c.created === null) { bump('nocreate'); continue; }
        const age = state.slot - c.created;
        if (age < S.minAge || age > S.maxAge) { bump('age'); continue; }
        const rq = marks.get(mint)?.rq ?? curve.real_quote_reserves;
        if (rq < S.minReal || rq > S.maxReal) { bump('reserve'); continue; }
        const f = netFlow(c.ticks, state.slot, S.window);
        if (f.net < S.minFlow || f.buyers < S.minBuyers) { bump('flow'); continue; }
        if (f.buys > 0n && f.sells * 10_000n > f.buys * BigInt(S.maxSellBps)) { bump('sells'); continue; }
        if (f.top * 10_000n > f.buys * BigInt(S.maxWalletShareBps)) { bump('whale'); continue; }
        if (f.start <= 0 || f.high <= 0) { bump('noprice'); continue; }
        const rise = f.last / f.start;
        if (rise < 1.03 || rise > 1.8 || f.last < f.high * 0.9) { bump('rise'); continue; }
        const maxBuy = state.maxBuyLamports(mint);
        let amount = S.stake < maxBuy ? S.stake : maxBuy;
        if (amount < 10_000_000n) continue; // guardrail: round trips of at least 0.01 SOL
        if (free < amount + tx) amount = free - tx;
        if (amount < 10_000_000n) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: S.buySlip });
        held.set(mint, { opened: state.slot, cost: BigInt(amount) + tx, peak: 0n, probe: false });
        free -= amount + tx;
        open += 1;
      }

      // Pacing: when the run is behind its coin target, use a tiny round trip on a liquid coin.
      const pace = firstTime === null ? 0 : Math.min(1, Math.max(0, (nowTime - firstTime) / S.paceSecs));
      if (closed.size < Math.ceil(S.coinTarget * pace) && open < state.hello.caps.max_open_positions) {
        let probes = 0;
        for (const mint of touched) {
          if (orders.length >= cap || open >= state.hello.caps.max_open_positions || probes >= 2) break;
          const c = coins.get(mint)!;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete || c.done) continue;
          if (state.positions.has(mint) || held.has(mint) || busy(state, mint)) continue;
          if (closed.has(mint)) continue;
          const rq = marks.get(mint)?.rq ?? curve.real_quote_reserves;
          if (rq < S.minReal * 2n) continue;
          if (free < S.stake + tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: S.stake, max_slippage_bps: S.buySlip });
          held.set(mint, { opened: state.slot, cost: S.stake + tx, peak: 0n, probe: true });
          free -= S.stake + tx;
          open += 1;
          probes += 1;
        }
      }
      return orders;
    },
  };
}
