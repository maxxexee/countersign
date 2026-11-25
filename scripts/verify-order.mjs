/**
 * One real testnet order, to prove the signing path and the venue are correct.
 * Testnet only: the client refuses any other host.
 */
import { BinanceTestnet, loadEnv } from '../server/binance.mjs'

const env = { ...loadEnv(), ...process.env }
const venue = process.argv[2] ?? env.VENUE ?? 'spot'
const symbol = (env.SYMBOL ?? 'BTCUSDT').toUpperCase()

const client = new BinanceTestnet({ venue, key: env.BINANCE_KEY, secret: env.BINANCE_SECRET })

const show = (label, balances) =>
  console.log(`${label}: ${balances.slice(0, 4).map((b) => `${b.asset} ${b.free}`).join(' | ') || 'empty'}`)

try {
  show('before', await client.balances())
  const fill = await client.marketOrder({ symbol, side: 'BUY', quoteAmount: 20 })
  console.log(`fill: ${fill.side} ${fill.executedQty} ${symbol} at ${fill.avgPrice.toFixed(2)} (order ${fill.orderId}, ${fill.status})`)
  show('after ', await client.balances())
} catch (error) {
  console.error(`failed: ${error.code} ${error.message}`)
  process.exit(1)
}
