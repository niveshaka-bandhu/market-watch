# Tests

Needs Node 18+ and jsdom (only for the page-level test):

    npm install jsdom
    node tests/test_hedge.js                                   # Yahoo vs Google Finance race timing (15 checks)
    NODE_PATH=node_modules node tests/test_progressive.js      # chart shows before fundamentals; stale-load guard; saved-analysis regression (19 checks)

`fixtures/voltas.csv` is a real Screener sheet export, fed through the real Apps Script extractor.

The much larger suites that existed earlier (trade engine + rules transcription, Firebase layer with a fake
Firestore that enforces the rules, vault, My Money end-to-end, Google Finance Apps Script, Cloudflare Worker)
were kept only in a temporary folder and were LOST when the sandbox reset. See HANDOFF.md, "Testing", for how
they worked so they can be rebuilt. `rules-tests/` (52 emulator tests for firestore.rules) is real and
still here, but has never been run against the real Firestore emulator.
