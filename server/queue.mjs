/**
 * The approval queue: what the bot asked for, and what the wearer decided.
 *
 * Pure state. No I/O, no timers, and one injected clock, so the transitions are
 * testable without a network or a sleep. An id moves forward exactly once,
 * which is what stops a double tap from placing two orders. Persistence is a
 * change callback plus serialize/restore; the file itself is written by the
 * server, never here.
 */
import { randomUUID } from 'node:crypto'

export const PENDING = 'pending'
export const EXECUTING = 'executing'
export const FILLED = 'filled'
export const DECLINED = 'declined'
export const FAILED = 'failed'
export const EXPIRED = 'expired'

const MAX_PENDING = 5
const DEFAULT_TTL_MS = 120_000
const SYMBOL_PATTERN = /^[A-Z0-9]{3,12}$/
const SIDES = new Set(['BUY', 'SELL'])

export class QueueError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'QueueError'
    this.code = code
  }
}

function positive(value, field) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) {
    throw new QueueError(`${field} must be a positive number`, 'BAD_REQUEST')
  }
  return number
}

export class ApprovalQueue {
  #items = new Map()
  #now
  #ttlMs
  #maxNotional
  #onChange

  constructor({
    now = () => Date.now(),
    ttlMs = DEFAULT_TTL_MS,
    maxNotional = 1_000,
    onChange = null,
  } = {}) {
    this.#now = now
    this.#ttlMs = ttlMs
    this.#maxNotional = maxNotional
    this.#onChange = onChange
  }

  /** Fired after any state change, including an expiry sweep. */
  #changed() {
    this.#onChange?.()
  }

  /** Validate a bot request into a pending item. Rejects anything unbounded. */
  stage(input) {
    this.#expire()
    if (this.pending().length >= MAX_PENDING) {
      throw new QueueError('Too many pending requests', 'QUEUE_FULL')
    }

    const symbol = String(input.symbol ?? '').toUpperCase()
    if (!SYMBOL_PATTERN.test(symbol)) throw new QueueError('symbol looks wrong', 'BAD_REQUEST')

    const side = String(input.side ?? '').toUpperCase()
    if (!SIDES.has(side)) throw new QueueError('side must be BUY or SELL', 'BAD_REQUEST')

    const hasQty = input.qty !== undefined
    const hasQuote = input.quoteAmount !== undefined
    if (hasQty === hasQuote) throw new QueueError('give exactly one of qty or quoteAmount', 'BAD_REQUEST')

    const item = {
      id: randomUUID(),
      kind: String(input.kind ?? 'order'),
      symbol,
      side,
      qty: hasQty ? positive(input.qty, 'qty') : null,
      quoteAmount: hasQuote ? positive(input.quoteAmount, 'quoteAmount') : null,
      reason: String(input.reason ?? '').slice(0, 60),
      status: PENDING,
      stagedAt: this.#now(),
      expiresAt: this.#now() + this.#ttlMs,
      fill: null,
      error: null,
    }

    if ((item.quoteAmount ?? 0) > this.#maxNotional) {
      throw new QueueError(`Order exceeds the ${this.#maxNotional} USDT cap`, 'TOO_LARGE')
    }

    this.#items.set(item.id, item)
    this.#changed()
    return item
  }

  get(id) {
    this.#expire()
    const item = this.#items.get(id)
    if (!item) throw new QueueError('No such request', 'NOT_FOUND')
    return item
  }

  /** Claim an item for execution. Throws unless it is still pending. */
  claim(id) {
    const item = this.get(id)
    if (item.status !== PENDING) {
      throw new QueueError(`Request is already ${item.status}`, 'ALREADY_RESOLVED')
    }
    item.status = EXECUTING
    item.claimedAt = this.#now()
    this.#changed()
    return item
  }

  resolve(id, { fill = null, error = null } = {}) {
    const item = this.get(id)
    item.status = error ? FAILED : FILLED
    item.fill = fill
    item.error = error
    item.resolvedAt = this.#now()
    this.#changed()
    return item
  }

  decline(id) {
    const item = this.get(id)
    if (item.status !== PENDING) {
      throw new QueueError(`Request is already ${item.status}`, 'ALREADY_RESOLVED')
    }
    item.status = DECLINED
    item.resolvedAt = this.#now()
    this.#changed()
    return item
  }

  pending() {
    // Sweep first: an expired request must never be offered for approval just
    // because no other call happened to expire it.
    this.#expire()
    return [...this.#items.values()].filter((item) => item.status === PENDING)
  }

  /** Newest first. Bounded so a long session cannot grow the payload forever. */
  recent(limit = 12) {
    this.#expire()
    return [...this.#items.values()].sort((a, b) => b.stagedAt - a.stagedAt).slice(0, limit)
  }

  counts() {
    this.#expire()
    const counts = { approved: 0, declined: 0, failed: 0, expired: 0 }
    for (const item of this.#items.values()) {
      if (item.status === FILLED) counts.approved += 1
      if (item.status === DECLINED) counts.declined += 1
      if (item.status === FAILED) counts.failed += 1
      if (item.status === EXPIRED) counts.expired += 1
    }
    return counts
  }

  reset() {
    this.#items.clear()
    this.#changed()
  }

  /** Plain data, oldest first. No sweeping, so a save cannot trigger a save. */
  serialize() {
    return [...this.#items.values()].map((item) => ({ ...item }))
  }

  /** Load plain data back in. Unknown shapes are skipped rather than trusted. */
  restore(items) {
    if (!Array.isArray(items)) return 0
    for (const raw of items) {
      if (!raw || typeof raw.id !== 'string' || typeof raw.stagedAt !== 'number') continue
      this.#items.set(raw.id, { ...raw })
    }
    return this.#items.size
  }

  #expire() {
    const now = this.#now()
    let changed = false
    for (const item of this.#items.values()) {
      if (item.status === PENDING && item.expiresAt <= now) {
        item.status = EXPIRED
        changed = true
      }
    }
    if (changed) this.#changed()
  }
}
