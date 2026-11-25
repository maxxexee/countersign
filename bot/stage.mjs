/**
 * Stand-in strategy. On a real desk this is your bot; here it is a small loop
 * that asks the queue for permission on a fixed cadence so the demo is
 * repeatable. Nothing in this file is part of the product.
 *
 *   node bot/stage.mjs            ask now, then every 90s
 *   node bot/stage.mjs --once     ask once and exit
 */
import { loadEnv } from '../server/binance.mjs'
import { nextSignal, sizeLabel } from './signal.mjs'

const env = { ...loadEnv(), ...process.env }
const port = Number(env.PORT ?? 8787)
const token = env.API_TOKEN ?? ''
const symbol = (env.SYMBOL ?? 'BTCUSDT').toUpperCase()
const INTERVAL_MS = 90_000

if (!token) {
  console.error('API_TOKEN missing in .env')
  process.exit(1)
}

let step = 0

async function call(path, body) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8_000),
  })
  const json = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(json.message ?? `HTTP ${response.status}`)
  return json
}

async function stageOne() {
  step += 1
  const body = nextSignal(step, symbol)
  const { request } = await call('/api/requests', body)
  console.log(
    `asked: ${request.side} ${sizeLabel(body)} ${symbol} (${request.reason})  id ${request.id.slice(0, 8)}`,
  )
}

async function run() {
  const once = process.argv.includes('--once')
  await stageOne().catch((error) => console.error(`stage failed: ${error.message}`))
  if (once) return
  setInterval(() => {
    void stageOne().catch((error) => console.error(`stage failed: ${error.message}`))
  }, INTERVAL_MS)
  console.log(`next request every ${INTERVAL_MS / 1000}s. Ctrl+C to stop.`)
}

void run()
