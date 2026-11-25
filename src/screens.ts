import { ImageContainerProperty, TextContainerProperty } from '@evenrealities/even_hub_sdk'
import { CHART_H, CHART_W, sparkline } from './chart'
import type { ApprovalRequest, StateView } from './types'

export const W = 576
export const H = 288

const MARGIN = 28
const HINT_Y = 242
const CONTENT_WIDTH = W - MARGIN * 2

/** The picture on a page, plus the pixels the host needs to fill it. */
export interface PageImage {
  spec: ImageContainerProperty
  pixels: Uint8Array
}

export interface PageSpec {
  texts: TextContainerProperty[]
  image?: PageImage
}

interface TextOptions {
  height?: number
  width?: number
  brightness?: number
}

function line(id: number, name: string, y: number, content: string, options: TextOptions = {}) {
  return new TextContainerProperty({
    xPosition: MARGIN,
    yPosition: y,
    width: options.width ?? CONTENT_WIDTH,
    height: options.height ?? 30,
    borderWidth: 0,
    paddingLength: 0,
    containerID: id,
    containerName: name,
    content,
    textColor: options.brightness ?? 4,
    isEventCapture: 0,
    zOrderIndex: id,
  })
}

/** Full-screen transparent layer that receives taps. One app on screen at a time. */
function captureLayer(): TextContainerProperty {
  return new TextContainerProperty({
    xPosition: 0,
    yPosition: 0,
    width: W,
    height: H,
    borderWidth: 0,
    paddingLength: 0,
    containerID: 1,
    containerName: 'capture',
    content: '',
    textColor: 0,
    isEventCapture: 1,
    zOrderIndex: 0,
  })
}

function choice(id: number, name: string, y: number, label: string, active: boolean) {
  return new TextContainerProperty({
    xPosition: MARGIN,
    yPosition: y,
    width: CONTENT_WIDTH,
    height: 48,
    borderWidth: active ? 1 : 0,
    borderColor: active ? 8 : 0,
    borderRadius: 4,
    paddingLength: 8,
    containerID: id,
    containerName: name,
    content: label,
    textColor: active ? 4 : 2,
    isEventCapture: 0,
    zOrderIndex: id,
  })
}

export function trimQty(value: number): string {
  if (!Number.isFinite(value)) return '0'
  return value.toFixed(value >= 1 ? 3 : 6).replace(/0+$/, '').replace(/\.$/, '')
}

export function trimUsdt(value: number): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: value >= 100 ? 0 : 2 })
}

export function orderSizeLabel(item: ApprovalRequest): string {
  return item.quoteAmount !== null ? `${trimUsdt(item.quoteAmount)} USDT` : `${trimQty(item.qty ?? 0)} ${item.symbol.replace(/USDT$/, '')}`
}

export function bootPage(): PageSpec {
  return {
    texts: [
      captureLayer(),
      line(2, 'status', 4, 'CONNECTING', { brightness: 2 }),
      line(3, 'main', 76, 'Countersign\n\nwaiting for the backend', { height: 150, brightness: 3 }),
      line(4, 'hint', HINT_Y, 'Your bot asks. You answer.', { brightness: 2 }),
    ],
  }
}

export function offlinePage(message: string): PageSpec {
  return {
    texts: [
      captureLayer(),
      line(2, 'status', 4, 'OFFLINE', { brightness: 2 }),
      line(3, 'main', 76, `Cannot reach the backend\n\n${message.slice(0, 48)}`, { height: 150, brightness: 3 }),
      line(4, 'hint', HINT_Y, 'Tap to retry', { brightness: 2 }),
    ],
  }
}

/** "0.00083 BTC · worth 50 USDT", or a plain admission that nothing is held. */
export function holdingsLabel(state: StateView | null): string | null {
  const holdings = state?.holdings
  if (!holdings) return null
  if (holdings.qty <= 0) return `no ${holdings.asset} held`
  const size = `${trimQty(holdings.qty)} ${holdings.asset}`
  return holdings.notional > 0 ? `${size} · worth ${trimUsdt(holdings.notional)} USDT` : size
}

/** Idle screen. One number that matters, then whatever is waiting. */
export function queuePage(state: StateView | null): PageSpec {
  const counts = state?.counts ?? { approved: 0, declined: 0, failed: 0, expired: 0 }
  const usdt = state?.balances.find((b) => b.asset === 'USDT')?.free ?? 0
  const pending = state?.pending.length ?? 0
  const summary = `today: ${counts.approved} yes · ${counts.declined} no`
  const holding = holdingsLabel(state)

  return {
    texts: [
      captureLayer(),
      line(2, 'status', 4, `${state?.label ?? 'CONNECTING'} · ${trimUsdt(usdt)} USDT cash`, { brightness: 2 }),
      line(5, 'holding', 34, holding ?? '', { height: 26, brightness: 3 }),
      line(
        3,
        'main',
        92,
        pending > 0 ? `${pending} waiting\n\ntap to review` : 'Nothing waiting\n\nBot is quiet',
        { height: 150 },
      ),
      line(4, 'hint', HINT_Y, summary, { brightness: 2 }),
    ],
  }
}

/** The whole product: one bounded question with one button on it. */
export function requestPage(
  item: ApprovalRequest,
  venue: string,
  closes: number[] = [],
  armed = false,
  record: { right: number; total: number } = { right: 0, total: 0 },
  seconds?: number,
): PageSpec {
  const verb = item.side === 'BUY' ? 'Buy' : 'Sell'
  const reason = item.reason || 'strategy signal'
  const chart = closes.length > 1
  const left = seconds ?? Math.max(0, Math.ceil((item.expiresAt - Date.now()) / 1000))

  return {
    texts: [
      captureLayer(),
      line(2, 'status', 4, `APPROVAL · ${venue}`, { brightness: 2 }),
      line(3, 'title', 34, `${verb} ${orderSizeLabel(item)}`, { height: 34 }),
      // The chart owns the right half, so the reason must stop before it.
      line(4, 'reason', 72, `market · ${reason}`, { width: chart ? 248 : CONTENT_WIDTH, brightness: 3 }),
      // Tap is the answer, not a cursor movement. One gesture, one outcome, so
      // there is nothing to remember while wearing the thing.
      choice(5, 'action', 118, armed ? 'Tap again to send' : 'Tap to send', true),
      // The rule's own recent record, so the yes/no is about the strategy.
      line(6, 'record', 172, record.total ? `rule: ${record.right} of ${record.total} right` : '', {
        brightness: 3,
      }),
      // The clock is the reason to act now; the gestures are what not to do.
      line(7, 'countdown', 202, left > 0 ? `${left}s left` : 'expired', { brightness: 4 }),
      line(9, 'hint', 232, 'hold = no · double tap = later', { brightness: 2, height: 26 }),
    ],
    image: chart
      ? {
          spec: new ImageContainerProperty({
            xPosition: W - MARGIN - CHART_W,
            yPosition: 18,
            width: CHART_W,
            height: CHART_H,
            containerID: 8,
            containerName: 'spark',
            zOrderIndex: 8,
          }),
          pixels: sparkline(closes),
        }
      : undefined,
  }
}

export function receiptPage(
  status: string,
  main: string,
  hint: string,
  brightness = 4,
): PageSpec {
  return {
    texts: [
      captureLayer(),
      line(2, 'status', 4, status, { brightness: 2 }),
      line(3, 'main', 52, main, { height: 176, brightness }),
      line(4, 'hint', HINT_Y, hint, { brightness: 2 }),
    ],
  }
}
