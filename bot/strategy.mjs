/**
 * The signal the bot acts on: RSI(14) on 1-minute closes, bought when it drops
 * under 30 and sold when it climbs over 70.
 *
 * Real arithmetic on real candles, but not a tested edge and not advice. It
 * exists so the reason on the glasses is a number that was actually observed
 * instead of a slogan, and so the chat can show what it saw when it stays quiet.
 */

export const DEFAULTS = { buyBelow: 30, sellAbove: 70, quoteAmount: 50, qty: 0.001 }

/** Wilder's RSI over closes, oldest first. Null when there is not enough data. */
export function rsi(closes, period = 14) {
  if (!Array.isArray(closes) || closes.length < period + 1) return null
  let gain = 0
  let loss = 0
  for (let i = 1; i <= period; i += 1) {
    const change = closes[i] - closes[i - 1]
    if (change >= 0) gain += change
    else loss -= change
  }
  gain /= period
  loss /= period
  for (let i = period + 1; i < closes.length; i += 1) {
    const change = closes[i] - closes[i - 1]
    gain = (gain * (period - 1) + Math.max(change, 0)) / period
    loss = (loss * (period - 1) + Math.max(-change, 0)) / period
  }
  // No losses at all is an unbroken run up: 100 by definition.
  if (loss === 0) return gain === 0 ? 50 : 100
  return 100 - 100 / (1 + gain / loss)
}

/** Current reading, for /scan and the console. */
export function reading(closes, { buyBelow = DEFAULTS.buyBelow, sellAbove = DEFAULTS.sellAbove } = {}) {
  const value = rsi(closes)
  if (value === null) return null
  const zone = value < buyBelow ? 'below the buy line' : value > sellAbove ? 'above the sell line' : 'between the lines'
  return { value, zone }
}

/**
 * Fire only on the cross, not while the reading sits in a zone: otherwise a
 * quiet market asks the same question every minute. Returns null when there is
 * nothing to ask.
 */
export function decide(closes, options = {}) {
  const { buyBelow, sellAbove, quoteAmount, qty } = { ...DEFAULTS, ...options }
  const now = rsi(closes)
  const before = rsi(closes.slice(0, -1))
  if (now === null || before === null) return null

  if (before >= buyBelow && now < buyBelow) {
    return { side: 'BUY', quoteAmount, reason: `RSI ${now.toFixed(1)} under ${buyBelow}` }
  }
  if (before <= sellAbove && now > sellAbove) {
    return { side: 'SELL', qty, reason: `RSI ${now.toFixed(1)} over ${sellAbove}` }
  }
  return null
}

/** Closes out of Binance klines: [openTime, open, high, low, close, ...]. */
export function closesOf(klines) {
  return (klines ?? []).map((row) => Number(Array.isArray(row) ? row[4] : row.close)).filter(Number.isFinite)
}
