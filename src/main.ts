import {
  CreateStartUpPageContainer,
  ImageRawDataUpdate,
  ImageRawDataUpdateResult,
  OsEventTypeList,
  RebuildPageContainer,
  TextContainerProperty,
  TextContainerUpgrade,
  waitForEvenAppBridge,
} from '@evenrealities/even_hub_sdk'
import { ApiError, api } from './api'
import * as ui from './screens'
import type { ApprovalRequest, StateView } from './types'

const POLL_MS = 2_000
// A rebuild makes the host emit a synthetic tap. Ignoring taps inside this
// window stops a page write from being read as an answer.
const TAP_SETTLE_MS = 600
// One double tap reaches us as two events. Without this, the first goes back and
// the second closes the app, which looks like a crash to the wearer.
const DOUBLE_SETTLE_MS = 800
// The host can drop a page write without ever acking it. Bound every bridge call
// so one lost ack cannot wedge the render chain for the rest of the session.
const BRIDGE_TIMEOUT_MS = 4_000
// If a poll somehow outlives its own timeout, reclaim instead of staying silent.
const POLL_STUCK_MS = 12_000

type Screen =
  | { kind: 'busy' }
  | { kind: 'queue' }
  | { kind: 'request'; item: ApprovalRequest; armed: boolean }
  | { kind: 'receipt'; status: string; main: string; hint: string }

const bridge = await waitForEvenAppBridge()

let screen: Screen = { kind: 'busy' }
let state: StateView | null = null
let offline: string | null = null
let created = false
let lastTexts = new Map<number, string>()
let lastWriteAt = 0
let lastDoubleTapAt = 0
// A request the wearer sent back with swipe up or double tap, hidden until tapped.
let dismissedId: string | null = null
let rendering: Promise<void> = Promise.resolve()
let armTimer: ReturnType<typeof setTimeout> | null = null
let pollingSince = 0
/** The offline page has different containers, so leaving it needs a full redraw. */
let wroteOffline = false

function withTimeout<T>(work: Promise<T>, what: string): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${what} timed out`)), BRIDGE_TIMEOUT_MS),
    ),
  ])
}

function specFor(next: Screen): ui.PageSpec {
  if (offline && next.kind !== 'receipt') return ui.offlinePage(offline)
  switch (next.kind) {
    case 'busy':
      return ui.bootPage()
    case 'queue':
      return ui.queuePage(state)
    case 'request':
      return ui.requestPage(
        next.item,
        state?.label ?? '',
        state?.spark ?? [],
        next.armed,
        state?.record ?? { right: 0, total: 0 },
      )
    case 'receipt':
      return ui.receiptPage(next.status, next.main, next.hint)
  }
}

/** Serialise bridge writes: a fast tap must not interleave two rebuilds. */
function enqueue(task: () => Promise<void>): Promise<void> {
  rendering = rendering.then(task).catch((error) => {
    console.error('[render]', (error as Error).message)
  })
  return rendering
}

async function pushImage(image: ui.PageImage): Promise<void> {
  const result = await withTimeout(
    bridge.updateImageRawData(
      new ImageRawDataUpdate({
        containerID: image.spec.containerID,
        containerName: image.spec.containerName,
        imageData: image.pixels,
      }),
    ),
    'image update',
  )
  if (result !== ImageRawDataUpdateResult.success) console.error('[ui] image failed:', result)
}

async function writePage(spec: ui.PageSpec): Promise<void> {
  const total = spec.texts.length + (spec.image ? 1 : 0)
  const imageObject = spec.image ? [spec.image.spec] : undefined
  try {
    if (!created) {
      const result = await withTimeout(
        bridge.createStartUpPageContainer(
          new CreateStartUpPageContainer({ containerTotalNum: total, textObject: spec.texts, imageObject }),
        ),
        'create page',
      )
      if (result !== 0) {
        console.warn('[ui] create failed, rebuilding instead:', result)
        await withTimeout(
          bridge.rebuildPageContainer(
            new RebuildPageContainer({ containerTotalNum: total, textObject: spec.texts, imageObject }),
          ),
          'rebuild page',
        )
      }
      created = true
      console.log('APP_READY')
    } else {
      const ok = await withTimeout(
        bridge.rebuildPageContainer(
          new RebuildPageContainer({ containerTotalNum: total, textObject: spec.texts, imageObject }),
        ),
        'rebuild page',
      )
      if (!ok) console.error('[ui] rebuild failed')
    }
    // A rebuilt container comes up empty, so the pixels follow every page write.
    if (spec.image) await pushImage(spec.image)
  } catch (error) {
    // The page state is unknown after a dropped ack, so force the next render to
    // create a fresh page rather than upgrading containers that may not exist.
    created = false
    throw error
  }
  lastTexts = new Map(spec.texts.map((t) => [t.containerID ?? 0, t.content ?? '']))
  wroteOffline = Boolean(offline)
  lastWriteAt = Date.now()
}

async function upgradeText(container: TextContainerProperty): Promise<void> {
  const id = container.containerID ?? 0
  const content = container.content ?? ''
  if (lastTexts.get(id) === content) return
  await withTimeout(
    bridge.textContainerUpgrade(
      new TextContainerUpgrade({ containerID: id, containerName: container.containerName, content }),
    ),
    'text upgrade',
  )
  lastTexts.set(id, content)
}

/**
 * A text upgrade carries content only, so it cannot move a border or add an
 * image: only same-shape screens may be patched in place.
 */
function needsRebuild(previous: Screen, next: Screen): boolean {
  if (previous.kind !== next.kind) return true
  return previous.kind === 'request' && next.kind === 'request' && previous.armed !== next.armed
}

function show(next: Screen): Promise<void> {
  const previous = screen
  screen = next
  return enqueue(async () => {
    const spec = specFor(next)
    if (created && !needsRebuild(previous, next) && !wroteOffline) {
      for (const container of spec.texts) await upgradeText(container)
      return
    }
    await writePage(spec)
  })
}

function brief(error: unknown): string {
  const message = error instanceof ApiError ? error.message : (error as Error).message
  return message.slice(0, 46)
}

/** An armed button that nobody confirms falls back, so a stray tap cannot linger. */
const ARMED_FOR_MS = 4_000

function armDisarm(id: string): void {
  if (armTimer) clearTimeout(armTimer)
  armTimer = setTimeout(() => {
    armTimer = null
    if (screen.kind === 'request' && screen.item.id === id && screen.armed) {
      void show({ ...screen, armed: false })
    }
  }, ARMED_FOR_MS)
}

function openRequest(item: ApprovalRequest): Promise<void> {
  // Tapping from the list is an explicit "show me" after a back.
  if (dismissedId === item.id) dismissedId = null
  return show({ kind: 'request', item, armed: false })
}

async function approve(item: ApprovalRequest): Promise<void> {
  if (armTimer) clearTimeout(armTimer)
  armTimer = null
  await show({ kind: 'receipt', status: 'SENDING', main: `${item.side} ${ui.orderSizeLabel(item)}`, hint: 'one moment' })
  try {
    const { fill } = await api.approve(item.id)
    // The order id is the exchange's own receipt: it is what a sceptic can check.
    // A paper fill has no exchange behind it, and says so.
    const filled = fill
      ? `${item.side === 'BUY' ? 'Bought' : 'Sold'} ${ui.trimQty(fill.executedQty)} ${fill.symbol.replace(/USDT$/, '')}` +
        `\n@ ${ui.trimUsdt(fill.avgPrice)} USDT` +
        (fill.orderId ? `\norder ${fill.orderId}` : '') +
        (fill.simulated ? '\nsimulated fill' : '')
      : 'Filled'
    await show({
      kind: 'receipt',
      status: fill?.simulated ? 'FILLED · SIM' : 'FILLED',
      main: filled,
      hint: 'tap to continue',
    })
  } catch (error) {
    await show({ kind: 'receipt', status: 'NOT SENT', main: `${item.side} rejected\n\n${brief(error)}`, hint: 'nothing changed' })
  }
  void poll()
}

async function refuse(item: ApprovalRequest): Promise<void> {
  if (armTimer) clearTimeout(armTimer)
  armTimer = null
  try {
    await api.decline(item.id)
    await show({ kind: 'receipt', status: 'REFUSED', main: `${item.side} ${ui.orderSizeLabel(item)}\n\nnot sent`, hint: 'tap to continue' })
  } catch (error) {
    await show({ kind: 'receipt', status: 'ERROR', main: brief(error), hint: 'tap to continue' })
  }
  void poll()
}

async function onTap(): Promise<void> {
  if (Date.now() - lastWriteAt < TAP_SETTLE_MS) return
  switch (screen.kind) {
    case 'queue':
      if (state?.pending.length) await openRequest(state.pending[0])
      else await poll()
      break
    case 'request':
      // Two taps, and only the second one sends. A stray tap from the host can
      // arm the button at worst; it can no longer place an order on its own.
      if (!screen.armed) {
        await show({ ...screen, armed: true })
        armDisarm(screen.item.id)
      } else {
        await approve(screen.item)
      }
      break
    case 'receipt':
      await show({ kind: 'queue' })
      break
    case 'busy':
      await poll()
      break
  }
}

async function poll(): Promise<void> {
  // A poll that never settles must not silence every poll after it: the screen
  // would freeze on whatever was drawn last, with no way back on hardware.
  if (pollingSince && Date.now() - pollingSince < POLL_STUCK_MS) return
  pollingSince = Date.now()
  try {
    state = await api.state()
    offline = null
    // A request the wearer sent back stays hidden until they tap to review it,
    // otherwise the next poll reopens it two seconds later and back does nothing.
    const next = state.pending[0]
    if (!next) dismissedId = null
    if (screen.kind === 'busy') await show({ kind: 'queue' })
    else if (screen.kind === 'queue') {
      if (next && next.id !== dismissedId) await openRequest(next)
      else await show({ kind: 'queue' })
    } else if (screen.kind === 'request') {
      // Answered or expired somewhere else: stop showing a question that is gone,
      // otherwise the next tap meets a 409 instead of the live request.
      const showing = screen.item.id
      if (!state.pending.some((item) => item.id === showing)) await show({ kind: 'queue' })
    }
  } catch (error) {
    offline = brief(error)
    if (screen.kind === 'busy' || screen.kind === 'queue') await show({ kind: 'queue' })
  } finally {
    pollingSince = 0
  }
}

function dismiss(screenWanted: Extract<Screen, { kind: 'request' }>): void {
  dismissedId = screenWanted.item.id
  void show({ kind: 'queue' })
}

function onScroll(eventType: OsEventTypeList | undefined): void {
  if (screen.kind !== 'request') return
  if (eventType === OsEventTypeList.SCROLL_BOTTOM_EVENT) void refuse(screen.item)
  else dismiss(screen)
}

/**
 * Refusing gets its own gesture because the touch strip's swipe directions
 * never arrived on hardware. A sustained press is a separate event the firmware
 * does deliver, and it is hard to do by accident.
 */
function onLongPress(): void {
  if (screen.kind === 'request') void refuse(screen.item)
}

function onDoubleTap(): void {
  const now = Date.now()
  if (now - lastDoubleTapAt < DOUBLE_SETTLE_MS) return
  lastDoubleTapAt = now
  if (screen.kind === 'request') {
    dismiss(screen)
    return
  }
  void bridge.shutDownPageContainer(1)
}

bridge.onEvenHubEvent((event) => {
  const sys = event.sysEvent
  if (sys) {
    if (sys.eventType === OsEventTypeList.DOUBLE_CLICK_EVENT) return onDoubleTap()
    if (sys.eventType === OsEventTypeList.LONG_PRESS_EVENT) return onLongPress()
    if (sys.eventType === OsEventTypeList.SCROLL_TOP_EVENT || sys.eventType === OsEventTypeList.SCROLL_BOTTOM_EVENT) {
      return onScroll(sys.eventType)
    }
    // SDK 0.0.16 delivers a single tap with eventType 0 omitted; eventSource is
    // the field that tells it apart from an empty event.
    if (sys.eventType === undefined && sys.eventSource !== undefined) void onTap()
    return
  }

  const text = event.textEvent
  if (!text) return
  if (text.eventType === OsEventTypeList.DOUBLE_CLICK_EVENT) return onDoubleTap()
  if (text.eventType === OsEventTypeList.LONG_PRESS_EVENT) return onLongPress()
  if (text.eventType === OsEventTypeList.SCROLL_TOP_EVENT || text.eventType === OsEventTypeList.SCROLL_BOTTOM_EVENT) {
    return onScroll(text.eventType)
  }
  if (text.eventType === OsEventTypeList.CLICK_EVENT || text.eventType === undefined) void onTap()
})

await show({ kind: 'busy' })
void poll()
setInterval(() => void poll(), POLL_MS)

// Redraw the request once a second so the deadline is live. Same-kind screens
// only upgrade changed text, which costs no rebuild and emits no synthetic tap.
setInterval(() => {
  if (screen.kind === 'request') void show(screen)
}, 1_000)
