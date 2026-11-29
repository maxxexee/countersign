# Countersign

Your trading bot asks your glasses for permission to place an order. You read
three lines, tap once, and it either goes through or it does not.

Binance testnet only. No real funds, no financial advice.

## What this is

A gate, not a terminal. The app shows one bounded question at a time: what the
bot wants to do, why, how long the offer stands, and one button. The strategy,
the candles, the portfolio and the news stay off the display.

The bot stages the question and reports the answer. It has no code path that
approves anything: it calls four endpoints (`/api/candles`, `/api/state`,
`/api/requests`, `/api/order`) and `/api/approve` is not one of them. The answer
comes from a tap on the glasses, or it does not come at all.

## Why the answer belongs on the display

A 576x288 monochrome screen in peripheral vision is a bad place to read a chart
and a good place to answer one question. Three properties of the hardware decide
the design:

- **Glance budget.** The wearer is looking through the display, not at it.
  Anything that needs more than a few seconds of reading is a phone task worn on
  the face.
- **Ambient input.** Taps arrive while the wearer is doing something else. A
  single tap cannot be trusted to send an order, so sending takes two.
- **One app at a time.** Even G2 shows one app per page and nothing in the
  background. The app therefore never claims to alert you, and it never says a
  request is waiting when it cannot be seen.

## What the wearer sees

**Idle.** Venue, spendable cash, whether anything is waiting, and today's tally.

```
SPOT TESTNET · 9,980 USDT cash
0.99723 BTC · worth 59,040 USDT
1 waiting
tap to review
today: 4 yes · 2 no
```

**The request.** One order, its size, the reason the bot gave, how long the offer
stands, and one button. The reason is whatever string the caller posted, so a
real desk can explain itself in its own words.

```
APPROVAL · SPOT TESTNET
Buy 50 USDT
market · RSI 27.9 · 3 red 1m
[ Tap to send ]        -> [ Tap again to send ]
rule: 4 of 8 right
103s left
hold = no · double tap = later
```

**The receipt.** What the venue said, read back rather than assumed.

```
FILLED
Bought 0.00085 BTC
@ 58,317 USDT
order 1
tap to continue
```

## Invariants

Each one is enforced in code, and each one is there because of a way this
breaks when it is not.

1. **Two taps to send.** The first arms the button; it disarms itself after 4
   seconds, so a stray tap can only ever arm it. Hold refuses, double tap leaves
   the request pending, and a tap that lands while the page is still being drawn
   is dropped.
2. **One answer per request.** An id leaves `pending` exactly once, for `filled`,
   `refused` or `expired`. A second tap gets a 409, not a second order.
3. **The offer expires.** 120 seconds by default, counted down on screen. At zero
   the request is dead and nothing is sent. A question that can be answered hours
   later is a stale question.
4. **Bounded size.** The queue refuses anything above `MAX_NOTIONAL` (500 USDT by
   default), and the server floors quantities to the venue's step size instead of
   letting the exchange round them.
5. **Bounded queue.** Five pending requests. Six would start dropping the one the
   wearer is looking at.
6. **Exact host.** Every venue call re-checks its hostname against an allowlist.
   A lookalike domain or a production URL cannot be addressed, whatever the
   environment says.
7. **Crash means failed, not pending.** An order that was in flight when the
   process died comes back `failed`, because it may or may not have reached the
   venue. It is never offered for a second approval.
8. **The key never reaches the glasses.** It lives in the backend process and
   signs there. The WebView holds a shared bearer token and can only ask the
   backend to act.

## Architecture

Small modules with one job each, so the queue can be reasoned about without the
network and the screens can be reasoned about without the queue.

| Path | Job |
|---|---|
| `server/queue.mjs` | The state machine: stage, claim once, refuse, expire, cap, persist. Pure logic, injected clock. |
| `server/binance.mjs` | Venue adapter: signing, allowlist, timeouts, retries, candles, account reads. |
| `server/paper.mjs` | The same surface as the adapter, filled locally, every fill marked `simulated`. |
| `server/index.mjs` | HTTP edge: token gate, routes, serialised transitions, snapshot cache, rule record. |
| `src/main.ts` | Screen state machine: poll, taps, arm timer, transitions. |
| `src/screens.ts`, `src/chart.ts` | Layout and the one sparkline. No state. |
| `bot/strategy.mjs` | The stand-in rule: RSI(14) on 1 minute closes. |
| `bot/telegram.mjs` | Control surface and notification channel. Never the gate. |

The trust boundary is the HTTP edge. Everything on the glasses is untrusted
input, including its taps, so ordering, expiry and single use are decided on the
server where the clock is not the client's.

Polling is 2 seconds while a screen is open. Reads are cached and refreshed out
of band (accounts and candles for 60 seconds, warmed every 25 seconds), so a slow
venue turns into a slow refresh, not a slow screen.

## When things fail

- **Venue unreachable.** The server times out at 10 seconds, the client at 8, and
  the queue records `failed` with the reason. The receipt says the order was not
  sent, because nothing proves it was. This path was exercised for real: the
  testnet was unreachable from the build machine for a full day, and the honest
  answer was a timeout on the glasses rather than a fabricated fill.
- **Process dies mid-order.** See invariant 7. Restoring the queue never
  resurrects a `pending` request whose order may exist.
- **Fresh fill, stale balance.** Right after an approval the first poll can serve
  the pre-order snapshot while it refreshes. The receipt carries the fill, so the
  answer to "did it go through" is the receipt, not the balance line.

## Run it

```bash
npm install
npm install -g @evenrealities/evenhub-simulator   # only needed for the simulator
cp .env.example .env      # fill in testnet keys, then: openssl rand -hex 16 for API_TOKEN
node server/binance.mjs   # prints which venue the key belongs to
npm run api               # backend on 127.0.0.1:8787
npm run bot               # stand-in strategy, asks every 90s
npm run tg                # optional Telegram control bot (see below)
npm run dev:web           # app on http://localhost:5173
npm run sim               # Even Hub simulator against that URL
npm run pack              # builds and stamps out.ehpk
```

`npm run demo` starts the same backend against the paper venue instead of an
exchange. Prices come from a fixed series, fills happen on this machine, and
every fill carries `simulated: true`, so the receipt reads `FILLED · SIM` and the
header reads `PAPER · SIM`. It needs no keys and touches no exchange. The queue,
the taps, the countdown and the Telegram messages are the same code path as a
real run; only the venue differs.

`app.json` whitelists `http://localhost:8787`, so the packaged `.ehpk` talks to a
backend on your machine. There is no hosted endpoint.

The queue persists to `var/queue.json` after every transition, so restarting the
backend keeps the pending request and the day's counts. `QUEUE_STATE_FILE` moves
the file.

### Telegram control (optional)

A remote for the stand-in strategy, not a second gate. Put `TELEGRAM_BOT_TOKEN`
(from @BotFather) and your own `TELEGRAM_CHAT_ID` in `.env`, then `npm run tg`.
It long-polls, so a laptop with no public HTTPS endpoint still works, and it
ignores every chat except the ids you listed.

```
/status                 balance, what is waiting, today's tally
/stage buy 50 RSI       ask for an order, which still needs a tap on the glasses
/stage sell 0.001
/pause  /resume         start or stop the automatic signals
```

It posts the request the moment it is staged, with the reason and a note that
only a tap can answer it, then posts each fill, refusal and expiry. That makes
the chat a log of what the glasses were asked, which is the part a dashboard
never gives you.

Venues: `VENUE=spot` uses `testnet.binance.vision`, `VENUE=futures` uses
`testnet.binancefuture.com`, `VENUE=paper` uses the local series. Spot buys are
sized in USDT (`quoteOrderQty`); sells and futures orders are sized in base
quantity.

## Tests

```bash
npm test
```

47 tests over the queue, persistence, the rule, holdings and the Telegram
formatting: staging, the single-use claim, refusal, the notional cap, expiry with
an injected clock, the pending limit, restart recovery and the group-log rules.
They do not touch the network, and they run in about 150 ms.

## What is real, and what is a stand-in

- **Real:** order placement and account reads against Binance testnet, the
  approval queue and its persistence, the token gate, the host allowlist, the G2
  screens and input, the arm timer and the countdown.
- **Rule:** `bot/strategy.mjs` reads RSI(14) on 1 minute closes and asks when the
  reading crosses 30 or 70. Real arithmetic, no backtest, not advice. The reason
  on the glasses is the number it actually saw.
- **Stand-in:** `bot/signal.mjs`, used by `bot/stage.mjs`, alternates canned
  reasons so the demo is repeatable. Anything else can post to
  `POST /api/requests`.
- **Stand-in:** `server/paper.mjs` (`VENUE=paper`) fills locally against a fixed
  series. It exists because a confirm button that answers with a timeout shows
  the failure path, not the product. Its output is always labelled simulated.
- **Add-on:** `bot/telegram.mjs` reports and stages, and cannot approve.

## Not built, on purpose

- **Voice.** The G2 exposes raw microphone PCM and the SDK ships no speech to
  text, so a voice answer needs a hosted model round trip. The gate's whole value
  is that answering it is instant and unambiguous; a half-wired mic is worse than
  a tap.
- **Spot to margin transfers.** Binance testnet does not serve the `/sapi/`
  endpoints that move funds between wallets, so a spot to margin prompt cannot
  be executed there. Orders can, and orders are what this app sends.
- **Charts, news, portfolio detail.** They belong to the bot's dashboard. Every
  pixel spent on them is a pixel not spent on the question.
