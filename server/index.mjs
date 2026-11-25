/**
 * Countersign backend: the only process that holds the exchange key.
 *
 * The glasses get a bearer token and nothing else. Every order has to pass
 * through the queue, so an id that has already been answered cannot be
 * answered twice. Account reads are cached because the app polls every 2s.
 */
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BinanceTestnet, loadEnv } from './binance.mjs'
import { PaperVenue } from './paper.mjs'
import { ApprovalQueue, EXECUTING, FAILED, QueueError } from './queue.mjs'
import { holdingsFor } from './holdings.mjs'

const env = { ...loadEnv(), ...process.env }

const config = {
  port: Number(env.PORT ?? 8787),
  host: env.HOST ?? '127.0.0.1',
  apiToken: env.API_TOKEN ?? '',
  venue: (env.VENUE ?? 'spot').toLowerCase(),
  symbol: (env.SYMBOL ?? 'BTCUSDT').toUpperCase(),
  maxNotional: Number(env.MAX_NOTIONAL ?? 500),
  corsOrigins: (env.CORS_ORIGINS ?? 'http://localhost:5173,http://127.0.0.1:5173')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
}

if (!config.apiToken || config.apiToken === 'REPLACE_ME') {
  console.error('API_TOKEN is missing. Run: openssl rand -hex 16, then put it in .env')
  process.exit(1)
}

const ACCOUNT_CACHE_MS = 5_000
const MAX_BODY_BYTES = 4_096
/** Kept beside the code, ignored by git. An override helps tests and CI. */
const STATE_FILE = env.QUEUE_STATE_FILE ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'var', 'queue.json')
const MAX_KEPT = 200

let client = null
if (config.venue === 'paper') {
  // No key, no network: a venue for showing the flow when the exchange cannot
  // be reached. Every fill it returns is marked simulated.
  client = new PaperVenue({ symbol: config.symbol, base: Number(env.PAPER_BASE) || undefined })
  console.log('paper venue: fills are simulated and never reach an exchange')
} else {
  try {
    client = new BinanceTestnet({ venue: config.venue, key: env.BINANCE_KEY, secret: env.BINANCE_SECRET })
  } catch (error) {
    console.error(`exchange not configured: ${error.message}`)
  }
}

const queue = new ApprovalQueue({ maxNotional: config.maxNotional, onChange: () => saveState() })
const cache = { at: 0, value: null, error: null }

/**
 * Write the queue to disk after every transition. Small and infrequent, so the
 * cost of sync I/O is paid only when something actually changed, and a rename
 * keeps the file whole if the process dies mid-write.
 */
function saveState() {
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true })
    const temporary = `${STATE_FILE}.tmp`
    writeFileSync(temporary, JSON.stringify({ version: 1, items: queue.serialize() }))
    renameSync(temporary, STATE_FILE)
  } catch (error) {
    console.error(`queue state not saved: ${error.message}`)
  }
}

/**
 * Bring back what survived the last run. An order that was mid-flight when the
 * process died becomes FAILED, never pending: it may or may not have reached
 * the exchange, so it must not be offered for a second approval.
 */
function loadState() {
  if (!existsSync(STATE_FILE)) return
  let parsed
  try {
    parsed = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  } catch (error) {
    console.error(`queue state unreadable, starting empty: ${error.message}`)
    return
  }
  const items = Array.isArray(parsed?.items) ? parsed.items : []
  for (const item of items) {
    if (item?.status === EXECUTING) {
      item.status = FAILED
      item.error = 'interrupted by restart'
    }
  }
  const restored = queue.restore(items.slice(-MAX_KEPT))
  const pending = queue.pending().length
  console.log(`restored ${restored} requests from ${STATE_FILE} (${pending} still pending)`)
}

class HttpError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

function requireClient() {
  if (!client) throw new HttpError(503, 'NOT_CONFIGURED', 'exchange keys are not configured')
}

/** Reads the exchange and installs the result. Never throws: failures land in cache.error. */
async function readAccount() {
  try {
    const [balances, position, price] = await Promise.all([
      client.balances(),
      client.position(config.symbol),
      // A missing price must not cost us the balances, so it degrades to 0.
      client.price(config.symbol).catch(() => 0),
    ])
    const holdings = holdingsFor({ balances, symbol: config.symbol, price })
    cache.value = { connected: true, balances, position, holdings }
    cache.at = Date.now()
    cache.error = null
  } catch (error) {
    cache.error = error.message
    // A later attempt must not be blocked by a five-second-old failure.
    cache.at = Date.now()
  }
}

let accountReading = null
function refreshAccount() {
  accountReading ??= readAccount().finally(() => {
    accountReading = null
  })
  return accountReading
}

/**
 * Account snapshot from cache. When the exchange is slow or unreachable the last
 * good read is served at once and the refresh happens behind it, so a two-second
 * poll can never wait five seconds and be mistaken for the backend being down.
 */
async function snapshot() {
  if (!client) {
    return { connected: false, balances: [], position: null, holdings: null, error: 'exchange not configured' }
  }
  if (cache.value && Date.now() - cache.at < ACCOUNT_CACHE_MS) {
    return { ...cache.value, error: cache.error }
  }
  if (cache.value) {
    void refreshAccount()
    return { ...cache.value, error: cache.error }
  }
  await refreshAccount()
  return {
    ...(cache.value ?? { connected: false, balances: [], position: null, holdings: null }),
    error: cache.error,
  }
}

/** One order at a time. Two taps must never race into the exchange. */
let chain = Promise.resolve()
const serial = (work) => {
  const run = chain.then(work, work)
  chain = run.catch(() => {})
  return run
}

async function approve(id) {
  const item = queue.claim(id)
  try {
    const fill = await client.marketOrder({
      symbol: item.symbol,
      side: item.side,
      qty: item.qty ?? undefined,
      quoteAmount: item.quoteAmount ?? undefined,
    })
    const request = queue.resolve(id, { fill })
    cache.at = 0
    return { request, fill }
  } catch (error) {
    queue.resolve(id, { error: error.message })
    throw new HttpError(502, 'ORDER_FAILED', error.message)
  }
}

/** Last hour of closes for the sparkline. Cheap to serve, slow to change. */
const spark = { at: 0, value: [] }
let sparkReading = null
function readSpark() {
  sparkReading ??= (async () => {
    try {
      const rows = await client.klines(config.symbol, { interval: '1m', limit: 60 })
      spark.value = rows.map((row) => Number(row[4])).filter(Number.isFinite)
      spark.at = Date.now()
    } catch {
      // Keep the last picture rather than blanking the chart on one bad read.
    }
  })().finally(() => {
    sparkReading = null
  })
  return sparkReading
}

async function sparkline() {
  if (!client) return spark.value
  if (spark.value.length && Date.now() - spark.at < 60_000) return spark.value
  if (spark.value.length) {
    void readSpark()
    return spark.value
  }
  await readSpark()
  return spark.value
}

/**
 * How the rule itself has been calling it: for the last few signals, did price
 * move the way the signal said five minutes later? Counted from the queue's own
 * history and public candles, so it is the rule's record, not the account's.
 */
const record = { at: 0, value: { right: 0, total: 0 } }
const RECORD_MINUTES = 5
const RECORD_SIGNALS = 8

async function signalRecord() {
  if (Date.now() - record.at < 60_000) return record.value
  if (!client) return record.value
  // Same rule as the account: a known record is served from memory while it is
  // recounted, so a slow candle read never turns into a slow poll.
  if (record.at) {
    void recountSignals()
    return record.value
  }
  await recountSignals()
  return record.value
}

let recordReading = null
function recountSignals() {
  recordReading ??= countSignals().finally(() => {
    recordReading = null
  })
  return recordReading
}

async function countSignals() {
  const settledBefore = Date.now() - RECORD_MINUTES * 60_000
  const signals = queue
    .recent(24)
    .filter((item) => item.stagedAt && item.stagedAt <= settledBefore)
    .slice(0, RECORD_SIGNALS)
  if (!signals.length) {
    record.at = Date.now()
    record.value = { right: 0, total: 0 }
    return record.value
  }
  try {
    const rows = await client.klines(config.symbol, { interval: '1m', limit: 200 })
    const closes = new Map(rows.map((row) => [Number(row[0]), Number(row[4])]))
    const priceAt = (at) => closes.get(Math.floor(at / 60_000) * 60_000)
    let right = 0
    let total = 0
    for (const signal of signals) {
      const entry = priceAt(signal.stagedAt)
      const exit = priceAt(signal.stagedAt + RECORD_MINUTES * 60_000)
      if (!Number.isFinite(entry) || !Number.isFinite(exit)) continue
      total += 1
      if (signal.side === 'BUY' ? exit > entry : exit < entry) right += 1
    }
    record.value = { right, total }
    record.at = Date.now()
  } catch {
    // A bad candle read keeps the last record rather than claiming zero.
  }
  return record.value
}

const routes = {
  'GET /api/state': async () => {
    const account = await snapshot()
    return {
      venue: config.venue,
      simulated: config.venue === 'paper',
      label: client ? client.exchangeLabel : 'NOT CONFIGURED',
      symbol: config.symbol,
      ...account,
      spark: await sparkline(),
      record: await signalRecord(),
      pending: queue.pending(),
      recent: queue.recent(),
      counts: queue.counts(),
      meta: { fetchedAt: Date.now() },
    }
  },
  'GET /api/requests': async () => ({ pending: queue.pending(), recent: queue.recent() }),
  // Candles for the bot's strategy. Public exchange data, one network path.
  'GET /api/candles': async (_body, url) => {
    requireClient()
    const symbol = (url.searchParams.get('symbol') ?? config.symbol).toUpperCase()
    const interval = url.searchParams.get('interval') ?? '1m'
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 60) || 60, 20), 500)
    return { symbol, interval, klines: await client.klines(symbol, { interval, limit }) }
  },
  // The exchange's own record of an order, for anyone checking a receipt.
  'GET /api/order': async (_body, url) => {
    requireClient()
    const orderId = String(url.searchParams.get('id') ?? '')
    if (!/^\d{1,20}$/.test(orderId)) {
      throw new HttpError(400, 'BAD_ORDER_ID', 'id must be the numeric order id')
    }
    const symbol = (url.searchParams.get('symbol') ?? config.symbol).toUpperCase()
    return { order: await client.orderStatus(symbol, orderId) }
  },
  'POST /api/requests': async (body) => {
    const request = queue.stage(body)
    return { request }
  },
  'POST /api/approve': async (body) => serial(() => approve(String(body.id ?? ''))),
  'POST /api/decline': async (body) => ({ request: queue.decline(String(body.id ?? '')) }),
  'POST /api/reset': async () => {
    queue.reset()
    return { ok: true }
  },
}

function corsHeaders(origin) {
  if (!origin || !config.corsOrigins.includes(origin)) return {}
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Max-Age': '600',
  }
}

function authorised(header) {
  const given = String(header ?? '').replace(/^Bearer /, '')
  return given.length === config.apiToken.length && given === config.apiToken
}

async function readBody(request) {
  let raw = ''
  for await (const chunk of request) {
    raw += chunk
    if (raw.length > MAX_BODY_BYTES) throw new HttpError(413, 'BODY_TOO_LARGE', 'Body too large')
  }
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw new HttpError(400, 'BAD_JSON', 'Body must be JSON')
  }
}

function send(response, status, payload, headers) {
  response.writeHead(status, { 'Content-Type': 'application/json', ...headers })
  response.end(JSON.stringify(payload))
}

const server = createServer(async (request, response) => {
  const cors = corsHeaders(request.headers.origin)
  if (request.method === 'OPTIONS') {
    response.writeHead(204, { ...cors, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' })
    response.end()
    return
  }

  const url = new URL(request.url, `http://${request.headers.host ?? 'localhost'}`)
  if (!url.pathname.startsWith('/api/')) {
    send(response, 404, { error: 'NOT_FOUND', message: 'API lives under /api' }, cors)
    return
  }
  if (!authorised(request.headers.authorization)) {
    send(response, 401, { error: 'UNAUTHORISED', message: 'Missing or wrong bearer token' }, cors)
    return
  }

  const route = routes[`${request.method} ${url.pathname}`]
  if (!route) {
    send(response, 404, { error: 'NOT_FOUND', message: `No route for ${request.method} ${url.pathname}` }, cors)
    return
  }

  try {
    const body = request.method === 'POST' ? await readBody(request) : {}
    send(response, 200, await route(body, url), cors)
  } catch (error) {
    const status = error.status ?? (error instanceof QueueError ? 409 : 500)
    send(response, status, { error: error.code ?? 'ERROR', message: error.message }, cors)
  }
})

loadState()

/**
 * The app polls every two seconds, and a cold read of the exchange takes five to
 * eight. Waiting for it inside a poll makes the companion look offline, so keep
 * the caches warm from a timer and let polls always answer from memory.
 */
const WARM_MS = 25_000
async function warm() {
  if (!client) return
  await snapshot()
  await sparkline()
  await signalRecord()
}
void warm().catch(() => {})
setInterval(() => void warm().catch(() => {}), WARM_MS)

server.listen(config.port, config.host, () => {
  console.log(`countersign api on http://${config.host}:${config.port}`)
  console.log(`  venue  ${config.venue} (${config.symbol})`)
  console.log(`  orders capped at ${config.maxNotional} USDT`)
  console.log('  token is read from .env; the glasses app carries the same value')
})
