import assert from 'node:assert/strict'
import test from 'node:test'
import { ApprovalQueue, QueueError } from '../server/queue.mjs'

const fixedNow = (start = 1_000) => {
  let now = start
  return { now: () => now, tick: (ms) => (now += ms) }
}

test('a staged request starts pending with No implied', () => {
  const queue = new ApprovalQueue()
  const item = queue.stage({ symbol: 'btcusdt', side: 'buy', quoteAmount: 50, reason: 'rsi' })
  assert.equal(item.symbol, 'BTCUSDT')
  assert.equal(item.status, 'pending')
  assert.equal(item.qty, null)
  assert.equal(queue.pending().length, 1)
})

test('an id can only be claimed once, which is what stops a double tap', () => {
  const queue = new ApprovalQueue()
  const item = queue.stage({ symbol: 'BTCUSDT', side: 'SELL', qty: 0.001 })
  queue.claim(item.id)
  assert.throws(() => queue.claim(item.id), (error) => error instanceof QueueError && error.code === 'ALREADY_RESOLVED')
})

test('a declined request never executes', () => {
  const queue = new ApprovalQueue()
  const item = queue.stage({ symbol: 'BTCUSDT', side: 'SELL', qty: 0.001 })
  queue.decline(item.id)
  assert.throws(() => queue.claim(item.id), /declined/)
  assert.deepEqual(queue.counts(), { approved: 0, declined: 1, failed: 0, expired: 0 })
})

test('unbounded orders are refused before they reach the exchange', () => {
  const queue = new ApprovalQueue({ maxNotional: 100 })
  assert.throws(() => queue.stage({ symbol: 'BTCUSDT', side: 'BUY', quoteAmount: 500 }), /cap/)
  assert.throws(() => queue.stage({ symbol: 'BTCUSDT', side: 'BUY' }), /exactly one/)
  assert.throws(() => queue.stage({ symbol: 'BTCUSDT', side: 'BUY', quoteAmount: -5 }), /positive/)
  assert.throws(() => queue.stage({ symbol: 'BTCUSDT', side: 'HODL', quoteAmount: 5 }), /BUY or SELL/)
  assert.throws(() => queue.stage({ symbol: 'not a symbol', side: 'BUY', quoteAmount: 5 }), /symbol/)
})

test('an unanswered request expires and cannot be claimed afterwards', () => {
  const clock = fixedNow()
  const queue = new ApprovalQueue({ now: clock.now, ttlMs: 1_000 })
  const item = queue.stage({ symbol: 'BTCUSDT', side: 'SELL', qty: 0.001 })
  clock.tick(1_500)
  assert.equal(queue.pending().length, 0)
  assert.throws(() => queue.claim(item.id), /expired/)
  assert.equal(queue.counts().expired, 1)
})

test('the queue refuses to grow without bound', () => {
  const queue = new ApprovalQueue()
  for (let i = 0; i < 5; i += 1) queue.stage({ symbol: 'BTCUSDT', side: 'SELL', qty: 0.001 })
  assert.throws(() => queue.stage({ symbol: 'BTCUSDT', side: 'SELL', qty: 0.001 }), /Too many pending/)
})
