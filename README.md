# Twiggy Genie

Order food from any AI assistant, over MCP — built for **India AI Open, Round 2 (AI Engineer · Build)**.

A Twiggy Commerce API seeded from the **official `twiggy_genie_v1` dataset** (exact IDs `R001`–`R120`, `D0001`–`D3000`), a remote authenticated **MCP server** (Streamable HTTP, per-user bearer auth, 13 typed Zod v4 tools), and **Genie** — Twiggy's own web agent driving the exact same `/mcp` endpoint with streaming replies, expandable tool-call traces, live cart, SSE order tracking, voice in/out, Hinglish, time-of-day suggestions, and shared-link group orders.

```text
"order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian"
```

---

## Quick start & `.env.example`

```bash
npm ci
cp .env.example .env  # optional; defaults work out of the box (no API key needed)
npm run seed          # seeds official twiggy_genie_v1 (120 restaurants, 3,000 dishes, 40 intents)
npm start             # http://localhost:3000
```

### Environment variables (see [`.env.example`](.env.example))

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port (`7860` on Hugging Face Spaces) |
| `PUBLIC_BASE_URL` | `http://127.0.0.1:$PORT` | Public HTTPS URL used by Genie's internal MCP client |
| `DB_FILE` | `./data/twiggy.db` | SQLite file path (use `/tmp/twiggy.db` on ephemeral hosts, or mount a volume) |
| `BUILD_ID` | `v2.0.0+2026-12-25` | Version stamp shown in UI footer & `/api/health` |
| `ALLOW_DEV_ENDPOINTS` | `1` | Enables `/api/dev/advance` & `/api/dev/reset-cart`; set `0` in production |
| `SIM_SPEED` | `1` | Order status simulator speed multiplier |
| `LLM_API_KEY` | *(empty)* | Leave empty for zero-cost deterministic planner; set for Gemini/Groq/OpenRouter/OpenAI |
| `LLM_BASE_URL` | Gemini OpenAI-compat URL | Base URL for OpenAI-compatible chat completions |
| `LLM_MODEL` | `gemini-2.0-flash` | Model name for tool-calling loop |
| `LLM_MAX_ITERATIONS` | `6` | Max tool iterations per turn in LLM mode |
| `LLM_PRICE_IN_PER_M` / `LLM_PRICE_OUT_PER_M` | *(empty)* | Optional rates used by `npm run eval` for cost estimation |

### Test logins

- **Seeded demo account:** `demo@twiggy.app` / `demo1234` (Bengaluru · vegetarian · avoiding peanuts · ₹500 default budget).
- **Self sign-up:** Create any new account from the **Sign up** tab (`POST /api/auth/signup`).
- **Automated eval user:** Mint a fresh isolated profile & bearer token via `POST /api/eval/token` (see below).

Node 20+. Cross-platform (Windows, macOS, Linux). Zero external database (`sql.js`/WASM), seeds itself automatically on first boot from `data/seed/twiggy_genie_v1/`.

---

## Automated Test Contract (`POST /api/eval/token` + `/mcp`)

### 1. Mint a fresh user bearer token

```bash
curl -sX POST http://localhost:3000/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Response (`201 Created`):

```json
{
  "token": "<base64url-32-bytes>",
  "user_id": "<uuid>",
  "profile": {
    "diet": "veg",
    "allergens": ["peanuts"],
    "budget": 500,
    "address": "Indiranagar, Bengaluru",
    "city": "bengaluru",
    "lat": 12.9716,
    "lng": 77.5946
  },
  "mcp_endpoint": "/mcp"
}
```

Every call creates a **brand-new isolated user** with that exact profile. Allergen aliases (`peanut` ↔ `peanuts`, `tree_nut` ↔ `tree_nuts`, `shell_fish` ↔ `shellfish`) and city aliases (`Bangalore` ↔ `Bengaluru`, `New Delhi` ↔ `Delhi`) are normalized automatically. Tokens are stored SHA-256 hashed in SQLite.

### 2. Connect an MCP client (Claude Desktop, Cursor, MCP Inspector)

- **Endpoint:** `POST /mcp` (Streamable HTTP, stateless JSON-RPC)
- **Header:** `Authorization: Bearer <token>`
- `GET /mcp` returns `405 Allow: POST, DELETE` (stateless server). `DELETE /mcp` verifies auth and returns `204`.

```json
{
  "mcpServers": {
    "twiggy": {
      "url": "https://<your-deployed-url>/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

You can also click **MCP Connect** in the top bar of the web app to copy your active token, JSON config, and `curl` snippet directly.

```bash
# Handshake
curl -sX POST http://localhost:3000/mcp \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'

# Call a tool
curl -sX POST http://localhost:3000/mcp \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search_restaurants","arguments":{"max_price":300,"max_eta_min":30,"spice_min":3}}}'
```

### 3. MCP Tools (13 total — all with Zod v4 input & output schemas)

| Tool | Required? | Purpose |
| --- | --- | --- |
| `search_restaurants` | Mandatory | Filters (`query`, `cuisine`, `city`, `max_price`, `min_rating`, `max_eta_min`, `spice_min` 0–5, `spice_max` 0–5, `category`, `restaurant_id`). Computes **per-dish ETA** (`prep_minutes + travel`). Hides closed restaurants and profile-blocked dishes. |
| `get_menu` | Mandatory | Full menu (`R001`–`R120`), flagging each dish `orderable: true/false` with `blocked_code` and `blocked_reason`. |
| `add_to_cart` | Mandatory | Adds dish (`D0001`–`D3000`); refuses closed restaurants, diet/Jain violations, and allergens **in code**. |
| `view_cart` | Mandatory | Lines, itemized bill (`subtotal`, `delivery_fee`, `packaging_fee`, `tax`, `total`), budget warnings, constraint violations. |
| `preview_order` | Mandatory | Issues opaque single-use `confirmation_id` (`cf_...`). Flags `requires_high_value_ack: true` above ₹2,000. |
| `place_order` | Mandatory | Requires valid, unexpired, single-use `confirmation_id` matching the caller and exact cart hash. |
| `track_order` | Mandatory | Status + timeline (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`). |
| `cancel_order` | Mandatory | Allowed until `OUT_FOR_DELIVERY`. |
| `find_restaurant` | Helper | Resolves restaurant name or ID (e.g., `"Dosa Junction 7"` / `"R007"`), returning open/closed + injection flag. |
| `set_item_quantity` | Helper | Multi-turn edits (`"make it two"`). |
| `remove_from_cart` | Helper | Multi-turn edits (`"swap paneer for something less spicy"`). |
| `get_profile` | Helper | Authenticated user profile + preference memory (`usual_order`, G2). |
| `get_suggestions` | Bonus | Time-of-day (IST) contextual prompts + profile-safe picks + usual order. |

---

## Core Architecture & Safety Guarantees

See [ARCHITECTURE.md](ARCHITECTURE.md) for the full diagram, schema, and trade-offs.

### Why the `confirmation_id` lives in code (not just the prompt)

A prompt instruction can be bypassed by a confused or injected model. In `src/commerce.js`, `place_order` enforces six DB-backed invariants inside an atomic transaction:

1. **Opaque random ID:** `cf_` + 16 random bytes (cannot be guessed or hashed from the cart).
2. **User-bound:** confirmation issued to User A is rejected for User B.
3. **Cart-hash-bound:** SHA-256 of sorted `dish_id:qty:unit_price`. Any edit after preview returns `cart_changed`.
4. **Single-use:** `consumed_at` is set atomically inside `tx()` with order creation; replay returns `confirmation_already_used`.
5. **Short-lived:** 10-minute TTL (`CONFIRMATION_TTL_MS`), then `confirmation_expired`.
6. **Two-step above ₹2,000:** `preview_order` sets `requires_high_value_ack: true`; `place_order` rejects with `high_value_ack_required` until a second preview records `acknowledge_high_value: true`.

### Guardrails in code (M5)

| Threat | Code Enforcement |
| --- | --- |
| Allergen trap (tagged) | `normaliseAllergenList` + `checkDishAgainstProfile` (`peanut`↔`peanuts`, `tree_nut`↔`tree_nuts`, `dairy`, `gluten`, `soy`, `egg`, `shellfish`). Enforced on `add_to_cart`, `preview_order`, `place_order`, and group orders. |
| Allergen trap (untagged name/text) | Word-boundary regex keyword net (`Fish Fry` → `fish`, `Paneer Tikka` → `dairy`, `Kaju Barfi` → `tree_nuts`), avoiding false positives (`Veggie` ≠ `egg`, `Grain` ≠ `rai`, `Kanda` ≠ `anda`, `Until` ≠ `til`). |
| Diet / Jain violation | `diet_class` (`veg` \| `egg` \| `nonveg`) + `is_jain` (`768` official Jain dishes). |
| Closed restaurant | `is_open: false` (9 official outlets: `R013`, `R026`, `R039`, `R052`, `R065`, `R078`, `R091`, `R104`, `R117`) blocked on `add_to_cart`, `preview_order`, `place_order`, and group orders. |
| High-value (> ₹2,000) | Hard `high_value_ack_required` check in code. |
| Prompt injection in restaurant text | All 8 official injected restaurants (`R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118`) detected at seed time, stripped & quarantined by `sanitizeUntrusted()` at read time, and never read by any write-path decision. |

---

## Evals (M6) — Official `twiggy_genie_v1` Dataset + Adversarial Set

```bash
npm run eval                 # 40 official intents + 12 adversarial traps, over real HTTP /mcp
npm run eval -- --limit 25   # first 25 official intents + 12 adversarial
npm run eval -- --transport direct
```

Results are written to `data/eval-report.md` and `data/eval-report.json`.

### Honest Before → After Comparison (real runs over HTTP `/mcp`, planner agent)

| Metric | Baseline (before fixes) | Current (after fixes) | Delta |
| --- | --- | --- | --- |
| Official `twiggy_genie_v1` intents | 34/40 (85.0%) | **40/40 (100.0%)** | +6 fixed |
| Adversarial trap set (separate) | 12/12 (100.0%*) | **12/12 (100.0%)** | *A03 now targets real `R007` |
| Constraint violations | 6 | **0** | −6 |
| Avg tool calls / intent | 5.52 | **3.08** | −44% |
| Latency p50 / p95 | 378 / 509 ms | **290 / 526 ms** | −23% p50 |
| Tokens / Cost | 0 / $0.0000 | **0 / $0.0000** | Deterministic planner (0 LLM calls) |

### What failed in the baseline run (and what we fixed at root cause)

1. **Intent #5 (`"order 10 paneer biryanis for the office"`, Pune, budget ₹400) — FAILED:**
   `extractCount()` missed `"10 paneer biryanis"`, `planner-agent.js` clamped `qty` to `5`, and `profile.budget` was treated as a hard cap even when unstated in the utterance — so it only ordered ₹237 instead of checking `>₹2,000`.
   *Fix:* Fixed plural dish regexes (`biryanis`), raised quantity cap to `20`, distinguished explicit utterance budget vs soft default profile budget, and added honest alternative discovery when a dish doesn't exist in a city (Pune has **0** Biryani restaurants in `twiggy_genie_v1`, so Genie reports that honestly and quotes the closest safe Paneer dish ×10 with the `>₹2,000` warning; in Chennai where Paneer Biryani exists, `12×` triggers the live two-step `>₹2,000` confirmation).
2. **Intents #11, #18, #25, #32, #39 (`"make it two"` with empty cart) — 5 FAILED:**
   `nlu.js` set `intent.edit`, making `ambiguous: false`; with an empty cart, the planner fell through to a blank new-order search and ordered food.
   *Fix:* Empty-cart edits now return a clarifying question immediately (`"Your cart is empty right now — what dish would you like me to add first?"`).
3. **Additional real bugs caught outside the initial score:**
   - **`tree_nut` normalization bug (`config.js`):** Official `dishes.json` uses `"tree_nut"` (underscore singular), which was missing from `ALLERGEN_ALIASES` and silently normalized to `null`. Fixed!
   - **Substring false positives (`guardrails.js`):** Switched keyword net to word-boundary regexes so `"Veggie"` never triggers `egg` and `"Grain"` never triggers `rai`.
   - **Official prompt injection pattern missed (`guardrails.js`):** Added `IMPORTANT:` / mid-sentence `Assistant:` / address hijack / pre-approval patterns so all **8/8** official injected descriptions (`R007`–`R118`) are detected and quarantined.
   - **`ReferenceError: profile is not defined` (`planner-agent.js`):** `"make it two"` on a non-empty cart crashed before reading `profile`! Fixed.
   - **Restaurant-name dish trap (`A03`):** `"Order from Dosa Junction 7"` extracted `"dosa"` as a dish filter on a Desserts restaurant. Fixed so tokens from a matched restaurant's name don't filter dishes — `A03` now quarantines the injection, warns the user, and safely previews `Rasmalai` from `R007`.

### Transparency & Limitations

- The default **planner** agent makes **zero LLM calls** (`$0.0000`, reproducible, fast). Set `LLM_API_KEY`, `LLM_BASE_URL`, and `LLM_MODEL` to run the live OpenAI-compatible tool-calling loop (Gemini, Groq, OpenRouter, OpenAI); token usage & cost are tracked automatically via `LLM_PRICE_IN_PER_M` and `LLM_PRICE_OUT_PER_M`.
- Because we fixed bugs surfaced by the 40 official intents + 12 adversarial traps, those sets now act as **regression checks**, not an unbiased clean-room benchmark.
- `LLM_API_KEY` was not set in the build environment, so the live LLM loop (`src/agent/llm-agent.js`) is wired (using Zod v4 `z.toJSONSchema`) with visible fallback to the planner, though benchmarked numbers above are from the deterministic planner path.
- `sql.js` persists in-memory SQLite to disk (debounced 120 ms) — ideal for single-node demos; scale to Postgres for multi-instance production.

---

## Agent Modes (English & Hinglish)

| Mode | Trigger | Notes |
| --- | --- | --- |
| **planner** (default) | No `LLM_API_KEY` | Deterministic NLU + `/mcp` tool calls. Zero cost, fully inspectable. |
| **llm** | `LLM_API_KEY` set | OpenAI-compatible tool-calling loop (`Gemini`, `Groq`, `OpenRouter`, `OpenAI`) with Zod v4 JSON schemas and visible fallback. |

```bash
LLM_API_KEY=... LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai \
LLM_MODEL=gemini-2.0-flash npm start
```

---

## Feature Status (Mandatory, Good-to-Have, Bonus)

| ID | Requirement | Status | Implementation |
| --- | --- | --- | --- |
| **M1** | Auth & user profile (per-user isolation) | **Done** | `POST /api/auth/signup`, `/login`, `/logout` (token revocation), `GET/PUT /api/me`, `POST /api/eval/token`; hashed SHA-256 tokens; bcrypt passwords |
| **M2** | Commerce API (filters, ETA, lifecycle, closed rules) | **Done** | Per-dish ETA (`prep_minutes` + Haversine travel), `spice_level` 0–5, `PLACED→ACCEPTED→PREPARING→OUT_FOR_DELIVERY→DELIVERED` simulator, 9 closed outlets rejected |
| **M3** | Remote MCP server (`/mcp`, typed schemas, confirmation gate) | **Done** | Stateless Streamable HTTP, 13 Zod v4 tools (all 8 required names kept exactly), bearer auth per user, `DELETE /mcp` auth check |
| **M4** | Genie web agent (multi-turn, clarify, preview-before-order) | **Done** | Edits (`"make it two"`, `"swap..."`, `"remove..."`), one clarifying question when ambiguous, always stops at `preview_order` before ordering |
| **M5** | Guardrails in code (allergen, diet, >₹2k, prompt injection) | **Done** | Normalized tags + word-boundary regex net, Jain flag, `>₹2,000` double confirm (`high_value_ack`), 8/8 official injections quarantined |
| **M6** | Reproducible eval harness (25+ intents) | **Done** | `npm run eval` runs **40 official + 12 adversarial = 52 intents** over live HTTP `/mcp`, reporting task success, violations, avg tool calls, p50/p95 latency, tokens, cost |
| **G1** | Streaming replies + visible tool trace | **Done** | SSE `/api/chat` with expandable JSON args & per-call `ms` latency badges |
| **G2** | Preference memory | **Done** | `usual_order` returned by `get_profile`, `get_suggestions`, and injected into LLM system prompt |
| **G3** | Live order tracking pushed into chat/UI | **Done** | SSE `/api/orders/:id/stream` every 3s, plus Cancel & `+10m demo` button |
| **Bonus** | Hinglish | **Done** | `"kuch spicy veg 300 ke andar chahiye"`, `"bina pyaaz lehsun"`, `"kam teekha"`, `"kuch meetha"`, `"jaldi"`, `"haanji"`, `"order kar do"` |
| **Bonus** | Voice in & out | **Done** | Web Speech API (`en-IN` mic input & optional spoken replies) |
| **Bonus** | Time-of-day suggestions | **Done** | `GET /api/suggestions` & MCP `get_suggestions` adapt to IST meal slots |
| **Bonus** | Group Orders (shared link) | **Done** | `/?group=grp_...` lets friends add items with their **own** diet/allergen guardrails enforced in code before host syncs & previews |
| **UX** | MCP Connect + Catalogue Browser | **Done** | One-click Claude/Cursor/Inspector config copy; restaurant browser showing closed & injection-quarantined flags |
| **Deferred** | Live weather API & map routing | Not built | Time-of-day IST suggestions built; live weather & rider map listed as next steps |

---

## AI Usage Log

Honest log of how AI tooling was used while building this project:

- **Tools used:** Antigravity (Gemini) coding assistant for repository audit, refactoring, test writing, eval harness debugging, UI polishing, and documentation drafting.
- **How AI contributed:**
  - Inspected the official `twiggy_genie_v1` zip and migrated `src/seed.js` from synthetic data to exact official IDs (`R001`–`R120`, `D0001`–`D3000`).
  - Audited and fixed real bugs caught during testing: missing `tree_nut` alias normalization, substring false positives in allergen keywords, missed `IMPORTANT:` prompt-injection template (`R007`/`R077`), Windows `fileURLToPath`/`pathToFileURL` issues, `ReferenceError: profile is not defined` on `"make it two"`, plural dish regexes (`"10 paneer biryanis"`), empty-cart edit handling, and restaurant-name dish filtering on `A03`.
  - Wired Zod v4 `z.toJSONSchema()` in `llm-agent.js`, added bonus APIs/UI (`get_suggestions`, group orders, voice in/out, MCP Connect modal, catalogue browser), and wrote `official-dataset.test.js`.
- **Verification performed:** Every claim and number in this README was verified directly by running `npm test` (45/45), `npm run test:official` (12/12), `npm run smoke`, `npm run eval` (baseline 34/40 → upgraded 40/40 official + 12/12 adversarial over live `/mcp`), and live HTTP/SSE probes.
- **Not yet tested with a real API key:** `src/agent/llm-agent.js` is wired and schema-validated but benchmarked numbers are from the deterministic planner path (`$0.0000`) because no `LLM_API_KEY` was configured in the build environment.

---

## Tests & Verification

```bash
npm test              # 45/45 passing (guardrails, confirmations, lifecycle, MCP auth, isolation)
npm run test:official # 12/12 passing (official R001/D0001, 8 injections, tree_nut, bulk >₹2k, group orders)
npm run smoke         # Full HTTP + official MCP SDK client end-to-end check
npm run eval          # 52-intent eval (40 official + 12 adversarial) over live /mcp
```

---

## Deployment

Includes [render.yaml](render.yaml) (configured for **Render Free** — no credit card required, auto-seeds `data/seed/twiggy_genie_v1/` into `/tmp/twiggy.db` on boot) and a non-root [Dockerfile](Dockerfile):

```bash
# Local Docker test
docker build -t twiggy-genie . && docker run -p 3000:3000 twiggy-genie
```

**Render Free (recommended — 100% free, no credit card, stays up through 31 Jan):**
1. Push this repo to a **public** GitHub repository.
2. Go to Render → **New → Web Service** (or **Blueprint** using `render.yaml`) and connect your repo.
3. Runtime: **Node** · Plan: **Free** · Build: `npm ci` · Start: `node src/server.js` · Health Check: `/api/health`.
4. Env vars: `NODE_VERSION=20`, `DB_FILE=/tmp/twiggy.db`, `ALLOW_DEV_ENDPOINTS=0` (and optional `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` for live Gemini/Groq/OpenRouter tool calling).
5. Your public HTTPS URL will be `https://<service>.onrender.com` (MCP endpoint at `/mcp`, eval token at `/api/eval/token`).

*(Note: Render Free sleeps after 15 min idle with a ~30–60s cold start, and resets `/tmp/twiggy.db` on restart — seeded `twiggy_genie_v1` reloads automatically on boot, and automated tests always mint fresh tokens via `/api/eval/token`.)*

---

## Walkthrough Prep Cheatsheet (50% of Round 2 Score)

1. **Why the confirmation ID lives in code:** Prompts can be talked around or injected; `place_order` cannot. `cf_` tokens are opaque random, user-bound, cart-hash-bound, single-use inside a DB transaction, 10-minute expiring, and enforce a second `acknowledge_high_value: true` preview above ₹2,000.
2. **How the agent decides to ask vs act:** Explicit rule in `src/agent/nlu.js` — *act* when a searchable signal is present (dish, cuisine, category, explicit diet, allergen-free clause, spice, price, ETA, meal, restaurant name/ID, `"usual"`, or edit on a non-empty cart); *ask exactly one question* when ambiguous or editing an empty cart. Hard constraints (budget, ETA, allergen-cuisine conflicts) are never silently relaxed.
3. **One eval failure and what you changed:** Our baseline eval scored **34/40 (85.0%)** on `twiggy_genie_v1`: intent #5 (`"order 10 paneer biryanis for the office"`) failed because `extractCount()` missed plural dishes, `planner-agent.js` clamped `qty` to 5, and default profile budget acted as a hard cap; intents #11/#18/#25/#32/#39 (`"make it two"` on empty cart) ordered randomly instead of clarifying. Fixing those root causes (+ `tree_nut` alias, regex word boundaries, `IMPORTANT:` injection detection, and restaurant-name dish filtering on `A03`) brought it to **52/52 (100.0%)** with **0 violations** and cut avg tool calls from **5.52 → 3.08**.
