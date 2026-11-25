/**
 * What the wearer is actually holding, from balances plus a last price.
 *
 * Spot has no position object, so this is the closest honest equivalent: the
 * base asset's free balance and what it is worth right now. Pure, so the maths
 * is testable without an exchange.
 */
export function holdingsFor({ balances, symbol, price }) {
  const asset = String(symbol ?? '').replace(/USDT$/, '')
  if (!asset) return null

  const free = (balances ?? []).find((row) => row.asset === asset)?.free ?? 0
  const qty = Number(free)
  const last = Number(price)

  return {
    asset,
    qty: Number.isFinite(qty) ? qty : 0,
    price: Number.isFinite(last) ? last : 0,
    // Unknown price means unknown value: report 0 rather than inventing one.
    notional: Number.isFinite(qty) && Number.isFinite(last) && last > 0 ? qty * last : 0,
  }
}
