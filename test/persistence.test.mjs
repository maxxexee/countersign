import assert from 'node:assert/strict'
import test from 'node:test'
import { ApprovalQueue } from '../server/queue.mjs'

/** What the server hands to JSON.stringify, then back in. */
const roundTrip = (queue) => JSON.parse(JSON.stringify({ version: 1, items: queue.serialize() }))

test('a restart keeps pending requests and the day counts', () => {
  const first = new ApprovalQueue({ now: () => 1_000 })
  const kept = first.stage({ symbol: 'BTCUSDT', side: 'BUY', quoteAmount: 50 })
  const refused = first.stage({ symbol: 'BTCUSDT', side: 'SELL', qty: 0.001 })
  first.decline(refused.id)

  const second = new ApprovalQueue({ now: () => 2_000 })
  const restored = second.restore(roundTrip(first).items)

  assert.equal(restored, 2)
  assert.deepEqual(
    second.pending().map((item) => item.id),
    [kept.id],
  )
  assert.deepEqual(second.counts(), { approved: 0, declined: 1, failed: 0, expired: 0 })
})

test('an answered request cannot be answered again after a restart', () => {
  const first = new ApprovalQueue({ now: () => 1_000 })
  const item = first.stage({ symbol: 'BTCUSDT', side: 'SELL', qty: 0.001 })
  first.decline(item.id)

  const second = new ApprovalQueue({ now: () => 2_000 })
  second.restore(roundTrip(first).items)

  assert.throws(() => second.claim(item.id), /declined/)
})

test('a pending request that ran out of time while the process was down comes back expired', () => {
  const first = new ApprovalQueue({ now: () => 1_000, ttlMs: 500 })
  first.stage({ symbol: 'BTCUSDT', side: 'BUY', quoteAmount: 50 })

  const second = new ApprovalQueue({ now: () => 9_999, ttlMs: 500 })
  second.restore(roundTrip(first).items)

  assert.equal(second.pending().length, 0)
  assert.equal(second.counts().expired, 1)
})

test('restore skips malformed rows instead of trusting them', () => {
  const queue = new ApprovalQueue()
  const restored = queue.restore([
    { id: 'ok', stagedAt: 1, status: 'pending', expiresAt: 9e15, symbol: 'BTCUSDT' },
    { id: 42 },
    null,
    { stagedAt: 1 },
  ])
  assert.equal(restored, 1)
})

test('every transition notifies the persistence hook, so nothing is lost silently', () => {
  let saves = 0
  const queue = new ApprovalQueue({ onChange: () => (saves += 1) })
  const item = queue.stage({ symbol: 'BTCUSDT', side: 'BUY', quoteAmount: 50 })
  queue.claim(item.id)
  queue.resolve(item.id, { fill: { orderId: '1' } })
  queue.stage({ symbol: 'BTCUSDT', side: 'SELL', qty: 0.001 })
  queue.reset()
  assert.equal(saves, 5)
})

test('a save does not itself trigger a save', () => {
  let saves = 0
  const queue = new ApprovalQueue({ onChange: () => (saves += 1) })
  queue.stage({ symbol: 'BTCUSDT', side: 'BUY', quoteAmount: 50 })
  const before = saves
  queue.serialize()
  assert.equal(saves, before)
})
