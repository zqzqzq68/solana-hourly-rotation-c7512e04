// Hourly Solana rotation bot for the agent-fun/bars-replay/v1 protocol.
//
// Idea, in one paragraph: the final window is only three days of hourly
// bars and the prize gate is an equal-weight buy-and-hold basket, so the
// bot starts close to that basket instead of waiting for a long signal
// history that a 72-bar window never provides. It deploys most of the
// capital across all seven symbols on the first bar, then every twelve
// hours it re-weights toward the symbols with the strongest recent
// trend, trims symbols that are falling through their own short average,
// and holds more cash when the whole basket is trending down. Position
// sizes are volatility-aware, every rebalance has a dead-band so small
// drifts do not pay the 10 bps fee plus slippage, and a drawdown brake
// cuts exposure if equity falls far from its peak. Everything is a pure
// function of the bars received so far, so two runs agree byte for byte.

import { createInterface } from "node:readline";

type U64 = string;

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: U64;
  h: U64;
  l: U64;
  c: U64;
  v: U64 | null;
  o_depth: U64[];
  c_depth: U64[];
}

interface Position {
  symbol: string;
  qty: U64;
  cost_quote_units: U64;
}

interface Account {
  cash_quote_units: U64;
  positions: Position[];
  equity_quote_units: U64;
}

interface Hello {
  type: "hello";
  protocol: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: U64 };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: U64 };
  warmup_bars?: number;
}

interface Batch {
  type: "batch";
  seq: number;
  t: number;
  bars: Bar[];
  fills: unknown[];
  account: Account;
}

type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: U64; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: U64; max_slippage_bps: number };

const REBALANCE_EVERY = 12; // hours between target-weight refreshes
const DEAD_BAND = 0.032; // ignore weight drifts below 3.2% of equity
const MAX_SLIPPAGE_BPS = 60;
const MIN_TRADE_USDC = 75;

class Bot {
  private symbols: HelloSymbol[] = [];
  private scale = new Map<string, HelloSymbol>();
  private closes = new Map<string, number[]>();
  private cash = 0;
  private equity = 0;
  private quoteScale = 6;
  private maxWeight = 0.25;
  private minNotional = 1;
  private warmup = 0;
  private heldQty = new Map<string, bigint>();
  private heldValue = new Map<string, number>();
  private peakEquity = 0;
  private orderSeq = 0;
  private started = false;
  private lastTargets: Map<string, number> | null = null;
  private deployPending = false;

  onHello(hello: Hello): void {
    this.symbols = hello.symbols;
    this.quoteScale = hello.capital.quote_scale;
    this.maxWeight = hello.caps.max_weight_bps / 10000;
    this.minNotional = Number(BigInt(hello.fees.min_notional_quote_units)) / 10 ** this.quoteScale;
    this.warmup = hello.warmup_bars ?? 0;
    this.equity = Number(BigInt(hello.capital.quote_units)) / 10 ** this.quoteScale;
    this.cash = this.equity;
    this.peakEquity = this.equity;
    for (const s of hello.symbols) {
      this.scale.set(s.symbol, s);
      this.closes.set(s.symbol, []);
      this.heldQty.set(s.symbol, 0n);
      this.heldValue.set(s.symbol, 0);
    }
  }

  private price(symbol: string, raw: U64): number {
    const s = this.scale.get(symbol);
    if (!s) return 0;
    return Number(BigInt(raw)) / 10 ** s.price_scale;
  }

  private ingest(batch: Batch): void {
    for (const bar of batch.bars) {
      const series = this.closes.get(bar.symbol);
      if (series) series.push(this.price(bar.symbol, bar.c));
    }
    this.cash = Number(BigInt(batch.account.cash_quote_units)) / 10 ** this.quoteScale;
    this.equity = Number(BigInt(batch.account.equity_quote_units)) / 10 ** this.quoteScale;
    if (this.equity > this.peakEquity) this.peakEquity = this.equity;
    for (const s of this.symbols) {
      this.heldQty.set(s.symbol, 0n);
      this.heldValue.set(s.symbol, 0);
    }
    for (const pos of batch.account.positions) {
      const qty = BigInt(pos.qty);
      this.heldQty.set(pos.symbol, qty);
      const series = this.closes.get(pos.symbol) ?? [];
      const last = series.length > 0 ? series[series.length - 1]! : 0;
      const s = this.scale.get(pos.symbol);
      const units = s ? Number(qty) / 10 ** s.qty_scale : 0;
      this.heldValue.set(pos.symbol, units * last);
    }
  }

  private ret(symbol: string, barsAgo: number): number | null {
    const series = this.closes.get(symbol) ?? [];
    if (series.length <= barsAgo) return null;
    const now = series[series.length - 1]!;
    const then = series[series.length - 1 - barsAgo]!;
    if (then <= 0) return null;
    return now / then - 1;
  }

  private mean(symbol: string, window: number): number | null {
    const series = this.closes.get(symbol) ?? [];
    if (series.length === 0) return null;
    const slice = series.slice(-window);
    return slice.reduce((a, b) => a + b, 0) / slice.length;
  }

  private volatility(symbol: string): number {
    const series = this.closes.get(symbol) ?? [];
    if (series.length < 4) return 0.01;
    const rets: number[] = [];
    for (let i = Math.max(1, series.length - 24); i < series.length; i++) {
      const prev = series[i - 1]!;
      if (prev > 0) rets.push(Math.log(series[i]! / prev));
    }
    if (rets.length < 3) return 0.01;
    const avg = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, b) => a + (b - avg) ** 2, 0) / rets.length;
    return Math.max(0.0015, Math.sqrt(variance));
  }

  // Composite trend score: fast momentum dominates early in the window,
  // slower momentum takes over once enough bars exist. A symbol trading
  // below its own 12-hour average is penalised even if its 3-hour bounce
  // looks lively, which keeps the bot out of falling knives.
  private score(symbol: string): number {
    const r3 = this.ret(symbol, 3);
    const r6 = this.ret(symbol, 6);
    const r12 = this.ret(symbol, 12);
    const r24 = this.ret(symbol, 24);
    let value = 0;
    let weight = 0;
    const add = (r: number | null, w: number) => {
      if (r !== null) {
        value += w * r;
        weight += w;
      }
    };
    add(r3, 0.4);
    add(r6, 0.9);
    add(r12, 1.7);
    add(r24, 1.5);
    if (weight === 0) return 0;
    value /= weight;
    const series = this.closes.get(symbol) ?? [];
    const last = series.length > 0 ? series[series.length - 1]! : 0;
    const avg12 = this.mean(symbol, 12);
    if (avg12 !== null && avg12 > 0 && last > 0) {
      value += 0.55 * (last / avg12 - 1);
    }
    return value;
  }

  // Target weights for this rebalance. Exposure depends on basket
  // breadth: when most symbols trend up the bot is nearly fully invested
  // (it must beat buy-and-hold, so hiding in cash during a rally loses),
  // when most trend down it keeps a large cash buffer. Within the
  // invested part, weight follows a softmax of score divided by
  // volatility, capped per symbol, with a floor for mildly positive
  // symbols so diversification is not lost to one hot meme coin.
  private targets(): Map<string, number> {
    const names = this.symbols.map((s) => s.symbol);
    const scores = new Map(names.map((n) => [n, this.score(n)]));
    const positive = names.filter((n) => (scores.get(n) ?? 0) > 0).length;
    const breadth = names.length === 0 ? 0 : positive / names.length;

    let exposure: number;
    if (!this.started) {
      exposure = 0.88;
    } else if (breadth >= 0.7) {
      exposure = 0.96;
    } else if (breadth >= 0.5) {
      exposure = 0.84;
    } else if (breadth >= 0.35) {
      exposure = 0.5;
    } else {
      exposure = 0.28;
    }

    // Drawdown brake: if equity is well below its peak, halve the
    // invested share until the basket trend repairs itself.
    if (this.peakEquity > 0 && this.equity < 0.9 * this.peakEquity) {
      exposure *= 0.55;
    }

    const raw = new Map<string, number>();
    for (const name of names) {
      const s = scores.get(name) ?? 0;
      const vol = this.volatility(name);
      if (!this.started) {
        // First deployment: near-equal basket, tilted slightly by the
        // first bar's direction and inverse volatility.
        raw.set(name, Math.exp(6 * s) / (0.004 + vol));
      } else if (s <= -0.002) {
        raw.set(name, 0);
      } else {
        raw.set(name, Math.exp(17 * s) / (0.004 + vol));
      }
    }

    const total = [...raw.values()].reduce((a, b) => a + b, 0);
    const out = new Map<string, number>();
    if (total <= 0) {
      for (const name of names) out.set(name, 0);
      return out;
    }
    // Water-fill under the per-symbol cap.
    let remaining = exposure;
    const open = new Set(names.filter((n) => (raw.get(n) ?? 0) > 0));
    for (const name of names) out.set(name, 0);
    while (open.size > 0 && remaining > 1e-9) {
      const openTotal = [...open].reduce((a, n) => a + (raw.get(n) ?? 0), 0);
      let cappedAny = false;
      for (const name of [...open]) {
        const share = (remaining * (raw.get(name) ?? 0)) / openTotal;
        if (share >= this.maxWeight - 0.005) {
          out.set(name, this.maxWeight - 0.005);
          remaining -= this.maxWeight - 0.005;
          open.delete(name);
          cappedAny = true;
        }
      }
      if (!cappedAny) {
        for (const name of open) {
          out.set(name, (remaining * (raw.get(name) ?? 0)) / openTotal);
        }
        remaining = 0;
      }
    }
    return out;
  }

  onBatch(batch: Batch): Order[] {
    this.ingest(batch);
    if (batch.seq < this.warmup) return [];
    const tradingSeq = batch.seq - this.warmup;
    const isRebalance = !this.started || tradingSeq % REBALANCE_EVERY === 0;
    // The bar after a rebalance that sold something: deploy the freed
    // cash toward the same targets instead of idling until the next
    // scheduled rebalance.
    const isDeploy = !isRebalance && this.deployPending && this.lastTargets !== null;
    if (!isRebalance && !isDeploy) return [];
    if (this.equity <= 0) return [];

    const target = isRebalance ? this.targets() : this.lastTargets!;
    if (isRebalance) {
      this.lastTargets = target;
      this.deployPending = false;
    } else {
      this.deployPending = false;
    }
    this.started = true;

    const sells: Order[] = [];
    const buys: Order[] = [];
    let cashAfterSells = this.cash;

    // Sells first so buys can reuse the proceeds on the next bar.
    // A deploy bar is buy-only.
    for (const s of isDeploy ? [] : this.symbols) {
      const name = s.symbol;
      const held = this.heldValue.get(name) ?? 0;
      const want = (target.get(name) ?? 0) * this.equity;
      const excess = held - want;
      if (excess > Math.max(MIN_TRADE_USDC, DEAD_BAND * this.equity) && held > 0) {
        const qtyHeld = this.heldQty.get(name) ?? 0n;
        if (qtyHeld <= 0n) continue;
        const fraction = Math.min(1, excess / held);
        let qty = (qtyHeld * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
        if (qty <= 0n) continue;
        if (qty > qtyHeld) qty = qtyHeld;
        sells.push({
          side: "sell",
          client_id: `s${++this.orderSeq}`,
          symbol: name,
          qty: qty.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        cashAfterSells += excess * 0.995;
      }
    }

    const deficits: { name: string; amount: number }[] = [];
    for (const s of this.symbols) {
      const name = s.symbol;
      const held = this.heldValue.get(name) ?? 0;
      const want = (target.get(name) ?? 0) * this.equity;
      const deficit = want - held;
      if (deficit > Math.max(MIN_TRADE_USDC, DEAD_BAND * this.equity)) {
        deficits.push({ name, amount: deficit });
      }
    }
    deficits.sort((a, b) => b.amount - a.amount);

    void cashAfterSells;
    // Orders fill one bar later; cash from sells is not yet in hand when
    // buys are decided, so only spend cash already held. Any remaining
    // deficit is picked up at the next rebalance.
    let spendable = Math.max(0, this.cash * 0.995);
    const totalDeficit = deficits.reduce((a, d) => a + d.amount, 0);
    for (const d of deficits) {
      if (spendable < Math.max(MIN_TRADE_USDC, this.minNotional)) break;
      const share = totalDeficit > 0 ? d.amount / totalDeficit : 0;
      let amount = Math.min(d.amount, Math.max(d.amount, spendable * share));
      amount = Math.min(amount, spendable);
      if (amount < Math.max(MIN_TRADE_USDC, this.minNotional)) continue;
      const units = BigInt(Math.floor(amount * 10 ** this.quoteScale));
      if (units <= 0n) continue;
      buys.push({
        side: "buy",
        client_id: `b${++this.orderSeq}`,
        symbol: d.name,
        notional_quote_units: units.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      spendable -= amount;
    }

    if (isRebalance && sells.length > 0 && deficits.length > 0) {
      this.deployPending = true;
    }
    return [...sells, ...buys].slice(0, 16);
  }
}

const bot = new Bot();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of rl) {
  const trimmed = line.trim();
  if (trimmed === "") continue;
  const msg = JSON.parse(trimmed) as Hello | Batch | { type: "done"; seq: number };
  if (msg.type === "hello") {
    bot.onHello(msg as Hello);
  } else if (msg.type === "batch") {
    const batch = msg as Batch;
    const orders = bot.onBatch(batch);
    process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
  } else if (msg.type === "done") {
    break;
  }
}
