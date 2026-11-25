import assert from 'node:assert/strict'
import test from 'node:test'
import { describeOutcome, formatOrder, formatStatus, parseCommand, runCommand, scanAndAsk } from '../bot/telegram.mjs'

const RAMP = Array.from({ length: 20 }, (_, i) => 100 + i)
const CHOPPY = Array.from({ length: 20 }, (_, i) => (i % 2 ? 101 : 100))
/** Candles that end on an RSI under 30 with the previous close above it. */
const BUY_CLOSES = [...RAMP, 113, 107, 101, 95, 89]
const klinesOf = (closes) =>
  closes.map((close, i) => [1_700_000_000_000 + i * 60_000, '0', '0', '0', String(close), '0', 0])

/** A reply collector plus a stand-in backend, so dispatch is tested without I/O. */
const harness = (state = {}, { klines = klinesOf(BUY_CLOSES), order = {} } = {}) => {
  const said = []
  const calls = []
  const api = async (path, body) => {
    calls.push({ path, body })
    if (path === '/api/state') return state
    if (path.startsWith('/api/candles')) return { symbol: 'BTCUSDT', interval: '1m', klines }
    if (path.startsWith('/api/order')) {
      return {
        order: {
          orderId: '17428001',
          symbol: 'BTCUSDT',
          side: 'BUY',
          status: 'FILLED',
          executedQty: 0.00083,
          quoteQty: 49.71,
          avgPrice: 59894.01,
          ...order,
        },
      }
    }
    return { request: { symbol: 'BTCUSDT', side: 'BUY', reason: 'rsi', ...body } }
  }
  return { said, calls, api, reply: (text) => said.push(text) }
}

test('/stage turns a buy into a dollar-sized request', () => {
  const command = parseCommand('/stage buy 50 RSI cross down')
  assert.equal(command.name, 'stage')
  assert.deepEqual(command.body, {
    symbol: 'BTCUSDT',
    side: 'BUY',
    quoteAmount: 50,
    reason: 'RSI cross down',
  })
})

test('/stage turns a sell into a base-sized request', () => {
  const command = parseCommand('/stage sell 0.001', { symbol: 'ETHUSDT' })
  assert.equal(command.body.side, 'SELL')
  assert.equal(command.body.qty, 0.001)
  assert.equal(command.body.symbol, 'ETHUSDT')
  assert.equal(command.body.quoteAmount, undefined)
})

test('/stage refuses an unknown side or a non-numeric amount', () => {
  assert.match(parseCommand('/stage hodl 50').error, /usage/)
  assert.match(parseCommand('/stage buy').error, /positive/)
  assert.match(parseCommand('/stage buy abc').error, /positive/)
  assert.equal(parseCommand('/stage buy abc').body, undefined)
})

test('a command aimed at one bot name still parses', () => {
  assert.equal(parseCommand('/status@CountersignBot').name, 'status')
  assert.equal(parseCommand('/pause').name, 'pause')
  assert.equal(parseCommand('/resume').name, 'resume')
})

test('free text is not a command', () => {
  assert.equal(parseCommand('buy 50').name, 'unknown')
  assert.equal(parseCommand('/dance').name, 'unknown')
  assert.match(parseCommand('/dance').error, /unknown/)
})

test('the status message mirrors the idle screen', () => {
  const text = formatStatus(
    {
      label: 'SPOT TESTNET',
      balances: [{ asset: 'BTC', free: 1 }, { asset: 'USDT', free: 9930.5 }],
      pending: [{ id: 'a' }],
      counts: { approved: 3, declined: 1, expired: 2, failed: 0 },
    },
    { paused: false, intervalMs: 90_000 },
  )
  assert.match(text, /SPOT TESTNET · 9,930.5 USDT/)
  assert.match(text, /1 waiting for a tap/)
  assert.match(text, /today: 3 yes · 1 no · 2 expired/)
  assert.match(text, /every 90s/)
})

test('/status asks the backend and prints the idle summary', async () => {
  const h = harness({
    label: 'SPOT TESTNET',
    balances: [{ asset: 'USDT', free: 12 }],
    pending: [],
    counts: { approved: 1, declined: 0, expired: 0, failed: 0 },
  })
  await runCommand('/status', h)
  assert.deepEqual(h.calls, [{ path: '/api/state', body: undefined }])
  assert.match(h.said[0], /SPOT TESTNET · 12 USDT/)
  assert.match(h.said[0], /today: 1 yes/)
})

test('/stage posts an order request and does not approve anything', async () => {
  const h = harness()
  await runCommand('/stage buy 5 quiet tape', h)
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].path, '/api/requests')
  assert.equal(h.calls[0].body.quoteAmount, 5)
  assert.equal(h.calls[0].body.reason, 'quiet tape')
  // The bot must never reach the approve route.
  assert.ok(h.calls.every((call) => call.path !== '/api/approve'))
  assert.match(h.said[0], /waiting for a tap/)
})

test('/pause and /resume move the automatic loop and say so', async () => {
  const h = harness()
  const flips = []
  await runCommand('/pause', { ...h, pause: () => flips.push('pause') })
  await runCommand('/resume', { ...h, resume: () => flips.push('resume') })
  assert.deepEqual(flips, ['pause', 'resume'])
  assert.equal(h.calls.length, 0, 'control commands must not touch the backend')
  assert.match(h.said[1], /every 15s/)
})

test('/scan stages the crossing and shows the reading that caused it', async () => {
  const h = harness()
  await runCommand('/scan', h)
  const staged = h.calls.find((call) => call.path === '/api/requests')
  assert.ok(staged, 'a crossing must ask the backend')
  assert.equal(staged.body.quoteAmount, 50)
  assert.equal(staged.body.reason, 'RSI 27.1 under 30')
  assert.match(h.said[0], /signal · BUY 50 USDT BTCUSDT/)
  assert.match(h.said[0], /RSI 27\.1 under 30/)
  assert.ok(h.calls.every((call) => call.path !== '/api/approve'))
})

test('/scan on a quiet tape says what it saw and asks nothing', async () => {
  const h = harness({}, { klines: klinesOf(CHOPPY) })
  await runCommand('/scan', h)
  assert.ok(h.calls.every((call) => call.path !== '/api/requests'))
  assert.match(h.said[0], /no setup · RSI 53\.1, between the lines/)
})

test('/demo on switches cadence and resumes in one go', async () => {
  const h = harness()
  const flips = []
  await runCommand('/demo on', {
    ...h,
    demoNow: () => false,
    setDemo: (on) => flips.push(on),
    resume: () => flips.push('resume'),
  })
  assert.deepEqual(flips, [true, 'resume'])
  assert.match(h.said[0], /demo cadence on/)
})

test('/demo off goes back to crossings without stopping the loop', async () => {
  const h = harness()
  const flips = []
  await runCommand('/demo off', { ...h, demoNow: () => true, setDemo: (on) => flips.push(on), resume: () => flips.push('resume') })
  assert.deepEqual(flips, [false])
  assert.match(h.said[0], /back to 30\/70 crossings/)
})

test('demo cadence asks on a quiet tape and names the reading', async () => {
  const h = harness({}, { klines: klinesOf(CHOPPY) })
  await runCommand('/scan', { ...h, demoNow: () => true })
  const staged = h.calls.find((call) => call.path === '/api/requests')
  assert.ok(staged, 'demo must ask without a threshold crossing')
  assert.equal(staged.body.side, 'SELL')
  assert.equal(staged.body.qty, 0.001)
  assert.equal(staged.body.reason, 'RSI 53.1 on 1m')
  assert.match(h.said[0], /asked · SELL 0\.001 BTC BTCUSDT/)
})

test('demo cadence asks once at a time, so an ignored ask cannot stack', async () => {
  const h = harness({ pending: [{ id: 'x' }] }, { klines: klinesOf(CHOPPY) })
  await runCommand('/scan', { ...h, demoNow: () => true })
  assert.ok(h.calls.every((call) => call.path !== '/api/requests'))
  assert.match(h.said[0], /still waiting on the last ask/)
})

test('the timer asks about one candle once', async () => {
  const h = harness()
  const seen = new Set()
  const first = await scanAndAsk(h.api, { seen })
  const second = await scanAndAsk(h.api, { seen })
  assert.match(first, /signal · BUY/)
  assert.match(second, /already asked about this candle/)
  assert.equal(h.calls.filter((call) => call.path === '/api/requests').length, 1)
})

test('/order repeats what binance says, including the id', async () => {
  const h = harness()
  await runCommand('/order 17428001', h)
  assert.equal(h.calls[0].path, '/api/order?id=17428001&symbol=BTCUSDT')
  assert.match(h.said[0], /FILLED · BUY BTCUSDT/)
  assert.match(h.said[0], /0\.00083 filled @ 59,894\.01/)
  assert.match(h.said[0], /order 17428001 · read from binance/)
})

test('/order refuses anything that is not an order id', () => {
  assert.match(parseCommand('/order abc').error, /usage/)
  assert.match(parseCommand('/order').error, /usage/)
})

test('an order with no price does not print a fake one', () => {
  const text = formatOrder({ status: 'EXPIRED', side: 'BUY', symbol: 'BTCUSDT', executedQty: 0, avgPrice: 0, orderId: '1' })
  assert.equal(text, 'EXPIRED · BUY BTCUSDT\n0 filled\norder 1 · read from binance')
})

test('a bad command answers with the reason and calls nothing', async () => {
  const h = harness()
  await runCommand('/stage hodl 5', h)
  assert.equal(h.calls.length, 0)
  assert.match(h.said[0], /usage/)
})

test('a fill is reported with its price and order id', () => {
  const text = describeOutcome({
    symbol: 'BTCUSDT',
    side: 'BUY',
    quoteAmount: 50,
    qty: null,
    status: 'filled',
    fill: { avgPrice: '59894.01', orderId: '17428001' },
  })
  assert.match(text, /^FILLED · BUY 50 USDT BTCUSDT · @ 59,894\.01 · \(order 17428001\)$/)
})

test('a refusal and a failure each say so plainly', () => {
  assert.equal(
    describeOutcome({ symbol: 'BTCUSDT', side: 'SELL', qty: 0.001, quoteAmount: null, status: 'declined' }),
    'REFUSED · SELL 0.001 BTC BTCUSDT',
  )
  assert.match(
    describeOutcome({
      symbol: 'BTCUSDT',
      side: 'BUY',
      quoteAmount: 5,
      qty: null,
      status: 'failed',
      error: 'insufficient balance',
    }),
    /— insufficient balance$/,
  )
})
