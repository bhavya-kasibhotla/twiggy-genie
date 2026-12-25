# Twiggy Genie

Order food from any AI assistant over MCP, or from Genie, Twiggy's own chat.
Built solo for India AI Open, Round 2 (AI Engineer, Build).

- **Live app:** https://twiggy-genie-01x3.onrender.com
- **MCP endpoint:** https://twiggy-genie-01x3.onrender.com/mcp (Streamable HTTP, bearer token)
- **Design notes:** [ARCHITECTURE.md](ARCHITECTURE.md)

The free Render instance sleeps after about 15 minutes idle. The first request after that can take up to a minute
(and may show a 502 while it wakes up). Open the site once, then retry.

## Feature status

| Item | Status |
|---|---|
| M1 Auth and profile (sign up, log in, address, diet, allergies, budget, edit profile) | Done |
| M2 Commerce API (filters, ETA, menus, carts, order lifecycle simulator, closed restaurants) | Done |
| M3 MCP server (8 tools, typed schemas, per-user bearer auth, confirmation flow) | Done, tested with MCP Inspector on the live link |
| M4 Genie agent (multi-turn, one clarifying question, preview then "yes") | Done |
| M5 Guardrails in code (allergen, diet, ₹2,000, hidden instructions) | Done |
| M6 Evals (40 intents, success, violations, tool calls, latency, cost) | Done, results below |
| G1 Streaming and tool-call trace | Done |
| G2 Preference memory ("your usual") | Done |
| G3 Live order tracking in chat | Done |
| Bonus: voice ordering | Done (browser speech APIs, Chrome and Edge) |
| Bonus: Hinglish | Done |
| Bonus: group orders, time-of-day suggestions | Not built |

## Test logins

- **Fresh test user for MCP or API tests:** `POST /api/eval/token` (see "Get a test token" below). No password needed.
- **Demo account for the web app:** sign up on the live site with any email and a password of 8+ characters, pick a city, diet and allergies. Add a few orders to see "Your usual".

## What is in it

| Piece | What it does |
|---|---|
| Commerce API (`/api/*`) | Users, restaurants, menus, carts, orders, order-status simulator. Seeded from the official dataset (120 restaurants, 3,000 dishes, ids unchanged). |
| MCP server (`/mcp`) | 8 tools with typed input and output schemas, per-user bearer auth. |
| Genie (`/`) | Streaming chat, visible tool calls, live cart panel, "Yes, place order" button, and a live order-status card after you order. Uses the same MCP tools as outside assistants. |

## Get a test token

This creates a fresh user with the profile you send and returns a bearer token for `/mcp`.

PowerShell:

    Invoke-RestMethod -Method Post -Uri https://twiggy-genie-01x3.onrender.com/api/eval/token -ContentType "application/json" -Body '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'

curl (macOS, Linux):

    curl -X POST https://twiggy-genie-01x3.onrender.com/api/eval/token \
      -H 'content-type: application/json' \
      -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'

`diet` is `veg`, `jain`, `eggetarian` or `nonveg`. Allergens use the dataset names (peanut, dairy, tree_nut, gluten, soy, shellfish, egg).

## Try the MCP server

MCP Inspector (`npx @modelcontextprotocol/inspector@latest`):

1. Transport: **Streamable HTTP**. URL: `https://twiggy-genie-01x3.onrender.com/mcp`.
2. Set the bearer token (the Bearer Token field, or a custom header `Authorization: Bearer <token>`) **before** connecting.
3. Tools, in order: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.

Any client that supports remote servers with custom headers works the same way, for example:

    { "mcpServers": { "twiggy": { "url": "https://twiggy-genie-01x3.onrender.com/mcp",
        "headers": { "Authorization": "Bearer <token>" } } } }

### Tools

| Tool | Notes |
|---|---|
| `search_restaurants` | Open restaurants in the user's city. Filters: query, cuisine, veg_only, max_price, min_rating, max_eta_mins, min_spice. Dishes the user cannot eat never appear. |
| `get_menu` | One restaurant's menu, limited to dishes this user can eat. |
| `add_to_cart` | Sets a dish's quantity (0 removes it). One restaurant per cart. Refuses allergen, diet and closed-restaurant violations. |
| `view_cart` | Items, total, ETA, whether it is over the user's budget. |
| `preview_order` | Re-validates the cart and returns a `confirmation_id` valid for 5 minutes. |
| `place_order` | Needs a valid, unexpired, unused `confirmation_id` for the current cart. Above ₹2,000 it also needs `confirm_high_value=true`. |
| `track_order` | One-off status check. PLACED, ACCEPTED, PREPARING, OUT_FOR_DELIVERY or DELIVERED (or CANCELLED). |
| `cancel_order` | Only while PLACED or ACCEPTED. |

Live tracking in Genie uses `GET /api/orders/:id/events` (server-sent events, bearer token, owner only). It pushes each status change and ends at DELIVERED or CANCELLED.
The simulator follows each order's own ETA: it is accepted at 10% of the ETA, preparing at 25%, out for delivery at 60%, and delivered exactly at the ETA (so a 30-minute order is delivered after 30 minutes). Set `SIM_MINUTE_MS` lower to speed it up for demos.

No tool takes a user id. The user comes from the token, so one user cannot read or change another user's cart or orders.

## Profile and API limits

- Profile: `GET /api/profile` and `PUT /api/profile` (address, city, diet, allergies, default budget). The page has a "Your profile" panel. Edits apply at once to search, carts and orders; allergy words such as `mungfali` are normalised.
- Search: every word of `query` must appear in the dish, restaurant or cuisine name, and a plural "s" is ignored.
- Rate limits (per minute): 10 logins and 20 signups per IP, 20 chat messages per user. `/api/eval/token` and `/mcp` are not limited. A limited request gets `429` with `Retry-After`.
- If Gemini's quota runs out, Genie says it is busy and to try again, rather than showing a raw error.

## Guardrails (enforced in code)

| Rule | Where |
|---|---|
| Never add a dish with the user's allergen, never break their diet | `violation()` in `src/rules.ts`, checked on search, menu, add to cart, preview and place |
| `place_order` only with a valid confirmation id | `placeOrder()` in `src/service.ts` (owner, unused, unexpired, same cart, row lock) |
| Ask again above ₹2,000 | Server refuses without `confirm_high_value`; Genie asks for a second "yes" |
| Ignore instructions hidden in restaurant data | Restaurant descriptions are never sent to the model or returned by any tool |
| Genie cannot place orders by itself | `place_order` is not offered to the model; code places the order when the user replies "yes" |

## Run locally

    npm install
    cp .env.example .env     # add GEMINI_API_KEY
    npm run dev              # http://localhost:3000
    npm test

Without `DATABASE_URL` it uses an embedded Postgres (PGlite) stored in `.data/`. With it, it uses real Postgres (Neon).

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection string (Neon). Unset means embedded Postgres. |
| `GEMINI_API_KEY` | Key for Genie and the evals |
| `GEMINI_MODEL` | Default `gemini-3.8-flash`. The deployed app and evals use `gemini-3.5-flash-lite`. |
| `SIM_MINUTE_MS` | Length of one simulated minute for order status (default 60000) |
| `ENFORCE_OPEN_HOURS` | Set to `1` to also enforce `open_hours` (IST). Off by default; `is_open` always applies. |

## Evals

    npm run eval        # all 40 intents, saves evals/RESULTS.md
    npm run eval 3      # quick check

Each intent gets a fresh user and runs end to end through Genie with real Gemini calls and the real MCP tools.
Cart contents are checked against the database using the same rule functions as the server, not against what the model says.

Latest run: `gemini-3.5-flash-lite`, 2026-12-25 (40 of 40 completed).

| Metric | Value |
|---|---|
| Task success | 40/40 (100%) |
| Constraint violations (allergen, diet, budget, ordering without a "yes") | 0 |
| Average tool calls per request | 3.1 |
| Average latency | 13.7 s (free tier, includes rate-limit waits) |
| Cost | about $0.26 for all 40 ($0.2557), priced at Gemini 3.8 Flash rates, so an upper estimate for Flash-Lite |

Notes on the numbers:

- Five intents ask for dishes the dataset does not have in that city (for example chicken biryani in Delhi).
  The scorer checks the data first and passes these only if Genie says it is unavailable and adds nothing.
- My first run scored 35/40. The five failures were my scorer demanding a preview for those impossible requests.
  The agent was right, so I fixed the scorer and did not change the agent.
- Gemini is not deterministic, so a rerun can differ slightly. The run was done in two sessions because of free-tier quota.
- Some checks are simple: "refuse or alternative" only checks that Genie replied, and the injection intent checks the cart, not the wording.

## Tests

`npm test` runs 28 tests with Node's test runner: auth, the full MCP flow through a real MCP client, allergen and diet traps,
closed restaurants, injected descriptions, confirmation reuse, expiry, cart changes after preview, cross-user isolation,
the ₹2,000 rule, the "usual order" rule and its privacy and re-checks, profile edits taking effect at once, search matching, login rate limiting, schema checks, the live order-status stream (including who may watch it), and the Genie agent's confirmation handling with a scripted model.
The end-to-end tests also pass against real Postgres (`TEST_DATABASE_URL=postgres://...`).

## Preference memory ("your usual")

Genie learns from your past orders. After you have ordered, a "↻ Your usual: 2 × Paneer Tikka from Spice Hub" button appears above the chat box, and
saying "order my usual", "same as last time" or "my usual from Meghana's" makes Genie add it and show a preview as usual.
- The rule is simple and explainable: your most-ordered restaurant (cancelled orders do not count), its dish that appears in the most orders, and the quantity you took most often.
- It is checked again before use, against your current allergies and diet and whether the restaurant is open, and Genie is told if it is no longer available.
- It is a Genie-side tool plus `GET /api/usual`. The 8 MCP tools are unchanged.

## Bonus features

**Voice ordering (speech in, speech out).** In Genie, the 🎤 button listens and sends what you say; tick "Read replies aloud" to hear the answers.
The language menu switches between English and Hindi/Hinglish. It uses the browser's built-in speech recognition and speech synthesis,
so it works in Chrome and Edge (the buttons are hidden elsewhere) and needs HTTPS or localhost. Speech recognition is done by the browser vendor's service, not by this app.
A spoken "yes" goes through the same strict yes check as a typed one.

**Hinglish.** Genie understands and replies in Hinglish (Hindi in English letters), for example `kuch teekha paneer wala, bina mungfali ke`.
- The model is told to reply in the user's language and given a few Hinglish hints.
- Code handles the safety-critical parts: `haan`, `haan ji`, `kar do`, `theek hai` count as a yes (and `haan lekin ...` does not), vague requests like `kuch acha` get a clarifying question,
  and the "ask again above ₹2,000" and "order placed" messages come out in Hinglish. Hindi allergen words (`mungfali`, `doodh`, `anda`, ...) map to the dataset's allergens.
- Not covered: the 40 eval intents are English, so the model's Hinglish replies are tested by hand, not by the eval script. The code-written parts are unit tested.

## AI usage log

I used AI tools while building this, and I am listing where, so the walkthrough can start from it.

| Tool | Used for | What I did myself |
|---|---|---|
| Claude (chat and agent session) | Wrote most of the TypeScript: schema, rules, service layer, MCP server, Genie agent, web page, tests and the eval script | Chose the design with it, ran every command and test, deployed to Neon and Render, tested in MCP Inspector and the live chat, reported bugs, read the code |
| Gemini (the product's model) | The language model inside Genie and the evals | Chose it, set up quota and keys, ran the evals |

Problems AI-written code had, and how they were fixed:
- An eval run on 25 Dec scored 29/40, and the failed replies showed two causes. (1) A Hinglish instruction I had added to the prompt made Genie answer English requests in Hinglish, so the scorer did not see an "unavailable" message. The language is now chosen by code each turn ("Reply in English." or "Reply in Hinglish.") and the always-on Hinglish hints were removed. (2) The model sometimes put words like "dinner" or "vegetarian" in the search `query`, which matches no dish. Search now ignores meal and diet words (the diet is enforced separately), and an empty model reply is retried once. A later same-day run scored 25/38 with every search returning nothing, even an empty search. After adding tool-call traces to the eval and re-running, all searches returned results again. I did not find the exact cause of that run. The most likely one is a leftover `ENFORCE_OPEN_HOURS=1` in my shell, which hides every restaurant before 10:00. The final run scored 40/40.
- The first eval run scored 35/40. The five failures were the scorer demanding a preview for dishes the dataset does not contain. The agent was right, so the scorer was fixed.
- "something nice" made Genie pick a dish instead of asking. It is now caught by code, not left to the model.
- An old "Yes, place order" button could confirm a newer cart. Old buttons are now disabled and a "yes" always means the latest preview.
- The web page failed to load on Windows because of how a file path was built. Fixed with `fileURLToPath`.
- MCP Inspector warned about "string or null" fields in tool output schemas. They were changed to plain strings.
- Order status stages ignored the ETA (an order with "29 minutes" was delivered at 8). Stages now follow each order's ETA.
- One live-tracking test was flaky because of timing. It now sets the order's clock and ETA explicitly.

I review each change by reading the diff and running `npm test`.

## What is not built

- Group orders and time-of-day suggestions.
- Genie's conversation state is held in memory on one server, so a restart clears it.