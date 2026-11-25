/**
 * The stand-in strategy, shared by the CLI stager and the Telegram bot so the
 * two can never drift into asking different questions.
 *
 * This is not the product. A real desk posts its own signals to
 * POST /api/requests; this file exists so the demo is repeatable.
 */

export const REASONS = [
  'RSI cross down on 5m',
  'take profit hit',
  'funding flipped negative',
  'support lost on 1h',
]

/** Alternates a dollar-sized buy and a base-sized sell so both paths get exercised. */
export function nextSignal(step, symbol) {
  const buy = step % 2 === 1
  const reason = REASONS[step % REASONS.length]
  return buy
    ? { symbol, side: 'BUY', quoteAmount: 50, reason }
    : { symbol, side: 'SELL', qty: 0.001, reason }
}

/** "50 USDT" or "0.001 BTC", for logs and chat. */
export function sizeLabel(body) {
  if (body.quoteAmount !== undefined) return `${body.quoteAmount} USDT`
  return `${body.qty} ${String(body.symbol).replace(/USDT$/, '')}`
}
