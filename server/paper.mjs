/**
 * Paper venue: the same surface as BinanceTestnet, filled on this machine.
 *
 * Binance's testnet is regularly unreachable from a home connection, and a demo
 * where the confirm button answers with a timeout teaches the audience nothing.
 * This venue prices off a fixed, deterministic series so every run looks the
 * same, and every fill carries `simulated: true` so the receipt can say out
 * loud that no exchange ever saw the order.
 *
 * It is selected with VENUE=paper and nothing else changes: same queue, same
 * approval, same receipts, same Telegram messages.
 */
const MINUTE = 60_000
const STEP = 1e-5

export class PaperError extends Error {
  constructor(message, code = 'BAD_ORDER') {
    super(message)
    this.name = 'PaperError'
    this.code = code
  }
}

/** Floor to a step without floating point dust (0.000019999 -> 0.00001). */
function floorToStep(value, step) {
  // toFixed kills the 0.0008300000000000001 that a bare multiply leaves behind,
  // which would otherwise land in the receipt the wearer reads.
  return Number((Math.floor(value / step + 1e-9) * step).toFixed(8))
}

export class PaperVenue {
  #base
  #fills = new Map()
  #nextId = 1
  #cash
  #baseQty

  constructor({ symbol = 'BTCUSDT', base = 59_040, cash = 10_000, baseQty = 1 } = {}) {
    this.symbol = symbol
    this.#base = base
    this.#cash = cash
    this.#baseQty = baseQty
  }

  get venue() {
    return 'paper'
  }

  /** Shown on the request page, so the wearer knows what they are approving. */
  get exchangeLabel() {
    // Short enough not to be clipped beside "APPROVAL ·" at 288px wide.
    return 'PAPER · SIM'
  }

  /**
   * A price that is a pure function of the clock: three out-of-phase waves, so
   * the series wanders enough for a 1m RSI to cross 30 and 70 during a demo.
   */
  #priceAt(ms) {
    const m = ms / MINUTE
    const wave = 0.011 * Math.sin(m / 9.5) + 0.006 * Math.sin(m / 3.1) + 0.0025 * Math.sin(m / 1.3)
    return this.#base * (1 + wave)
  }

  #pair() {
    return this.symbol.replace(/USDT$/, '')
  }

  async balances() {
    return [
      { asset: 'USDT', free: this.#cash, locked: 0 },
      { asset: this.#pair(), free: this.#baseQty, locked: 0 },
    ]
  }

  async position() {
    return null
  }

  async price() {
    return this.#priceAt(Date.now())
  }

  /** Candles oldest first, in the exchange's row layout: [openTime, o, h, l, c, v]. */
  async klines(_symbol, { interval = '1m', limit = 100 } = {}) {
    if (interval !== '1m') throw new PaperError(`paper venue only has 1m candles, not ${interval}`, 'BAD_INTERVAL')
    const nowMinute = Math.floor(Date.now() / MINUTE) * MINUTE
    const rows = []
    for (let i = limit - 1; i >= 0; i -= 1) {
      const openTime = nowMinute - i * MINUTE
      const open = this.#priceAt(openTime)
      const close = this.#priceAt(openTime + MINUTE - 1)
      // Sample inside the minute, so high and low bracket both ends.
      let high = Math.max(open, close)
      let low = Math.min(open, close)
      for (let q = 1; q < 4; q += 1) {
        const sample = this.#priceAt(openTime + (q * MINUTE) / 4)
        high = Math.max(high, sample)
        low = Math.min(low, sample)
      }
      rows.push([
        openTime,
        open.toFixed(2),
        high.toFixed(2),
        low.toFixed(2),
        close.toFixed(2),
        '1.00000000',
        openTime + MINUTE - 1,
        '59040.00',
        1,
        '0.50000000',
        '29520.00',
        '0',
      ])
    }
    return rows
  }

  async marketOrder({ symbol, side, qty, quoteAmount }) {
    const price = this.#priceAt(Date.now())
    const baseQty =
      side === 'BUY' ? floorToStep(Number(quoteAmount) / price, STEP) : floorToStep(Number(qty), STEP)
    if (!(baseQty > 0)) throw new PaperError('quantity rounds to zero at the 0.00001 step')

    const quoteQty = baseQty * price
    if (side === 'BUY' && quoteQty > this.#cash) {
      throw new PaperError(`paper account holds ${this.#cash.toFixed(2)} USDT, order needs ${quoteQty.toFixed(2)}`)
    }
    if (side === 'SELL' && baseQty > this.#baseQty) {
      throw new PaperError(`paper account holds ${this.#baseQty.toFixed(5)} ${this.#pair()}`)
    }

    this.#cash += side === 'BUY' ? -quoteQty : quoteQty
    this.#baseQty += side === 'BUY' ? baseQty : -baseQty

    const fill = {
      orderId: String(this.#nextId++),
      symbol,
      side,
      executedQty: baseQty,
      quoteQty: Math.round(quoteQty * 100) / 100,
      avgPrice: price,
      status: 'FILLED',
      at: Date.now(),
      simulated: true,
    }
    this.#fills.set(fill.orderId, fill)
    return fill
  }

  async orderStatus(symbol, orderId) {
    const fill = this.#fills.get(String(orderId))
    if (!fill) throw new PaperError(`no simulated order ${orderId}`, 'NO_ORDER')
    return { ...fill, symbol: fill.symbol || symbol, simulated: true }
  }
}
