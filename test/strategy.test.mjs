import assert from 'node:assert/strict'
import test from 'node:test'
import { closesOf, decide, reading, rsi } from '../bot/strategy.mjs'

// Wilder's own worked example from "New Concepts in Technical Trading Systems".
const WILDER = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28]
const RAMP_UP = Array.from({ length: 20 }, (_, i) => 100 + i)
const RAMP_DOWN = Array.from({ length: 20 }, (_, i) => 120 - i)
const BUY_CROSS = [...RAMP_UP, 113, 107, 101, 95, 89]
const SELL_CROSS = [...RAMP_DOWN, 107, 113, 119, 125, 131]

test('RSI matches the published Wilder example', () => {
  assert.ok(Math.abs(rsi(WILDER) - 70.4641) < 0.0001)
})

test('a one-way market pins the reading at 0 or 100', () => {
  assert.equal(rsi(RAMP_UP), 100)
  assert.equal(rsi(RAMP_DOWN), 0)
})

test('not enough candles is null, not a guess', () => {
  assert.equal(rsi([1, 2, 3]), null)
  assert.equal(rsi([]), null)
  assert.equal(decide([1, 2, 3]), null)
})

test('a drop under 30 asks for the buy, with the number that triggered it', () => {
  const signal = decide(BUY_CROSS)
  assert.equal(signal.side, 'BUY')
  assert.equal(signal.quoteAmount, 50)
  assert.equal(signal.reason, 'RSI 27.1 under 30')
})

test('sitting below the line does not ask again', () => {
  assert.equal(decide([...BUY_CROSS, 83]), null)
})

test('a climb over 70 asks for the sell in base units', () => {
  const signal = decide(SELL_CROSS)
  assert.equal(signal.side, 'SELL')
  assert.equal(signal.qty, 0.001)
  assert.equal(signal.reason, 'RSI 72.9 over 70')
})

test('the reason fits one line on the glasses', () => {
  assert.ok(decide(BUY_CROSS).reason.length <= 24)
})

test('closes are read from kline rows or plain objects', () => {
  assert.deepEqual(closesOf([[1, '0', '0', '0', '100.5'], [2, '0', '0', '0', '101']]), [100.5, 101])
  assert.deepEqual(closesOf([{ close: '99' }]), [99])
  assert.deepEqual(closesOf(undefined), [])
})

test('the reading names the zone so a quiet scan can say why', () => {
  assert.equal(reading(BUY_CROSS).zone, 'below the buy line')
  assert.equal(reading(SELL_CROSS).zone, 'above the sell line')
  const choppy = Array.from({ length: 20 }, (_, i) => (i % 2 ? 101 : 100))
  assert.equal(reading(choppy).zone, 'between the lines')
  assert.equal(reading([1, 2]), null)
})
