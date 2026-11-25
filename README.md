# Countersign

Your trading bot asks your glasses for permission to place an order. You read two
lines, tap once, and it either goes through or it does not.

Built for **Heads Up: Even Realities Hackathon**, track **Exchanges & Stocks**.
Binance testnet only. No real funds, no financial advice.

## Why it exists

An automated strategy can place orders faster than you can watch it, and you do
not want to hand it the keys without a gate. Today that gate is a dashboard you
have to stare at, or nothing.

Countersign moves the gate to the one screen you are already wearing. The bot
asks, the glasses show one bounded question, and a tap is the answer. Everything
else (the strategy, the charts, the portfolio) stays off the display.

## What the wearer sees

**Idle.** Venue and available USDT, whether anything is waiting, and how many
requests were approved or refused today.

```
SPOT TESTNET · 9,980 USDT
1 waiting

tap to review
today: 4 yes · 2 no
```

**The request.** One order, its size, why the bot wants it, how long the offer
stands, and one button. Tap arms the button, and a second tap within four seconds
sends it. Hold refuses. Double tap leaves it for later. The clock ticks once a
second and is the reason to act now: at zero the request dies and nothing is sent.

```
APPROVAL · SPOT TESTNET
Sell 50 USDT
market · RSI 27.1 under 30
[ Tap to send ]        -> [ Tap again to send ]
rule: 4 of 8 right
75s left
hold = no · double tap = later
```

The `rule:` line is the strategy's own record: for its last eight signals, did
price move the way the signal said five minutes later. It is counted from public
candles and the queue history, so it measures the rule rather than the account.

**The receipt.** What actually filled, read back from the exchange.

```
FILLED
Bought 0.000918 BTC
@ 54,465 USDT
tap to continue
```

## The rules the app keeps

1. **Two taps to send.** The first arms the button and it disarms itself after
   four seconds, so a stray tap from the host can only ever arm it. Hold
   refuses, double tap leaves the request pending, and a tap that lands while the
   page is still being drawn is dropped.
2. **One answer per request.** An id moves from pending to filled, refused or
   expired exactly once. A second tap on the same request gets a 409, not a
   second order.
3. **Bounded.** The queue refuses anything above `MAX_NOTIONAL`. The server
   floors quantities to the exchange step size and rejects orders it cannot fill.
4. **Testnet or nothing.** Every request re-checks its hostname against an exact
   allowlist. A lookalike domain or a production URL cannot be used.
5. **No background.** Even G2 shows one app at a time, so the app polls while it
   is open and says nothing when it is not. It never claims to alert you.
6. **The key never reaches the glasses.** It lives in the backend process and is
   used to sign requests there. The WebView holds a shared bearer token only.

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
exchange. It is for showing the flow when testnet cannot be reached from the
machine you are on: prices come from a fixed series, fills happen locally, and
every fill is marked `simulated`, so the receipt reads `FILLED · SIM` and the
header reads `PAPER · SIM`. Nothing it does touches Binance, and it needs no
keys. Every other command is unchanged, so the queue, the taps, the countdown
and the Telegram messages are the same code path as a real run.

The queue is saved to `var/queue.json` after every transition, so restarting
the backend keeps the pending request and the day's counts instead of resetting
them. An order that was mid-flight when the process died comes back `failed`,
never `pending`: it may or may not have reached the exchange, so it is not
offered for a second approval. `QUEUE_STATE_FILE` moves the file if you need to.

### Telegram control (optional)

A remote for the stand-in strategy, not a second gate. Put `TELEGRAM_BOT_TOKEN`
(from @BotFather) and your own `TELEGRAM_CHAT_ID` in `.env`, then `npm run tg`.
It long-polls, so a laptop with no public HTTPS endpoint still works, and it
ignores every chat except the ids you listed.

```
/status                 balance, what is waiting, today's tally
/stage buy 50 RSI       ask for an order — it still needs a tap on the glasses
/stage sell 0.001
/pause  /resume         start or stop the automatic signals
```

It posts the request to the chat the moment it is staged — what was asked, the
reason, and that only a tap on the glasses can answer it — then posts each fill,
refusal and expiry back to the chat. It cannot approve
anything: `/api/approve` is never called from the bot, because the answer is
supposed to come from the glasses.

`VENUE=spot` uses `testnet.binance.vision`. `VENUE=futures` uses
`testnet.binancefuture.com`. Spot buys are sized in USDT (`quoteOrderQty`);
sells and all futures orders are sized in base quantity.

## Tests

```bash
npm test
```

Covers the queue only: staging, the single-use claim, refusal, the notional cap,
expiry with an injected clock, and the pending limit. It does not touch the
network.

## What is real, and what is a stand-in

- **Real:** order placement and account reads against Binance testnet, the
  approval queue, the token gate, the host allowlist, the G2 screens and input.
- **Strategy:** `bot/strategy.mjs` reads RSI(14) on 1-minute closes from the
  exchange and asks when the reading crosses 30 (buy) or 70 (sell). Real
  arithmetic, no backtest, not advice. It is deliberately simple. The reason on
  the glasses is the number it actually saw.
- **Stand-in:** `bot/signal.mjs`, used by the CLI in `bot/stage.mjs`, still
  alternates canned reasons. Anything else can post to `POST /api/requests`.
- **Stand-in:** `server/paper.mjs` (`VENUE=paper`, `npm run demo`) fills orders
  on this machine against a fixed price series. It exists because Binance's
  testnet is often unreachable from a home connection, and a demo where the
  confirm button answers with a timeout shows the failure path, not the product.
  Every fill it returns carries `simulated: true` and the screens say so; no
  output from the paper venue is presented as an exchange fill.
- **Add-on:** `bot/telegram.mjs` is a control surface over the same strategy: it
  can ask, report, and look up an order id, and it can never approve. The core
  integration is Binance, which is what the Exchanges & Stocks track asks for;
  Telegram is a convenience layer and claims no track prize.
- **Not built:** voice. The G2 gives raw microphone PCM and the SDK ships no
  speech-to-text, so a voice answer would need a hosted model. A half-wired mic
  is worse than none, so the interaction is tap-only.
- **Not built:** transfers between wallets. Binance testnet does not serve the
  `/sapi/` endpoints that move funds between spot and margin, so the
  "move 500 from spot to margin" example in the track rules cannot be demoed
  there. Orders can, and orders are what this app sends.

## Built during the hackathon

Every file in this repository was written between 23 and 29 November 2026. The
only pre-existing code is the published Even Hub SDK and CLI, Vite, and
TypeScript. `bot/stage.mjs` existed on day one as a throwaway stand-in and is
labelled as such above.
