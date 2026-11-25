/**
 * Testnet-only Binance client. Spot and USD-M futures share one signing path.
 *
 * Safety: every request re-checks its hostname against an exact allowlist, so a
 * mistyped base URL or a lookalike domain cannot reach production. Keys live in
 * private fields and never appear in a serialised object or an error message.
 */
import { createHmac, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'

export const TESTNET_HOSTS = ['testnet.binance.vision', 'testnet.binancefuture.com']

const BASE_URL = {
  spot: 'https://testnet.binance.vision',
  futures: 'https://testnet.binancefuture.com',
}
const REQUEST_TIMEOUT_MS = 10_000
const RECV_WINDOW_MS = 5_000
const RULES_TTL_MS = 10 * 60_000

export class BinanceError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'BinanceError'
    this.code = code ?? 'UNKNOWN'
  }
}

/** Minimal .env reader. Values may be quoted; comments and blanks are skipped. */
export function loadEnv(path = '.env') {
  if (!existsSync(path)) return {}
  const values = {}
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const split = line.indexOf('=')
    if (split < 1) continue
    values[line.slice(0, split).trim()] = line.slice(split + 1).trim().replace(/^["']|["']$/g, '')
  }
  return values
}

function assertTestnet(url) {
  let hostname
  try {
    hostname = new URL(url).hostname.toLowerCase()
  } catch {
    throw new BinanceError(`Not a valid URL: ${url}`, 'BAD_HOST')
  }
  if (!TESTNET_HOSTS.includes(hostname)) {
    throw new BinanceError(`Refusing to talk to ${hostname}: testnet hosts only`, 'BAD_HOST')
  }
}

/** Floor a quantity to the exchange step size so an order is never rejected for precision. */
export function floorToStep(value, step) {
  const stepNumber = Number(step)
  if (!(stepNumber > 0)) return value
  const decimals = (String(step).split('.')[1] ?? '').length
  return Number((Math.floor(value / stepNumber) * stepNumber).toFixed(decimals))
}

function friendlierError(code, msg) {
  const known = {
    '-2015': 'Binance rejected the API key (wrong venue, permissions, or IP restriction).',
    '-2014': 'Binance rejected the signature. Check BINANCE_SECRET.',
    '-1022': 'Bad signature. Check the system clock.',
    '-2010': 'Order rejected by the exchange (insufficient balance or min notional).',
    '-1013': 'Order would violate a filter (step size, min notional, or price band).',
  }
  return known[String(code)] ?? msg ?? 'Binance request failed.'
}

export class BinanceTestnet {
  #key
  #secret
  #rules = new Map()
  #clockOffset = null

  constructor({ venue, key, secret }) {
    if (!(venue in BASE_URL)) throw new BinanceError(`Unknown venue "${venue}" (expected spot or futures)`, 'BAD_VENUE')
    if (!key || !secret) throw new BinanceError('BINANCE_KEY and BINANCE_SECRET are required', 'NO_KEYS')
    this.venue = venue
    this.baseUrl = BASE_URL[venue]
    assertTestnet(this.baseUrl)
    this.#key = key
    this.#secret = secret
  }

  get exchangeLabel() {
    return this.venue === 'spot' ? 'SPOT TESTNET' : 'FUTURES TESTNET'
  }

  #sign(query) {
    return createHmac('sha256', this.#secret).update(query).digest('hex')
  }

  async #fetchJson(url, method, headers) {
    assertTestnet(url)
    let response
    try {
      response = await fetch(url, { method, headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    } catch (error) {
      throw new BinanceError(`Cannot reach ${this.baseUrl}: ${error.message}`, 'NETWORK')
    }

    const text = await response.text()
    let body
    try {
      body = text ? JSON.parse(text) : {}
    } catch {
      throw new BinanceError(`Non-JSON response (${response.status}) from ${url}`, 'BAD_RESPONSE')
    }
    if (!response.ok) {
      throw new BinanceError(friendlierError(body.code, body.msg), String(body.code ?? response.status))
    }
    return body
  }

  /**
   * Signed requests are rejected with -1021 when the host clock drifts from the
   * exchange. Measure the offset once and stamp every request with it, so a
   * laptop whose clock is days out still trades.
   */
  async #timeOffset() {
    if (this.#clockOffset !== null) return this.#clockOffset
    const path = this.venue === 'spot' ? '/api/v3/time' : '/fapi/v1/time'
    const body = await this.#fetchJson(`${this.baseUrl}${path}`, 'GET', {})
    const offset = Number(body.serverTime) - Date.now()
    if (!Number.isFinite(offset)) throw new BinanceError('Exchange returned no serverTime', 'BAD_TIME')
    this.#clockOffset = offset
    return offset
  }

  async #request(method, path, params = {}, { signed = true } = {}) {
    const query = new URLSearchParams(params).toString()
    const headers = { 'User-Agent': 'countersign/0.1' }
    if (!signed) {
      return this.#fetchJson(`${this.baseUrl}${path}${query ? `?${query}` : ''}`, method, headers)
    }
    // The offset is measured once. If the host clock jumps afterwards (a laptop
    // waking from sleep) every request fails -1021 with a stale stamp, so drop
    // the cached offset and re-measure exactly once before giving up.
    for (let attempt = 0; ; attempt += 1) {
      const offset = await this.#timeOffset()
      const payload = `${query}${query ? '&' : ''}recvWindow=${RECV_WINDOW_MS}&timestamp=${Date.now() + offset}`
      const url = `${this.baseUrl}${path}?${payload}&signature=${this.#sign(payload)}`
      try {
        return await this.#fetchJson(url, method, { ...headers, 'X-MBX-APIKEY': this.#key })
      } catch (error) {
        if (error.code !== '-1021' || attempt >= 1) throw error
        this.#clockOffset = null
      }
    }
  }

  async account() {
    return this.venue === 'spot'
      ? this.#request('GET', '/api/v3/account')
      : this.#request('GET', '/fapi/v2/account')
  }

  /** Free balances above dust, largest first. */
  async balances() {
    const account = await this.account()
    const rows =
      this.venue === 'spot'
        ? account.balances.map((b) => ({ asset: b.asset, free: Number(b.free), locked: Number(b.locked) }))
        : account.assets.map((a) => ({
            asset: a.asset,
            free: Number(a.availableBalance),
            locked: Number(a.walletBalance) - Number(a.availableBalance),
          }))
    return rows.filter((b) => b.free + b.locked > 0).sort((a, b) => b.free - a.free)
  }

  /** Last traded price. Public endpoint, so no signing and no key needed. */
  async price(symbol) {
    const path = this.venue === 'spot' ? '/api/v3/ticker/price' : '/fapi/v1/ticker/price'
    const row = await this.#request('GET', path, { symbol }, { signed: false })
    return Number(row.price)
  }

  /** Candles, oldest first, as the exchange sends them. Public, so unsigned. */
  async klines(symbol, { interval = '1m', limit = 100 } = {}) {
    const path = this.venue === 'spot' ? '/api/v3/klines' : '/fapi/v1/klines'
    return this.#request('GET', path, { symbol, interval, limit }, { signed: false })
  }

  /** What the exchange itself says happened to an order. Read only. */
  async orderStatus(symbol, orderId) {
    const path = this.venue === 'spot' ? '/api/v3/order' : '/fapi/v1/order'
    const body = await this.#request('GET', path, { symbol, orderId })
    const executedQty = Number(body.executedQty ?? 0)
    const quoteQty = Number(body.cummulativeQuoteQty ?? body.cumQuote ?? 0)
    return {
      orderId: String(body.orderId ?? orderId),
      symbol: body.symbol ?? symbol,
      side: body.side,
      status: body.status,
      executedQty,
      quoteQty,
      avgPrice: executedQty > 0 && quoteQty > 0 ? quoteQty / executedQty : Number(body.avgPrice ?? 0),
      time: Number(body.time ?? body.updateTime ?? 0),
    }
  }

  /** Open futures position for one symbol, or null. Spot venues have none. */
  async position(symbol) {
    if (this.venue === 'spot') return null
    const rows = await this.#request('GET', '/fapi/v2/positionRisk', { symbol })
    const row = rows
      .filter((r) => Math.abs(Number(r.positionAmt)) > 0)
      .sort((a, b) => Math.abs(Number(b.positionAmt)) - Math.abs(Number(a.positionAmt)))[0]
    if (!row) return null
    const amount = Number(row.positionAmt)
    return {
      symbol: row.symbol,
      side: amount > 0 ? 'LONG' : 'SHORT',
      qty: Math.abs(amount),
      entryPrice: Number(row.entryPrice),
      markPrice: Number(row.markPrice),
      unrealizedPnl: Number(row.unRealizedProfit),
      liquidationPrice: Number(row.liquidationPrice) || null,
      leverage: Number(row.leverage),
    }
  }

  async symbolRules(symbol) {
    const cached = this.#rules.get(symbol)
    if (cached && Date.now() - cached.at < RULES_TTL_MS) return cached.value

    const info =
      this.venue === 'spot'
        ? await this.#request('GET', '/api/v3/exchangeInfo', { symbol }, { signed: false })
        : await this.#request('GET', '/fapi/v1/exchangeInfo', {}, { signed: false })

    const row = info.symbols.find((s) => s.symbol === symbol)
    if (!row) throw new BinanceError(`${symbol} is not listed on ${this.venue} testnet`, 'NO_SYMBOL')
    const lot = row.filters.find((f) => f.filterType === 'LOT_SIZE')
    const notional = row.filters.find((f) => f.filterType === 'MIN_NOTIONAL' || f.filterType === 'NOTIONAL')
    const value = {
      stepSize: lot?.stepSize ?? '0.00001',
      minQty: Number(lot?.minQty ?? 0),
      minNotional: Number(notional?.minNotional ?? notional?.notional ?? 0),
    }
    this.#rules.set(symbol, { value, at: Date.now() })
    return value
  }

  /**
   * Market order. Spot buys are sized in quote currency (quoteOrderQty) so the
   * wearer approves a dollar amount; everything else is sized in base quantity.
   */
  async marketOrder({ symbol, side, qty, quoteAmount }) {
    const rules = await this.symbolRules(symbol)
    const params = { symbol, side, type: 'MARKET', newOrderRespType: 'FULL' }

    if (this.venue === 'spot' && side === 'BUY') {
      if (!(quoteAmount > 0)) throw new BinanceError('Spot buy needs a quote amount', 'BAD_ORDER')
      params.quoteOrderQty = quoteAmount.toFixed(2)
    } else {
      const quantity = floorToStep(qty, rules.stepSize)
      if (!(quantity > 0) || quantity < rules.minQty) {
        throw new BinanceError(`Quantity below the ${rules.stepSize} step size`, 'BAD_ORDER')
      }
      params.quantity = String(quantity)
    }

    const path = this.venue === 'spot' ? '/api/v3/order' : '/fapi/v1/order'
    const body = await this.#request('POST', path, params)
    const quoteQty = Number(body.cummulativeQuoteQty ?? body.cumQuote ?? 0)
    const executedQty = Number(body.executedQty ?? 0)
    return {
      orderId: String(body.orderId ?? ''),
      symbol,
      side,
      executedQty,
      quoteQty,
      avgPrice: executedQty > 0 && quoteQty > 0 ? quoteQty / executedQty : Number(body.avgPrice ?? 0),
      status: body.status ?? 'FILLED',
      at: Date.now(),
    }
  }
}

/** A dropped connection says nothing about a key, so retry those once. */
async function withNetworkRetry(work) {
  try {
    return await work()
  } catch (error) {
    if (error.code !== 'NETWORK') throw error
    return work()
  }
}

/** Try both venues with one key pair and report which one it belongs to. */
export async function probe({ key, secret }) {
  const results = []
  for (const venue of ['spot', 'futures']) {
    try {
      const client = new BinanceTestnet({ venue, key, secret })
      const balances = await withNetworkRetry(() => client.balances())
      results.push({ venue, ok: true, balances: balances.slice(0, 6) })
    } catch (error) {
      results.push({ venue, ok: false, code: error.code, message: error.message })
    }
  }
  return results
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const env = { ...loadEnv(), ...process.env }
  const key = env.BINANCE_KEY
  const secret = env.BINANCE_SECRET
  if (!key || !secret) {
    console.error('Set BINANCE_KEY and BINANCE_SECRET in .env first.')
    process.exit(1)
  }
  const results = await probe({ key, secret })
  for (const result of results) {
    console.log(`${result.venue}: ${result.ok ? 'OK' : `FAILED (${result.code}) ${result.message}`}`)
    if (result.ok) for (const b of result.balances) console.log(`  ${b.asset} free ${b.free}`)
  }
  const working = results.find((r) => r.ok)
  console.log(`\nvenue to use: ${working ? working.venue : 'none'}`)
  if (!working) process.exit(2)
}
