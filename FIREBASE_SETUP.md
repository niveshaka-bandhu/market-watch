# Connecting Firebase

Nothing changes in the app until you complete step 5. While `js/firebase-config.js` still says
`YOUR_API_KEY`, no Firebase code is downloaded and the sign-in box stays hidden.

## 1. Create the project
console.firebase.google.com -> Add project. The free Spark plan covers everything here. A Spark project
that exceeds its free daily quota stops serving requests until the quota resets; it does not bill you.

## 2. Turn on sign-in
Build -> Authentication -> Get started -> Sign-in method. Enable **Google** (choose a support email) and
**Anonymous** (for "Play as guest").

Then Authentication -> Settings -> **Authorized domains** -> add `YOUR-USERNAME.github.io`.
(Skipping this is the usual cause of "This site's domain isn't authorized".)

## 3. Create the database
Build -> Firestore Database -> Create database -> pick a region (asia-south1 / Mumbai is closest) ->
**Production mode**.

## 4. Publish the rules
Easiest: Firestore -> **Rules** tab -> paste the whole of `firestore.rules` -> Publish.

CLI alternative (from the project root):
```
npx firebase-tools login
npx firebase-tools use YOUR_PROJECT_ID
npx firebase-tools deploy --only firestore:rules
```

## 5. Connect the app
Project settings -> General -> Your apps -> add a **Web** app (</>) -> copy the config values into
`js/firebase-config.js` (`apiKey`, `authDomain`, `projectId`, `appId`), upload it with the other files,
and reload. A "Sign in to sync..." box appears above the footer.

These values are not secrets. They are sent to every visitor by design.

## 6. Lock the API key to your site
Google Cloud console -> APIs & Services -> Credentials -> the **Browser key** Firebase created ->
Application restrictions -> **Websites** -> add both:
```
https://YOUR-USERNAME.github.io/*
https://YOUR_PROJECT_ID.firebaseapp.com/*
```
The second one is needed for the Google sign-in popup. Leave API restrictions at their defaults.

## 7. Test the rules before trusting them
I could not run Firestore's rules engine where I wrote them, so run this once on your own computer
(needs Node and a recent Java for the emulator):
```
npm --prefix rules-tests install
npx --prefix rules-tests firebase emulators:exec --only firestore --project demo-quant "npm --prefix rules-tests test"
```
52 tests cover ownership, field validation, the mock-trade arithmetic and the leaderboard. All should pass.
You can also use the **Rules Playground** in the console for single requests.

## Your data layout
| Path | Who | What |
|---|---|---|
| `users/{uid}` | owner | profile |
| `users/{uid}/watchlist/{SYMBOL}` | owner | watchlist + note |
| `users/{uid}/holdings/{SYMBOL}` | owner | real portfolio: qty, average cost |
| `users/{uid}/transactions/{id}` | owner | trade records (rules and data layer exist; no screen uses them) |
| `users/{uid}/alerts/{id}` | owner | price alerts (`triggeredAt` is server-only) |
| `mock/{uid}`, `mock/{uid}/orders/{id}` | owner | mock account (cash, `locked` collateral for shorts, positions keyed `SYMBOL` for longs and `SYMBOL:SHORT` for shorts) and its order ledger |
| `mock/{uid}/exits/{SYMBOL:LONG or SHORT}` | owner | automatic exits: target / stop / trailing stop / sell date |
| `mock/{uid}/pending/{id}` | owner | waiting orders: limit, AMO, good-till-a-date |
| `leaderboard/{uid}` | anyone signed in reads, Google users write their own | public scores |
| `quotes/{SYMBOL}` | anyone signed in reads, nobody writes | for strict mode, below |

## What the rules do not protect against
- **Invented prices in mock trading.** The rules re-do the cash and position arithmetic, so balances can't be
  edited by hand, but they can't know the real market price. Someone can still "buy" at a price they made up,
  and leaderboard equity is self-reported. Fine for private play. For a leaderboard people trust, publish
  prices to `/quotes` from a trusted process (an Apps Script with a service account) and enable the
  STRICT MODE lines inside `orderOk()` in `firestore.rules`.
- **Spam.** A signed-in user can create many small documents in their own area. Rules can't count them.
  Firebase App Check (reCAPTCHA) is the next step if you ever see abuse.

## What the app does with it
The watchlist, portfolio and mock trading screens (More -> Watchlist / Portfolio / Mock trading, or the
"My Money" choice on desktop) work **before** you set any of this up: they save on the device. Once Firebase is
connected and someone signs in, the same screens save to their account instead, and a banner offers to move
anything saved on the device into the account.

Mock trading is delivery-style: Buy, Sell, Short and Cover. Shorts are kept under `SYMBOL:SHORT` with the
sale value locked as collateral in the account's `locked` field. Intraday (MIS) trading has been removed;
a position left over from the earlier version can still be sold, nothing else. Exits and waiting orders
move no money themselves: when one triggers, the app places an ordinary order, and the rules check that
order's arithmetic like any other. If you edit `firestore.rules`, keep `posKey()` and the four order
checks in step with `js/mock-trade.js`.

**After updating, paste the new `firestore.rules` into the console again** (Firestore -> Rules -> Publish).
Until you do, shorting, exits and waiting orders will be refused when you are signed in.
