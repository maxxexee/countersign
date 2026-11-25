/**
 * Telegram control surface for the stand-in strategy.
 *
 * Outbound only: the bot can ask the backend for approval and report what the
 * wearer decided, but it can never approve anything itself. The gate stays on
 * the glasses, which is the whole point of the app.
 *
 * Long polling is deliberate: a laptop behind a home router has no public
 * HTTPS endpoint to give a webhook, and getUpdates needs neither.
 *
 *   npm run tg        (needs TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env)
 */
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { loadEnv } from '../server/binance.mjs'
import { sizeLabel } from './signal.mjs'
import { closesOf, decide, reading } from './strategy.mjs'

const env = { ...loadEnv(), ...process.env }
const API_PORT = Number(env.PORT ?? 8787)
const API_TOKEN = env.API_TOKEN ?? ''
const BOT_TOKEN = env.TELEGRAM_BOT_TOKEN ?? ''
const OWNER_IDS = String(env.TELEGRAM_CHAT_ID ?? '')
  .split(',')
  .map((id) => id.trim())
  .filter(Boolean)
const SYMBOL = (env.SYMBOL ?? 'BTCUSDT').toUpperCase()
const SCAN_INTERVAL_MS = Number(env.TELEGRAM_SCAN_MS ?? 15_000) || 15_000
const WATCH_MS = 3_000
const RESOLVED = new Set(['filled', 'declined', 'failed', 'expired'])

const HELP = [
  'Countersign — the glasses are the gate, this chat is the remote.',
  '',
  '/status                 balance, what is waiting, today',
  '/scan                   read RSI on 1m now, ask if it crossed',
  '/stage buy 50 [reason]  ask for a 50 USDT buy, no analysis',
  '/stage sell 0.001 [why] ask for a 0.001 BTC sell, no analysis',
  '/order 17428001         ask binance what happened to an order',
  '/demo                   ask every 15s, no threshold, for recording',
  '/pause                  stop automatic scans',
  '/resume                 scan every 15s again',
  '',
  'Signal: RSI(14) on 1m closes, buy under 30, sell over 70.',
  'Nothing executes until it is approved on the glasses.',
].join('\n')

/** Telegram only autocompletes what it has been told about. */
const COMMANDS = [
  { command: 'status', description: 'balance, what is waiting, today' },
  { command: 'scan', description: 'read RSI on 1m and ask if it crossed' },
  { command: 'stage', description: 'ask for a trade, e.g. /stage buy 50' },
  { command: 'order', description: 'check one order id at binance' },
  { command: 'demo', description: 'ask every 15s for recording' },
  { command: 'pause', description: 'stop automatic scans' },
  { command: 'resume', description: 'scan every 15s again' },
  { command: 'help', description: 'this list' },
]

/**
 * Parse one chat message into something the loop can act on. Pure, so the
 * parsing rules are testable without a network or a bot token.
 */
export function parseCommand(text, { symbol = 'BTCUSDT' } = {}) {
  const raw = String(text ?? '').trim()
  if (!raw.startsWith('/')) return { name: 'unknown', error: 'commands start with /' }
  const [head, ...args] = raw.split(/\s+/)
  const name = head.slice(1).split('@')[0].toLowerCase()

  if (name === 'stage') {
    const side = (args[0] ?? '').toUpperCase()
    if (side !== 'BUY' && side !== 'SELL') {
      return { name, error: 'usage: /stage buy 50 [reason] — or /stage sell 0.001 [reason]' }
    }
    const amount = Number(args[1])
    if (!Number.isFinite(amount) || amount <= 0) {
      return { name, error: 'the amount must be a positive number, e.g. /stage buy 50' }
    }
    const reason = args.slice(2).join(' ').slice(0, 60)
    const body =
      side === 'BUY'
        ? { symbol, side, quoteAmount: amount, reason: reason || 'asked from telegram' }
        : { symbol, side, qty: amount, reason: reason || 'asked from telegram' }
    return { name, body }
  }

  if (name === 'order') {
    const orderId = (args[0] ?? '').trim()
    if (!/^\d{1,20}$/.test(orderId)) return { name, error: 'usage: /order 17428001 — the numeric id from a receipt' }
    return { name, orderId }
  }

  if (name === 'demo') {
    const mode = (args[0] ?? '').toLowerCase()
    if (mode && mode !== 'on' && mode !== 'off') return { name, error: 'usage: /demo, /demo on or /demo off' }
    return { name, mode: mode || null }
  }

  if (['status', 'scan', 'pause', 'resume', 'help'].includes(name)) return { name }
  return { name: 'unknown', error: `unknown command /${name}` }
}

/** The chat summary of what the wearer sees on the glasses. */
export function formatStatus(state, { paused = true, intervalMs = 0 } = {}) {
  const usdt = (state.balances ?? []).find((row) => row.asset === 'USDT')?.free ?? 0
  const counts = state.counts ?? {}
  const pending = state.pending?.length ?? 0
  return [
    `${state.label ?? 'NOT CONNECTED'} · ${Number(usdt).toLocaleString('en-US', { maximumFractionDigits: 2 })} USDT`,
    pending ? `${pending} waiting for a tap on the glasses` : 'nothing waiting',
    `today: ${counts.approved ?? 0} yes · ${counts.declined ?? 0} no · ${counts.expired ?? 0} expired`,
    paused ? 'auto signals: paused' : `auto signals: every ${Math.round(intervalMs / 1000)}s`,
  ].join('\n')
}

/** "BUY 50 USDT BTCUSDT": the same order line in the chat and on the glasses. */
export function orderLine(item) {
  const size =
    item.quoteAmount !== null && item.quoteAmount !== undefined
      ? `${item.quoteAmount} USDT`
      : `${item.qty} ${String(item.symbol).replace(/USDT$/, '')}`
  return `${item.side} ${size} ${item.symbol}`
}

/** The push itself: what was asked, why, and that only a tap can answer it. */
export function describeAsk(item) {
  return `ASK · ${orderLine(item)}\n${item.reason || 'strategy signal'}\nwaiting for a tap on the glasses`
}

/** One line per finished request, so the chat matches the receipt screen. */
export function describeOutcome(item) {
  const order = orderLine(item)

  if (item.status === 'filled') {
    const fill = item.fill ?? {}
    const parts = [fill.simulated ? 'SIM FILLED' : 'FILLED', order]
    if (fill.avgPrice) parts.push(`@ ${Number(fill.avgPrice).toLocaleString('en-US')}`)
    if (fill.orderId) parts.push(`(order ${fill.orderId})`)
    return parts.join(' · ')
  }
  if (item.status === 'declined') return `REFUSED · ${order}`
  if (item.status === 'expired') return `EXPIRED · ${order}`
  if (item.status === 'failed') return `FAILED · ${order} — ${item.error ?? 'unknown error'}`
  return `${String(item.status).toUpperCase()} · ${order}`
}

/** The exchange's own record of one order, so a receipt can be checked. */
export function formatOrder(order) {
  const price =
    Number(order.avgPrice) > 0
      ? ` @ ${Number(order.avgPrice).toLocaleString('en-US', { maximumFractionDigits: 2 })}`
      : ''
  return [
    `${order.status} · ${order.side} ${order.symbol}`,
    `${order.executedQty} filled${price}`,
    `order ${order.orderId} · read from binance`,
  ].join('\n')
}

/**
 * Read the last candle, decide, and stage only if the reading crossed. Both the
 * timer and /scan go through here so they can never disagree, and `seen` stops
 * one candle being asked about twice by the timer.
 */
export async function scanAndAsk(api, { symbol = SYMBOL, force = false, demo = false, seen = new Set() } = {}) {
  const query = `?symbol=${encodeURIComponent(symbol)}&interval=1m&limit=60`
  const { klines } = await api(`/api/candles${query}`)
  const closes = closesOf(klines)
  const view = reading(closes)
  if (!view) return 'not enough candles from the exchange yet, nothing asked'

  // Demo cadence: ask every scan with the live reading, no threshold claim, so
  // the recorder is not waiting on the market. One question at a time, so an
  // unanswered request stops the run instead of stacking a pile of them.
  if (demo) {
    const state = await api('/api/state')
    if (state.pending?.length) return 'demo: still waiting on the last ask'
    const buy = view.value < 50
    const body = buy
      ? { symbol, side: 'BUY', quoteAmount: 50, reason: `RSI ${view.value.toFixed(1)} on 1m` }
      : { symbol, side: 'SELL', qty: 0.001, reason: `RSI ${view.value.toFixed(1)} on 1m` }
    const { request: staged } = await api('/api/requests', body)
    return `asked · ${staged.side} ${sizeLabel(body)} ${staged.symbol}\n${staged.reason} — waiting for a tap`
  }

  const signal = decide(closes)
  if (!signal) return `no setup · RSI ${view.value.toFixed(1)}, ${view.zone}\nnothing asked`

  // One signal per candle: the timer must not ask twice about the same close.
  const key = String(klines[klines.length - 1]?.[0] ?? '')
  if (!force && seen.has(key)) return `already asked about this candle · RSI ${view.value.toFixed(1)}`
  seen.add(key)

  const { request: staged } = await api('/api/requests', { symbol, ...signal })
  return `signal · ${staged.side} ${sizeLabel({ ...signal, symbol })} ${staged.symbol}\n${staged.reason} — waiting for a tap`
}

/**
 * One command in, one reply out. Transport is injected so the same dispatch can
 * be driven from Telegram, from a local console, or from a test.
 */
export async function runCommand(
  text,
  {
    reply,
    api = request,
    pausedNow = () => true,
    pause = () => {},
    resume = () => {},
    scan = null,
    demoNow = () => false,
    setDemo = () => {},
    symbol = SYMBOL,
    intervalMs = SCAN_INTERVAL_MS,
  } = {},
) {
  const command = parseCommand(text, { symbol })
  if (command.error) return reply(command.error)

  switch (command.name) {
    case 'help':
      return reply(HELP)
    case 'status': {
      const state = await api('/api/state')
      return reply(formatStatus(state, { paused: pausedNow(), intervalMs }))
    }
    case 'stage': {
      const { request: staged } = await api('/api/requests', command.body)
      return reply(
        `asked ${staged.side} ${sizeLabel(command.body)} ${staged.symbol}\n(${staged.reason}) — waiting for a tap`,
      )
    }
    case 'scan':
      return reply(
        await (scan
          ? scan({ force: true, demo: demoNow() })
          : scanAndAsk(api, { symbol, force: true, demo: demoNow() })),
      )
    case 'demo': {
      const on = command.mode === 'on' ? true : command.mode === 'off' ? false : !demoNow()
      setDemo(on)
      if (on) resume()
      return reply(
        on
          ? `demo cadence on: one ask every ${Math.round(intervalMs / 1000)}s with the live RSI\n/demo off to go back to 30/70 crossings`
          : 'demo cadence off, back to 30/70 crossings',
      )
    }
    case 'order': {
      const order = await api(`/api/order?id=${encodeURIComponent(command.orderId)}&symbol=${encodeURIComponent(symbol)}`)
      return reply(formatOrder(order.order))
    }
    case 'pause':
      pause()
      return reply('automatic signals paused. /resume to restart them.')
    case 'resume':
      resume()
      return reply(`automatic signals on, every ${Math.round(intervalMs / 1000)}s`)
    default:
      return reply('unknown command. /help')
  }
}

async function request(path, body) {
  const response = await fetch(`http://127.0.0.1:${API_PORT}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${API_TOKEN}` },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  })
  const json = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(json.message ?? `HTTP ${response.status}`)
  return json
}

async function telegram(method, payload, timeoutMs = 20_000) {
  const response = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const json = await response.json().catch(() => ({}))
  if (!json.ok) throw new Error(json.description ?? `telegram ${method} failed (${response.status})`)
  return json.result
}

const send = (chatId, text) => telegram('sendMessage', { chat_id: chatId, text })

export async function main() {
  if (!BOT_TOKEN) {
    console.error('TELEGRAM_BOT_TOKEN is missing. BotFather gives you one; put it in .env')
    process.exit(1)
  }
  if (!API_TOKEN) {
    console.error('API_TOKEN is missing in .env')
    process.exit(1)
  }
  // No owner yet: run in pairing mode so the first message reveals the chat id
  // instead of the bot refusing to start with no way to learn it.
  const pairing = OWNER_IDS.length === 0

  const me = await telegram('getMe', {})
  console.log(`telegram bot @${me.username} polling`)
  // Non-fatal: the commands already work when typed, only the menu is missing.
  await telegram('setMyCommands', { commands: COMMANDS }).catch((error) =>
    console.warn(`  could not register command menu: ${error.message}`),
  )
  if (pairing) {
    console.log('  pairing mode: message the bot, it will reply with your chat id')
    console.log('  put that id in TELEGRAM_CHAT_ID and restart to arm the commands')
  } else {
    console.log(`  owners ${OWNER_IDS.join(', ')}`)
  }
  console.log(`  backend http://127.0.0.1:${API_PORT} · ${SYMBOL}`)

  let paused = true
  let demo = false
  const seen = new Set()
  const scan = ({ force, demo: demoScan = demo }) =>
    scanAndAsk(request, { symbol: SYMBOL, force, demo: demoScan, seen })
  let offset = 0
  let autoTimer = null
  // Everything resolved before this run is history: report it never, so a
  // restart does not replay yesterday's fills into the chat.
  const startedAt = Date.now()
  const notified = new Set()
  const asked = new Set()

  const askAuto = async () => {
    try {
      console.log(`scan: ${(await scan({ force: false })).replace(/\n/g, ' | ')}`)
    } catch (error) {
      console.error(`scan failed: ${error.message}`)
    }
  }

  const startAuto = () => {
    if (autoTimer) return
    autoTimer = setInterval(() => void askAuto(), SCAN_INTERVAL_MS)
  }
  const stopAuto = () => {
    if (!autoTimer) return
    clearInterval(autoTimer)
    autoTimer = null
  }

  async function handle(message) {
    const chatId = message?.chat?.id
    const text = message?.text ?? ''

    if (pairing) {
      console.log(`pairing: chat id ${chatId} (${message?.from?.username ?? 'no username'})`)
      return send(chatId, `your chat id is ${chatId}\nput it in TELEGRAM_CHAT_ID and restart the bot`)
    }

    if (!OWNER_IDS.includes(String(chatId))) {
      console.warn(`ignored ${chatId}: not an owner id`)
      return
    }

    return runCommand(text, {
      reply: (out) => send(chatId, out),
      api: request,
      pausedNow: () => paused,
      scan,
      demoNow: () => demo,
      setDemo: (on) => {
        demo = on
      },
      pause: () => {
        paused = true
        stopAuto()
      },
      resume: () => {
        paused = false
        startAuto()
        // Do not wait a whole interval to find out whether a signal is sitting there.
        void askAuto()
      },
    })
  }

  async function pollUpdates() {
    for (;;) {
      try {
        // Telegram holds this connection open for `timeout` seconds, so the
        // client must wait longer than that or every poll aborts at the edge.
        const updates = await telegram(
          'getUpdates',
          { offset, timeout: 25, allowed_updates: ['message'] },
          35_000,
        )
        for (const update of updates ?? []) {
          offset = update.update_id + 1
          const message = update.message
          if (!message) continue
          await handle(message).catch((error) => {
            console.error(`reply failed: ${error.message}`)
          })
        }
      } catch (error) {
        // Telegram hiccups and laptop sleep are normal; back off and keep going.
        console.error(`poll failed: ${error.message}`)
        await new Promise((resolve) => setTimeout(resolve, 3_000))
      }
    }
  }

  async function watchDecisions() {
    let busy = false
    for (;;) {
      if (!busy) {
        busy = true
        try {
          const state = await request('/api/state')
          // The push: a request that is waiting now appears in the chat at the
          // same moment it appears on the glasses, not only once it is answered.
          for (const item of state.pending ?? []) {
            if (asked.has(item.id)) continue
            asked.add(item.id)
            if ((item.stagedAt ?? 0) < startedAt) continue
            const line = describeAsk(item)
            console.log(`asked: ${line.replace(/\n/g, ' | ')}`)
            // Loud on failure: a push nobody received looks exactly like one
            // nobody read, and the demo depends on the chat matching the glasses.
            for (const chatId of OWNER_IDS) {
              await send(chatId, line).catch((error) => console.error(`ask push failed: ${error.message}`))
            }
          }
          for (const item of state.recent ?? []) {
            if (!RESOLVED.has(item.status) || notified.has(item.id)) continue
            // Expiry has no resolvedAt, so its deadline stands in for one.
            const at = item.resolvedAt ?? item.expiresAt ?? item.stagedAt ?? 0
            notified.add(item.id)
            if (at < startedAt) continue
            const line = describeOutcome(item)
            console.log(`notified: ${line}`)
            for (const chatId of OWNER_IDS) await send(chatId, line).catch(() => {})
          }
        } catch (error) {
          console.error(`state watch failed: ${error.message}`)
        } finally {
          busy = false
        }
      }
      await new Promise((resolve) => setTimeout(resolve, WATCH_MS))
    }
  }

  process.on('SIGINT', () => {
    stopAuto()
    console.log('\nstopped')
    process.exit(0)
  })

  await Promise.all([pollUpdates(), watchDecisions()])
}

/**
 * Local console: the same dispatch, the same backend, no Telegram. Useful for
 * trying a command before trusting it in the chat, and for CI.
 */
async function consoleMode() {
  if (!API_TOKEN) {
    console.error('API_TOKEN is missing in .env')
    process.exit(1)
  }
  let paused = true
  let demo = false
  let chain = Promise.resolve()
  const say = (text) => console.log(`\n${text}\n`)
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY })

  console.log(`console mode: replies print here, orders go to the real API (${SYMBOL})`)
  rl.on('line', (line) => {
    const text = line.trim()
    if (!text) return
    if (text === '/quit') {
      rl.close()
      return
    }
    // Sequential, so two commands cannot interleave their replies.
    chain = chain.then(() =>
      runCommand(text, {
        reply: say,
        pausedNow: () => paused,
        demoNow: () => demo,
        setDemo: (on) => (demo = on),
        pause: () => (paused = true),
        resume: () => (paused = false),
      }).catch((error) => console.error(`failed: ${error.message}`)),
    )
  })
  rl.on('close', () => {
    void chain.then(() => process.exit(0))
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const run = process.argv.includes('--console') ? consoleMode() : main()
  void run.catch((error) => {
    console.error(`telegram bot failed: ${error.message}`)
    process.exit(1)
  })
}
