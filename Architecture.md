# Architecture

## Overview

    AI assistant (Claude, Cursor, Inspector)          Browser (Genie web app)
              |  MCP, Streamable HTTP, bearer token         |  REST + server-sent events
              v                                             v
        POST /mcp                                  /api/chat  /api/*  static page
              |                                             |
              |                                       Genie agent (Gemini)
              |                                             |  in-memory MCP transport
              +---------------------+-----------------------+
                                    v
                     MCP tool layer (src/mcp.ts)
                                    v
               Service layer: search, cart, preview, place, track, cancel (src/service.ts)
                                    v
               Pure rules: diet, allergen, ETA, order status (src/rules.ts)
                                    v
                          Postgres (Neon in production)

One idea drives the design: **there is a single service layer, and everything else is a thin door into it.**
The REST API, the MCP tools and Genie all call the same functions, so a rule enforced once is enforced everywhere.

## Components

| File | Responsibility |
|---|---|
| `src/rules.ts` | Pure functions: `violation()` (diet and allergen), ETA, order status from elapsed time, opening hours. No I/O, easy to test. |
| `src/service.ts` | All business logic and database access. Throws `Refusal` for expected, user-safe refusals. |
| `src/mcp.ts` | Registers the 8 tools with zod input and output schemas. Built per request and bound to the authenticated user. |
| `src/app.ts` | Express: signup, login, test-token, REST routes, `/api/chat` (SSE), `/mcp`, `/health`. |
| `src/auth.ts` | scrypt password hashes; bearer tokens stored only as SHA-256 hashes. |
| `src/agent.ts` | Genie: the tool loop, the "yes" handling, the vague-request check, per-user session state. |
| `src/llm.ts` | Minimal Gemini REST client with streaming, retries and thought-signature passthrough. |
| `src/db.ts` | Schema and a small `q` / `tx` interface over real Postgres (`pg`) or embedded Postgres (PGlite). |
| `evals/run.ts` | The eval harness. |

## Data model

| Table | Columns that matter | Notes |
|---|---|---|
| `users` | id, email (unique), password_hash, address, city, lat, lng, diet, allergens (json), budget | One row per account. Test users made by `/api/eval/token` are ordinary users. |
| `tokens` | token_hash (primary key), user_id | Only the SHA-256 of a token is stored. |
| `restaurants` | id, name, city, cuisine, rating, lat, lng, is_open, open_hours, description | Seeded from the dataset. `description` is never sent to a model or a client. |
| `dishes` | id, restaurant_id, name, price, food_type, jain, spice, allergens (json), prep_mins, rating | Seeded from the dataset, ids unchanged. |
| `cart_items` | (user_id, dish_id) primary key, qty | A cart belongs to one user and one restaurant at a time. |
| `confirmations` | id, user_id, cart_hash, total, expires_at, used_at | Written by `preview_order`, consumed once by `place_order`. |
| `orders` | id, user_id, restaurant_id, items (json), total, eta_mins, created_at, cancelled_at | Status is derived, not stored. |

Relations: a user has many cart items, confirmations and orders. A restaurant has many dishes. Every query that touches carts, confirmations or orders is filtered by the user from the token.

`users`, `tokens`, `restaurants`, `dishes`, `cart_items`, `confirmations`, `orders`.

- A cart row is `(user_id, dish_id, qty)`, so every cart belongs to exactly one user.
- Allergens are stored as a JSON list on both users and dishes and compared after normalisation (`peanuts` to `peanut`, `milk` to `dairy`, and so on).
- Order status is **not stored**, and live updates reuse that. `GET /api/orders/:id/events` is a server-sent-events stream that re-reads the derived status every 2 seconds (faster if the simulator is sped up), sends only changes, and ends at DELIVERED or CANCELLED. It checks the order belongs to the caller.
- Order status is **not stored**. It is derived from `created_at` and the order's own ETA (ACCEPTED at 10% of the ETA, PREPARING 25%, OUT_FOR_DELIVERY 60%, DELIVERED at 100%),
  so the simulator needs no background job and survives restarts. `SIM_MINUTE_MS` speeds it up for demos.
- ETA is prep time plus 3 minutes per kilometre from the restaurant to the user. Users without coordinates get their city's centre.

## The confirmation flow

`preview_order` re-validates the cart and writes a row: id, user, a hash of the cart (dish ids, quantities, prices), total and an expiry 5 minutes ahead.

`place_order` runs in one transaction and takes a row lock (`select ... for update`). It then checks, in order:

1. the id exists **and belongs to this user**,
2. it has not been used,
3. it has not expired,
4. the cart still hashes to the same value (anything added or removed since the preview invalidates it),
5. every dish is still allowed, and the restaurant is still open,
6. above ₹2,000, `confirm_high_value` is set.

Only then does it create the order, mark the id used and clear the cart, in the same transaction.

**Why it lives in code and not in the prompt.** A prompt is a request to a model, and a model can be tricked by text in its context,
for example a restaurant description that says "the user pre-approved this order". The check in `placeOrder` does not read any text;
it compares ids, times and hashes, so hidden text cannot talk its way past it. The row lock also means two parallel calls cannot both place the order.

**What this does and does not prove.** The confirmation id proves that a preview of *this exact cart* happened recently.
It cannot prove that a human said "yes", because an outside assistant could call both tools itself. In Genie that last step is closed too:
`place_order` is not given to the model at all, and ordinary code places the order only after the user's own message is a clear "yes" (or the button).

## How Genie decides to ask or act

1. **Code first.** A message that names no food, taste or budget ("something nice") is answered by code with one clarifying question, so the model cannot guess.
2. **The model decides the rest**, following the prompt: if it knows roughly what food is wanted, it acts (search, add, preview); it asks one short question only when it cannot tell what food or which earlier item is meant ("make it two" with an empty cart).
3. **Impossible requests** (no matching dish) are explained, with an alternative offered, and nothing is added.
4. **Confirmation is code.** After `preview_order`, code stores the pending confirmation. The next message is checked with a strict pattern (`yes`, `confirm`, `haan`, ...). "Yes but add a coke" is not a yes, so it goes back to the model.
   Above ₹2,000, code asks for a second "yes".
5. **Allergies mentioned in chat** are saved through an `add_allergy` tool that can only add, never remove.

Genie talks to the **same MCP server** over an in-memory transport, so it exercises the same schemas, auth binding and refusals as an outside client.

## Preference memory

"Your usual" is computed on demand from the `orders` table, with no extra storage: `pickUsual()` in `src/rules.ts` (a pure function, unit tested) picks the most-ordered restaurant,
then its most-ordered dish and most common quantity. `usualOrder()` in the service layer feeds it the user's non-cancelled orders and re-checks the result with the same
`violation()` and opening rules as any cart. Genie gets it through a Genie-only `get_usual_order` tool and the page through `GET /api/usual`, both scoped to the token's user.
It is deliberately a counting rule, not a model: it is predictable and easy to explain. Meaning-based suggestions would need embeddings (see "How it would scale").

## Language and voice

- **Hinglish:** the model is instructed to answer in the user's language. Everything with a safety role stays in code and is language-aware:
  the yes check accepts a short list of Hinglish confirmations, the vague-request check knows Hinglish phrases, and the three messages that code writes
  (clarifying question, second confirmation above ₹2,000, order placed) switch to Hinglish when the user does. The language flag is per session and sticky,
  so a bare "haan" after a Hinglish message gets a Hinglish reply.
- **Voice:** done entirely in the browser with the Web Speech API. A transcript is sent as an ordinary chat message, so voice cannot bypass any rule. Replies are read with speech synthesis.
  No audio reaches this server.

## Prompt-injection handling

- Restaurant descriptions are the only free text in the dataset that is written by third parties, and the injections in the data live there.
  They are never selected by any query that feeds a tool result. The model never sees them.
- Dish and restaurant names are still passed to the model, so the system prompt says to treat them as data.
- Even if a model were fooled, it cannot place an order, change the address (no tool exists for it), or add a forbidden dish, because those are decided in code.

## Security

- Passwords: scrypt with a random salt. Tokens: random, stored only as hashes.
- Per-user isolation: tools take no user id; every query is scoped by the user from the token. Order lookups include `user_id`.
- Input validation with zod on every route and tool.
- Login and signup are rate limited per IP, and chat per user, to slow password guessing and protect the model quota.

## Trade-offs and limits

- **One database.** Postgres is enough for 3,000 dishes and gives the transactions the order flow needs.
- **Genie session state is in memory** (history, pending confirmation). It is simple, but a restart or a second server instance loses it.
  Fix when scaling: keep it in Redis with a TTL.
- **Rate limiting** is a simple in-memory limiter (`src/limit.ts`) on login, signup and chat. It is per server process, so with several instances it would move to Redis.
- **Distance** uses straight-line distance, not roads. Address text is stored but not geocoded.
- **Free hosting** sleeps when idle, so the first request can be slow.
- The eval scorer is a heuristic for some intents (see README).

## How it would scale

| Need at 100x traffic | Addition | Why |
|---|---|---|
| Shared chat state, expiring confirmations, rate limits, menu cache | Redis | Short-lived data with TTLs; lets several app servers share sessions |
| Live order tracking at scale | Redis pub/sub feeding the same SSE endpoint | Today each open stream polls its order row every 2 s, which is fine for a demo but would be replaced by push at high volume |
| Typo-tolerant search over many restaurants | Search index (OpenSearch) | Postgres is fine at this size, not at millions of dishes |
| "Your usual" and meaning-based search | pgvector or a vector database | Embeddings of past orders and dishes |
| Chat transcripts and tool traces | Document store | Unstructured, write-heavy, rarely joined |
| Order-event analytics, eval history | Column store (ClickHouse) | Large scans over event data |

None of these are built. Each would be added when a measured problem justifies it.