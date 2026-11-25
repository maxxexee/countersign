import assert from 'node:assert/strict'
import test from 'node:test'
import { holdingsFor } from '../server/holdings.mjs'

test('the base asset is valued at the last price', () => {
  const holdings = holdingsFor({
    balances: [
      { asset: 'TRY', free: 18466, locked: 0 },
      { asset: 'BTC', free: 0.00083, locked: 0 },
    ],
    symbol: 'BTCUSDT',
    price: 59894.01,
  })
  assert.equal(holdings.asset, 'BTC')
  assert.equal(holdings.qty, 0.00083)
  assert.ok(Math.abs(holdings.notional - 49.7120283) < 1e-9)
})

test('no base balance means nothing held, not an invented value', () => {
  const holdings = holdingsFor({ balances: [{ asset: 'USDT', free: 9_880 }], symbol: 'BTCUSDT', price: 60_000 })
  assert.equal(holdings.qty, 0)
  assert.equal(holdings.notional, 0)
})

test('a missing price leaves the quantity but no value', () => {
  const holdings = holdingsFor({ balances: [{ asset: 'BTC', free: 0.5 }], symbol: 'BTCUSDT', price: 0 })
  assert.equal(holdings.qty, 0.5)
  assert.equal(holdings.notional, 0)
})

test('junk in the balance row is not allowed to become NaN', () => {
  const holdings = holdingsFor({ balances: [{ asset: 'BTC', free: 'n/a' }], symbol: 'BTCUSDT', price: 60_000 })
  assert.equal(holdings.qty, 0)
  assert.equal(holdings.notional, 0)
})
