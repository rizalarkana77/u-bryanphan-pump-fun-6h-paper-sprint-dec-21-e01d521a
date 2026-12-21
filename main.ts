// Second-Wind Ladder v1 — pump.fun 6h paper sprint (Dec 21).
// Different idea from a momentum sniper: wait for a coin that already
// proved demand, pulled back from its peak, then shows a second wind
// of broad buying. Buy the recovery, not the first vertical candle.
// Holding 10 SOL cash scores zero, so stakes stay tiny and exits fast.
// Paper money only; no real funds, wallets, or keys are ever touched.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;

type Print = { slot: number; buy: bigint; sell: bigint; user: string };

const tapes = new Map<string, Print[]>();
const bornAt = new Map<string, number>();
const openedAt = new Map<string, number>();
const lastExitAt = new Map<string, number>();
// Peak price proxy per mint: virtual_quote / virtual_token, scaled 1e9.
const peakPrice = new Map<string, bigint>();
const peakRatio = new Map<string, bigint>();
const banked = new Set<string>();
const completed = new Set<string>();
let originSlot = -1;

function priceOf(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }) {
  if (curve.virtual_token_reserves === 0n) return 0n;
  return (curve.virtual_quote_reserves * 1_000_000_000n) / curve.virtual_token_reserves;
}

// Flow over the last `span` slots, with breadth and whale checks.
function flow(mint: string, now: number, span: number) {
  let buy = 0n;
  let sell = 0n;
  let buys = 0;
  let biggest = 0n;
  const users = new Set<string>();
  for (const p of tapes.get(mint) ?? []) {
    if (now - p.slot > span) continue;
    if (p.buy > 0n) {
      buy += p.buy;
      buys++;
      users.add(p.user);
      if (p.buy > biggest) biggest = p.buy;
    } else {
      sell += p.sell;
    }
  }
  return { buy, sell, net: buy - sell, buys, users: users.size, biggest };
}

await runBot({
  onBatch(state, batch) {
    if (originSlot < 0) originSlot = batch.slot;
    const elapsed = batch.slot - originSlot;

    for (const event of batch.events) {
      if (event.event === 'CreateEvent') bornAt.set(event.mint, event.slot);
      if (event.event === 'TradeEvent') {
        const tape = tapes.get(event.mint) ?? [];
        tape.push({
          slot: event.slot,
          buy: event.is_buy ? BigInt(event.quote_amount) : 0n,
          sell: event.is_buy ? 0n : BigInt(event.quote_amount),
          user: event.user,
        });
        while (tape.length && batch.slot - tape[0].slot > 320) tape.shift();
        tapes.set(event.mint, tape);
      }
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'sell') {
        completed.add(fill.mint);
        lastExitAt.set(fill.mint, batch.slot);
      }
    }
    // Track every curve's peak so pullbacks can be measured honestly.
    for (const [mint, curve] of state.curves) {
      const price = priceOf(curve);
      if (price > (peakPrice.get(mint) ?? 0n)) peakPrice.set(mint, price);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const fee = state.txFeeLamports();

    // --- Exits first. ---
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      // A drained curve can report zero token reserves; dividing by it
      // would throw and lose the whole batch, exits included.
      if (!curve || curve.complete || pos.cost_lamports === 0n
        || curve.virtual_token_reserves === 0n) continue;
      const value = (pos.token_amount * curve.virtual_quote_reserves)
        / curve.virtual_token_reserves;
      const ratio = (value * 10000n) / pos.cost_lamports; // 10000 = breakeven
      if (ratio > (peakRatio.get(mint) ?? 0n)) peakRatio.set(mint, ratio);
      const peak = peakRatio.get(mint) ?? 0n;
      const age = batch.slot - (openedAt.get(mint) ?? batch.slot);
      const recent = flow(mint, batch.slot, 40);

      let sellBps = 0n;
      if (elapsed > 51800) sellBps = 10000n; // flatten before the bell
      else if (ratio >= 15500n) sellBps = 10000n; // +55%: second wind paid, leave
      else if (!banked.has(mint) && ratio >= 13000n) {
        sellBps = 5000n; // +30%: bank half, free-ride the rest
        banked.add(mint);
      } else if (ratio <= 9000n) sellBps = 10000n; // -10% hard stop
      else if (peak >= 12000n && ratio * 100n <= peak * 90n) sellBps = 10000n; // trail
      else if (age > 900) sellBps = 10000n; // time stop
      else if (age > 300 && ratio < 10300n && recent.net <= 0n) sellBps = 10000n; // stale
      else if (recent.net < -(SOL * 2n) / 5n && ratio < 11200n) sellBps = 10000n; // dump

      if (sellBps > 0n) {
        const amount = sellBps >= 10000n
          ? pos.token_amount
          : (pos.token_amount * sellBps) / 10000n;
        if (amount > 0n) {
          orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 10000 });
        }
      }
    }

    // --- Entries: pullback + second wind, best recovery first. ---
    let free = state.freeCashLamports();
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (elapsed <= 49500 && slots > 0) {
      const candidates: { mint: string; score: bigint; stake: bigint }[] = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint)) continue;
        const created = bornAt.get(mint) ?? curve.created_slot;
        if (created === null || created === undefined) continue;
        const age = batch.slot - created;
        if (age < 300 || age > 20000) continue; // needs a history, not a fossil
        if (batch.slot - (lastExitAt.get(mint) ?? -100000) < 900) continue; // no revenge
        // Depth to exit into, but not a coin that already graduated in size.
        if (curve.real_quote_reserves < 12n * SOL) continue;
        if (curve.real_quote_reserves > 90n * SOL) continue;

        // Pullback gate: price must sit 18%–45% under its observed peak.
        const price = priceOf(curve);
        const peak = peakPrice.get(mint) ?? 0n;
        if (peak === 0n || price === 0n) continue;
        const underBps = ((peak - price) * 10000n) / peak;
        if (underBps < 1800n || underBps > 4500n) continue;

        // Second wind: broad, positive, but not a fresh vertical chase.
        const wind = flow(mint, batch.slot, 40);
        const backdrop = flow(mint, batch.slot, 200);
        if (wind.net < SOL / 2n) continue; // >= 0.5 SOL net recovery flow
        if (wind.net > 4n * SOL) continue; // too hot: that is chasing again
        if (backdrop.net < SOL) continue; // coin proved real demand earlier
        if (wind.buys < 7 || wind.users < 5) continue; // breadth
        if (wind.biggest * 5n > wind.buy * 2n) continue; // no whale > 40%
        if (wind.buy < wind.sell * 2n) continue; // buyers clearly in control
        if (backdrop.sell > backdrop.buy) continue; // backdrop not distribution

        // Stake ladder by recovery strength; ceiling 0.16 SOL.
        let stake = (SOL * 6n) / 100n;
        if (wind.net >= 2n * SOL && underBps >= 2500n) stake = (SOL * 16n) / 100n;
        else if (wind.net >= SOL) stake = (SOL * 11n) / 100n;
        const maxBuy = state.maxBuyLamports(mint);
        if (stake > maxBuy) stake = maxBuy;
        if (stake < SOL / 30n) continue;
        candidates.push({ mint, score: wind.net + underBps * 100000n, stake });
      }
      candidates.sort((a, b) => (a.score < b.score ? 1
        : a.score > b.score ? -1
        : a.mint < b.mint ? -1 : 1));

      for (const c of candidates) {
        if (orders.length >= cap || slots <= 0) break;
        if (state.cash < 8n * SOL && c.stake > SOL / 12n) c.stake = SOL / 12n;
        if (free < c.stake + fee) continue;
        orders.push({
          side: 'buy', mint: c.mint,
          quote_lamports: c.stake, max_slippage_bps: 1500,
        });
        openedAt.set(c.mint, batch.slot);
        peakRatio.delete(c.mint);
        banked.delete(c.mint);
        free -= c.stake + fee;
        slots--;
      }
    }

    // --- Late dust probe: if the strict ladder never fired, one 0.01 SOL
    // buy on the deepest curve keeps activity registered at trivial risk.
    if (elapsed > 43000 && elapsed <= 49500 && completed.size < 12
      && orders.length < cap && slots > 0) {
      let best: string | null = null;
      let bestReserves = 0n;
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || completed.has(mint)) continue;
        if (curve.real_quote_reserves > bestReserves
          && state.maxBuyLamports(mint) >= SOL / 100n) {
          best = mint;
          bestReserves = curve.real_quote_reserves;
        }
      }
      if (best && free > SOL / 100n + fee) {
        orders.push({
          side: 'buy', mint: best,
          quote_lamports: SOL / 100n, max_slippage_bps: 10000,
        });
        openedAt.set(best, batch.slot);
      }
    }

    return orders;
  },
});
