# Twiggy Genie

Genie helps people order food with dietary restrictions, a budget and a delivery deadline. The Twiggy Commerce API, remote MCP server and browser chat all run in one Node service. Genie connects to the same authenticated `/mcp` endpoint an external MCP client uses.

The included competition catalogue has **120 restaurants, 3,000 dishes and six cities**. Orders are simulated. No payment is collected.

## Run locally

Use Node.js 24 (24.22.1 or later for MCP Inspector).

```bash
npm ci
npm start
```

Open [Genie](http://localhost:3000). Start with a sample prompt to create an isolated demo session, or use **Sign in → Create account** to keep your account. The default demo profile is vegetarian, avoids peanuts and has a ₹500 spending limit. Use **Edit** to set your own preferences. Coordinates can be supplied from a browser location or through the profile API. The city centre is used when there are no coordinates.

```bash
npm test
npm run eval -- --output EVAL_RESULTS.json
```

## Test token and MCP connection

`POST /api/eval/token` creates a fresh account with a fixed profile and returns `{"token":"..."}`. Tokens expire after 24 hours. Valid diets are `veg`, `jain`, `eggetarian` and `nonveg`.

```bash
BASE_URL=http://localhost:3000
TOKEN=$(curl -fsS -X POST "$BASE_URL/api/eval/token" \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}' \
  | node -pe 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).token')

npx -y @modelcontextprotocol/inspector@2.20.0 --cli "$BASE_URL/mcp" \
  --transport http --header "Authorization: Bearer $TOKEN" --method tools/list

npx -y @modelcontextprotocol/inspector@2.20.0 --cli "$BASE_URL/mcp" \
  --transport http --header "Authorization: Bearer $TOKEN" \
  --method tools/call --tool-name get_menu --tool-arg restaurant_id=R001
```

Set `BASE_URL` to the public HTTPS origin for deployed testing. In Inspector’s web UI, select **Streamable HTTP**, use the URL ending in `/mcp` and set a custom `Authorization: Bearer <token>` header. Other MCP clients can use the same URL and header if they support manually supplied bearer credentials. The contract uses application-issued bearer tokens.

### MCP tools

| Tool | Typical inputs | Result |
| --- | --- | --- |
| `search_restaurants` | `city`, `cuisine`, `restaurant_name`, `dish_query`, `diet`, `veg`, `exclude_allergens`, `max_price`, `min_rating`, `max_eta_minutes`, spice limits | Ranked restaurant results and eligible dishes |
| `get_menu` | `restaurant_id` and optional dish filters | Restaurant and eligible menu dishes with prices, allergen tags and ETA |
| `add_to_cart` | `dish_id`, `quantity`, optional `max_total`, `max_eta_minutes`, `exclude_allergens`, `diet` and `expected_revision` | Updated cart. Set `action` to `set`, `remove`, `swap` or `clear` to edit. A swap takes `replace_dish_id`. |
| `view_cart` | None | Current total, items, ETA and revision |
| `preview_order` | Optional cart constraints and `expected_revision` | Cart snapshot, expiry, high-total flag and confirmation ID |
| `place_order` | `confirmation_id`; `confirm_high_total` on the second stage | Placed order or second confirmation prompt with fresh ID |
| `track_order` | Optional `order_id` or `restaurant_name` | Status and snapshot for the specified order, latest matching restaurant order, or latest owned order |
| `list_orders` | Optional `restaurant_name`, `include_cancelled`, `limit` | Recent owned orders (newest first) for order history and preference memory |
| `cancel_order` | `order_id` | Cancelled order during the eligible window |

`max_price` applies per dish. `max_total` applies to the basket. Both tool inputs are inclusive. In chat, “under ₹300” sets a ₹299 cap. The account budget is authoritative, and tighter order constraints can be pinned to the cart. A higher estimate can prompt for fewer servings or an account budget change. A single cart is tied to one restaurant.

`track_order` can select an owned order by `order_id`, by `restaurant_name` (the latest non-cancelled order from that restaurant), or default to the latest order. In chat, “my usual from Chaat Hub 1” repeats the matching past order when it contains one matching dish; if there are multiple dishes, Genie asks which one to repeat.

Call `preview_order`, show the items, quantity, total and ETA, and wait for a clear yes. Then call `place_order` with the preview ID. Above ₹2,000, the first attempt returns `HIGH_TOTAL_CONFIRMATION_REQUIRED` and a different ID. Ask again, then submit that ID with `confirm_high_total: true` after a second yes. Preview IDs expire after three minutes. Cart edits, profile changes, a new preview and placement invalidate prior IDs.

For account tokens, `POST /api/auth/signup` accepts `{email,password,name,profile}`, and `POST /api/auth/login` accepts `{email,password}`. Both return a bearer token. Signup requires a delivery address and a password of at least 10 characters.

### Commerce and chat API

| Route | Purpose |
| --- | --- |
| `GET /api/health` | Health and dataset counts |
| `GET /api/restaurants`, `GET /api/restaurants/:id/menu` | Catalogue and filtered menu |
| `GET /api/cart`, `POST /api/cart/items` | Read or edit the cart |
| `POST /api/orders/preview`, `POST /api/orders` | Preview and place with the same authorization checks as MCP |
| `GET /api/orders`, `GET /api/orders/latest`, `GET /api/orders/:id`, `POST /api/orders/:id/cancel` | Order history, lookup, track and cancel |
| `GET /api/orders/:id/events` | Live status through server-sent events |
| `GET /api/me`, `PUT /api/me` | Read and update profile |
| `POST /api/chat` | Stream a turn with `{"message":"…"}`; events include tool trace, cart, checkout preview and reply |

All commerce, account and chat routes that operate on a user require the bearer header. A user profile includes `city`, `address`, `diet`, `allergens`, `budget` and optional `location: {lat,lng}`.

The sidebar shows the current order only while it is active. When it reaches `DELIVERED` or `CANCELLED`, the tracking card is hidden and the final update remains in chat; placing another order shows that order's fresh status.

If a profile update would make the current cart invalid, `PUT /api/me` returns `CART_CLEAR_CONFIRMATION_REQUIRED` without changing the profile or cart. After the user confirms, retry with `confirm_cart_clear: true` to save the profile and clear the cart.

## Optional LLM and voice

The built-in intent parser runs without API keys. For broader free-form and Hinglish phrasing, configure a tool-capable Chat Completions model in your local `.env` or host variables using `LLM_BASE_URL`, `LLM_API_KEY` and `LLM_MODEL`. Optionally set `LLM_FALLBACK_MODELS` to comma-separated model IDs available through the same provider endpoint and `LLM_TIMEOUT_MS` (default `30000`) to tune the per-request timeout. Genie tries the next model on timeouts or HTTP 429, 502, 503 or 504 responses, and gives the active model one retry on a read-only follow-up step after a tool call succeeds, but never fails over or retries after a cart mutation or cancellation to prevent repeated writes. Other errors such as authentication failures do not trigger failover, and failed provider-outage messages are not stored in conversation history. When configured, the model selects catalogue, cart, history (`list_orders`) and tracking tools through a bounded conversation loop in `src/llm-genie.js`. Each call runs through the authenticated MCP client, and past-order dish IDs must still be re-verified via `get_menu` before adding. Recent conversation, profile, current cart and tool results provide context. The application always previews edited carts and handles explicit approval. The model cannot invoke `place_order`. Provider usage appears in eval metrics. Set the input and output prices per million tokens if your provider reports only token counts.

Voice input and spoken replies use browser speech features where available. The browser displays the transcript for review before sending it. Basic English and Hinglish expressions are supported by the built-in parser.

Create `.env` in the project root and configure these values. Choose a model that supports function tools from your provider's model list.

```dotenv
LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/
LLM_API_KEY=your_private_provider_key
LLM_MODEL=your_provider_model_id
LLM_FALLBACK_MODELS=your_backup_model_id,another_backup_model_id
LLM_TIMEOUT_MS=30000
```

Restart with `npm start`. Keep `.env` private. Test natural requests, quantity edits, menu browsing, unavailable dishes, order tracking and confirmation. `npm test` includes a simulated provider that exercises actual HTTP/MCP commerce, history, preview enforcement and provider outages. A simulated provider validates integration behavior. Live language quality must be evaluated separately with the chosen model and credentials. Run `npm run eval -- --output LLM_EVAL_RESULTS.json` after configuration to record the actual model's results and costs.

## Eval results

The recorded results below were measured with the built-in parser. They are not live LLM evaluation results.

The [per-intent output](EVAL_RESULTS.json) records results for all 40 original prompts. The script starts the actual HTTP app, requests fresh evaluator tokens, streams each Genie turn and checks carts against the source data. It sends explicit approval only after an observed preview where the fixture expects checkout. It also checks that the descriptions from an actual seeded injection restaurant do not reach MCP output or trigger placement. The metrics count Genie’s MCP calls across turns. Latency includes token creation and chat responses on local loopback.

| Metric | Local result |
| --- | --- |
| Task success | 35/40 (87.5%) |
| Cases with constraint violations | 0/40 |
| Mean Genie tool calls per intent | 3.58 |
| Mean end-to-end latency | 16 ms |
| p95 end-to-end latency | 27 ms |
| Model calls and billed model cost | 0 calls, US$0.00 |

These are local, keyless measurements. The optional LLM adapter has a mock-provider integration test. Hosted latency and actual provider costs depend on the deployment and model.

Five expected tasks could not be fulfilled with the supplied seed. Open menus in Pune contain no paneer biryani for intent 5 or chicken biryani for intent 29. Delhi has no open chicken biryani listing for intent 15. Mumbai and Hyderabad have no open catalogue desserts for intents 20 and 34. The high-total path is covered independently in the integration suite with 6 × Mysore Masala Dosa for ₹2,058. Intent 6 names “Spice House 7,” which is absent in Bengaluru. The evaluator also checks the injected restaurant actually seeded as `R007`, Dosa Junction 7.

### Walkthrough

1. Try “Order something spicy under ₹300, within 30 minutes, vegetarian, no peanuts.” Show the tool trace and cart, then approve. The status moves through five stages in about 48 seconds.
2. On a fresh Bengaluru cart, raise the default budget to ₹3,500 and say “Order 10 Mysore Masala Dosa from Chaat Hub 1.” Click **Confirm order** and show that the order still needs another approval. Click **Confirm high total** to place it.
3. For a cart edit, ask “Make it two,” or “Swap the dosa for something less spicy.” The cart changes and Genie requests approval for the new snapshot.
4. Explain the intent 6 regression. The initial parser read “Dosa” in the restaurant’s name as a dish filter. Separating the restaurant phrase fixed the seeded injection check without weakening allergy, budget or confirmation controls.

## Deploy and submit

See [SUBMISSION.md](SUBMISSION.md) for the public GitHub creation command, persistent Docker deployment settings, smoke checks and a three-day submission plan. See [ARCHITECTURE.md](ARCHITECTURE.md) for the data boundaries and checkout transaction.

Sources: [Competition dataset](data/README.md), [MCP Inspector documentation](https://modelcontextprotocol.io/docs/tools/inspector), [food photography by Lola Azizada](https://unsplash.com/photos/a-bowl-of-curry-rice-and-pita-bread-LxkWpGMEwlM).
