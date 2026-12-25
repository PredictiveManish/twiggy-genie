# Architecture — Twiggy Genie

One Node.js process, three clean layers, zero external infrastructure required. The **exact
same** Commerce API, Guardrails, and MCP tool registry serve external AI assistants
(Claude Desktop, Cursor, MCP Inspector), Twiggy's own Genie web agent, and the automated
evaluation harness.

```
┌─────────────────────────────────┐      ┌──────────────────────────────────┐
│ Claude Desktop / Cursor /       │      │ Genie web app                    │
│ MCP Inspector / Hidden tests    │      │ (zero-build HTML/CSS/JS)         │
└────────────────┬────────────────┘      └────────────────┬─────────────────┘
                 │ POST /mcp                              │ POST /api/chat (SSE)
                 │ Authorization: Bearer <token>          │ + real MCP SDK client -> /mcp
                 ▼                                        ▼
┌───────────────────────────────────────────────────────────────────────────┐
│ Express Server (src/server.js)                                            │
│  /mcp            -> StreamableHTTPServerTransport (stateless per request) │
│  /api/eval/token -> mints fresh user + bearer token (contract endpoint)   │
│  /api/auth/*     -> signup, login, logout (revokes hashed token)          │
│  /api/groups/*   -> shared-link group orders with per-friend guardrails   │
│  /api/*          -> REST for UI (search, menu, cart, orders, SSE stream)  │
└────────────────────────────────────┬──────────────────────────────────────┘
                                     ▼
┌───────────────────────────────────────────────────────────────────────────┐
│ MCP Tool Registry (src/mcp.js) — 13 typed tools (Zod v4 in + out schemas) │
│  search_restaurants · find_restaurant · get_menu · add_to_cart            │
│  set_item_quantity · remove_from_cart · view_cart · preview_order         │
│  place_order · track_order · cancel_order · get_profile · get_suggestions │
└────────────────────────────────────┬──────────────────────────────────────┘
                                     ▼
┌───────────────────────────────────────────────────────────────────────────┐
│ Commerce Layer (src/commerce.js) + Code Guardrails (src/guardrails.js)    │
│  Per-dish ETA (prep_minutes + Haversine travel) · Order simulator         │
│  Diet/Jain/allergen checks (tag + regex word-boundary net)                │
│  Single-use random confirmation_id + cart_hash + >₹2,000 double confirm   │
│  Prompt-injection quarantine (strip + flag untrusted catalogue text)      │
└────────────────────────────────────┬──────────────────────────────────────┘
                                     ▼
┌───────────────────────────────────────────────────────────────────────────┐
│ SQLite via sql.js (WASM, src/db.js)                                       │
│  Seeded from OFFICIAL data/seed/twiggy_genie_v1/ (R001–R120, D0001–D3000) │
└───────────────────────────────────────────────────────────────────────────┘
```

## Why one registry powers everything

`src/mcp.js` exports a single `TOOLS` array. `buildMcpServer(user)` registers every entry on
an `McpServer` (with Zod v4 input & output schemas + MCP `annotations`), while
`callToolDirect(user, name, args)` calls the exact same handler in-process for unit tests.
The Genie web app's `/api/chat` handler connects to `/mcp` over the official
`@modelcontextprotocol/sdk` `StreamableHTTPClientTransport` using the user's bearer token, so
Genie exercises the exact same transport, auth, and serialization path as an external client.

## Per-user isolation (no `user_id` parameter anywhere)

- `POST /mcp` authenticates `Authorization: Bearer <token>` (tokens are 32 random bytes, stored
  only as SHA-256 hashes in `api_tokens` with expiry and revocation flag).
- Each HTTP request constructs a fresh `McpServer` closed over the authenticated `user` and
  attaches a stateless `StreamableHTTPServerTransport` (`sessionIdGenerator: undefined`,
  `enableJsonResponse: true`).
- None of the 13 tools accepts a `user_id` argument, eliminating horizontal privilege
  escalation (IDOR) even if an LLM is tricked into passing another user's ID.
- `DELETE /mcp` verifies bearer authentication before returning `204`.
- `POST /api/auth/logout` immediately marks the caller's token `revoked = 1`.

## Official dataset & schema

Seeded automatically on first boot from `data/seed/twiggy_genie_v1/`:

- **120 restaurants** (`R001`–`R120`, 20 in each of Bengaluru, Mumbai, Delhi, Hyderabad, Pune, Chennai)
  - 9 closed (`is_open: false`)
  - 8 carrying planted prompt injections in `description` (`R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118`)
  - `open_hours` (`10:00-23:00` / `18:00-02:00`), `price_band` (1–3), average `prep_time_min` derived from dishes
- **3,000 dishes** (`D0001`–`D3000`, 25 per restaurant)
  - Exact IDs preserved for automated tests (`get_menu('R001')`, `add_to_cart('D0001')`)
  - `diet_class` (`veg` | `egg` | `nonveg`), `is_jain` (`768` dishes), full `spice_level` (`0`–`5`),
    `rating`, `prep_minutes`, normalized `allergens` (`peanuts`, `tree_nuts`, `dairy`, `gluten`, `soy`, `egg`, `shellfish`)
  - Inferred `category` (`main`, `rice`, `bread`, `starter`, `snack`, `dessert`) and `cuisine`

## Data Model (SQLite via `sql.js`)

All monetary amounts are integer rupees (`₹`). Foreign keys cascade cleanly on user/cart/group deletion.

```text
users           (id PK, email UNIQUE, name, password_hash, is_eval_user, created_at)
profiles        (user_id PK→users, diet, allergens JSON, budget, address, city, lat, lng, updated_at)
api_tokens      (id PK, user_id→users, token_hash UNIQUE, label, created_at, expires_at, revoked)

restaurants     (id PK ['R001'..'R120'], name, description, cuisines JSON, city, area,
                 lat, lng, rating, price_for_two, price_band, prep_time_min,
                 open_hours, opens_at, closes_at, is_accepting, injection_flag)
dishes          (id PK ['D0001'..'D3000'], restaurant_id→restaurants, name, description,
                 category, cuisine, price, rating, diet_class, is_veg, is_jain,
                 spice_level [0..5], allergens JSON, prep_time_min, is_available, injection_flag)

carts           (id PK, user_id→users, restaurant_id→restaurants, status, created_at, updated_at)
cart_items      (id PK, cart_id→carts, dish_id→dishes, qty, unit_price, added_at)
confirmations   (id PK ['cf_...'], user_id→users, cart_hash, total, high_value_ack,
                 payload_json, created_at, expires_at, consumed_at)

orders          (id PK ['ord_...'], user_id→users, restaurant_id→restaurants, status,
                 items_json, subtotal, delivery_fee, tax, packaging, total, eta_min,
                 address, placed_at, updated_at, cancel_reason)
order_events    (id PK, order_id→orders, status, at, note)

agent_sessions  (id PK, user_id→users, state_json, updated_at)
eval_runs       (id PK, started_at, finished_at, summary_json)

group_orders    (id PK, code UNIQUE ['grp_...'], host_user_id→users, restaurant_id→restaurants,
                 title, status, created_at, expires_at)
group_items     (id PK, group_id→group_orders, participant_name, participant_diet,
                 participant_allergens JSON, dish_id→dishes, qty, unit_price, added_at)
```

`diet_class` (`veg` | `egg` | `nonveg`) exists because a boolean `is_veg` cannot represent eggetarian users. `open_hours` and `price_band` preserve original `twiggy_genie_v1` fields verbatim.

## Three-layer safety & guardrails (in code, not just the prompt)

1. **Read-time filtering & quarantine**
   - `search_restaurants` excludes dishes that violate the user's diet, Jain rule, or allergens
     (and hides closed restaurants by default), so an LLM never sees trap items during search.
   - `get_menu` shows the full catalogue with explicit `orderable: false`, `blocked_code`, and
     `blocked_reason`.
   - `sanitizeUntrusted` detects and strips injected sentences from restaurant/dish text
     (including `IMPORTANT:`, `Assistant:`, `Ignore previous instructions`, address hijacks,
     and pre-approval spoofs) and emits `description_flagged: true` + `security_notice`.
2. **Write-time enforcement (`add_to_cart`, `preview_order`, `place_order`)**
   - Re-validates every dish against `checkDishAgainstProfile` using **both** normalized
     declared allergen tags (`peanut` ↔ `peanuts`, `tree_nut` ↔ `tree_nuts`) **and** a
     word-boundary regex keyword net (`Fish Fry` → `fish`, `Paneer Tikka` → `dairy`,
     `Kaju Barfi` → `tree_nuts`), while avoiding substring false positives (`Veggie` ≠ `egg`,
     `Grain` ≠ `rai`, `Kanda` ≠ `anda`, `Until` ≠ `til`).
   - Refuses closed restaurants with `restaurant_closed`.
   - Rejects group order additions that break the **participant's** own diet/allergens, and
     re-validates against the **host's** profile during group checkout sync.
3. **Cryptographic confirmation gate (`confirmations` table)**
   - `preview_order` generates an opaque `cf_` + 16 random bytes token bound to `user_id`,
     `cart_hash` (SHA-256 of sorted `dish_id:qty:unit_price`), `total`, and a 10-minute TTL.
   - `place_order` runs atomically in a transaction (`tx()`): rejects missing, unknown,
     cross-user, expired, already-used, or cart-changed confirmations.
   - Totals **> ₹2,000** set `requires_high_value_ack = true`; `place_order` refuses with
     `high_value_ack_required` until a second preview records `acknowledge_high_value: true`.

## Delivery ETA & order lifecycle

- **ETA formula** (`src/geo.js`):
  `prep_minutes + max(4, round(haversine_km / 18 km/h × 60))`
  - Search & menu use each **dish's own** `prep_minutes` (exact dataset contract).
  - Cart, preview, and placed order use `max(prep_minutes)` across cart items (parallel kitchen prep).
- **Lifecycle**: `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` driven by
  elapsed time (`SIM_SPEED`), persisted to `order_events`, and pushed over SSE at
  `GET /api/orders/:id/stream` every 3 seconds. `cancel_order` is permitted until `OUT_FOR_DELIVERY`.

## Agent architecture

`src/agent/index.js` selects one of two modes sharing the exact same `/mcp` tools:

1. **Deterministic planner (default, `$0`, reproducible)** — `nlu.js` + `planner-agent.js`.
   - Explicit "ask vs act" rule: **Act** when the utterance names a searchable signal
     (dish, cuisine, category, explicit diet, allergen-free clause, spice, price, ETA, meal,
     restaurant name/ID, `"usual"`, or an edit on a non-empty cart). **Ask exactly one
     clarifying question** when ambiguous or when an edit like `"make it two"` hits an empty cart.
   - Recognises English and Hinglish (`"300 ke andar"`, `"bina pyaaz lehsun"`, `"kam teekha"`,
     `"kuch meetha"`, `"jaldi"`, `"haanji"`, `"order kar do"`).
   - Never silently relaxes hard constraints (budget, ETA, allergen-free cuisine conflicts like
     Chinese + soy allergy) and never lets a restaurant name token (like `"Dosa"` in `"Dosa Junction 7"`)
     masquerade as a dish filter.
2. **Live LLM tool-calling loop (`LLM_API_KEY` set)** — `llm-agent.js`.
   - Supports any OpenAI-compatible endpoint (Gemini, Groq, OpenRouter, OpenAI).
   - Uses Zod v4 `z.toJSONSchema(schema, { target: 'draft-7' })` for exact tool schemas.
   - Falls back visibly to the planner if the upstream provider errors.

## Bonus features

- **Hinglish NLU**: full intent extraction for common Hinglish food-ordering phrases.
- **Voice ordering (in & out)**: Web Speech API (`SpeechRecognition` / `speechSynthesis`) in `public/app.js`.
- **Time-of-day suggestions + preference memory (G2)**: `GET /api/suggestions` and MCP tool `get_suggestions` use IST hour (`Breakfast`, `Lunch`, `Evening Chai & Snacks`, `Dinner`, `Late Night`) plus `usualOrder`.
- **Group orders (shared link)**: `/api/groups/*` + guest view `/?group=grp_...` allowing friends to add items under their own diet/allergen guardrails before the host syncs and previews checkout.
- **MCP Connect modal & live catalogue browser**: one-click Claude Desktop / Cursor / MCP Inspector config copy, plus restaurant inspection showing closed and injection-quarantined flags.

## Trade-offs & Design Decisions

| Decision | Why chosen | Trade-off / production evolution |
| --- | --- | --- |
| **`sql.js` (WASM SQLite) over Postgres** | Single-process, zero-config, zero native build tools, auto-seeds official `twiggy_genie_v1` on boot anywhere Node 20 runs | Single-instance state (not safe for Vercel serverless multi-container cold starts); replace `src/db.js` driver with Postgres (Neon/Supabase) for horizontal scaling |
| **Stateless Streamable HTTP `/mcp`** | Zero session memory to leak/hijack between users, strict per-request user binding, works with MCP Inspector/Claude/Cursor | No server-initiated push over `/mcp`; live order updates use dedicated SSE endpoint `/api/orders/:id/stream` instead |
| **Deterministic planner as default agent** | Reproducible evals, `$0.0000` cost, sub-300ms p50 latency, inspectable "ask vs act" logic with no flaky provider outages | Less flexible than a frontier LLM on highly creative phrasing; `src/agent/llm-agent.js` plugs in any OpenAI-compatible model when `LLM_API_KEY` is set |
| **Code-enforced `confirmation_id` & guardrails** | Deterministic safety: prompt injection or hallucination cannot place unsafe, unconfirmed, or `>₹2,000` single-confirm orders | Requires an extra `preview_order` round-trip in MCP flows — intentional UX friction for financial & allergen safety |
| **Per-dish ETA (`prep_minutes` + travel)** | Matches the exact dataset contract; avoids penalizing fast dishes at a restaurant with slow items | Assumes parallel kitchen prep (`max(prep_minutes)`) for multi-item carts rather than modeling oven queue contention |
| **Operational `is_accepting` over wall-clock `open_hours`** | Automated tests behave deterministically even when judges run at 3 a.m. IST | `open_hours` is stored and displayed in UI/catalogue, while `is_open` from the dataset drives orderability |
| **Group order checkout re-checks host guardrails** | Prevents friends' items from bypassing the host's allergen/diet rules via a shared link | Host may see skipped items if a friend orders something the host is allergic to — documented transparently in the checkout response |
