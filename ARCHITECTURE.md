# Twiggy architecture

```mermaid
flowchart LR
    Browser["Genie web chat"] -->|SSE and bearer token| Agent["Genie controller"]
    Agent -->|Streamable HTTP| MCP["Twiggy MCP"]
    Client["MCP Inspector or assistant"] -->|Bearer token| MCP
    MCP --> Commerce["Commerce rules"]
    API["Commerce REST API"] --> Commerce
    Commerce --> Store["SQLite and seed catalogue"]
```

## Data and interfaces

- `src/catalogue.js` loads the competition JSON files at startup. Restaurant IDs and dish IDs are stable. Public outputs use a restaurant field allowlist that excludes descriptions. Allergen tags are normalized, and explicit dish names add conservative tags where applicable. Unverified allergy categories block cart selection until there is suitable data.
- `src/schemas.js` defines Zod schemas for both input and structured output. `src/mcp.js` uses the official MCP SDK and a stateless Streamable HTTP transport, with a user resolved from the bearer header on each request.
- `src/store.js` stores users, sessions, cart items, confirmation claims, immutable order snapshots and ongoing Genie state. Each mutable record belongs to a user. Passwords use salted scrypt. Session secrets are randomly generated, stored as digests and expiry-checked. Account tokens are revocable.
- `src/commerce.js` enforces availability, delivery city, diet, allergens, total and ETA. The two interfaces call these same rules. The open flag from the seed is the simulator’s operational state. Open hours are shown as catalogue metadata.
- `src/genie.js` decides which MCP calls are allowed at each stage. A browser sees tool activity and cart changes as they happen. `src/intent.js` handles local parsing and optional LLM intent extraction. With model credentials configured, `src/llm-genie.js` sends up to six recent conversation turns, the current profile and cart, and sanitized MCP results to the provider. The bounded tool loop executes at most eight model rounds. The model has no order-placement tool. Read-only `list_orders` enables past-order memory in LLM mode while still requiring fresh eligibility checks before adding dishes. Transient timeouts and HTTP 429/502/503/504 responses fail over to `LLM_FALLBACK_MODELS` (never after a cart or order mutation), and outage errors are excluded from conversation history. Cart changes trigger a code-controlled preview. Provider failures return an explicit service error and still preview any successful cart edit.
- `public/` serves the browser interface. The browser submits typed messages or a user-reviewed voice transcript, renders data via text nodes, and follows an owned order through SSE.

## Checkout transaction

```mermaid
stateDiagram-v2
    [*] --> Preview
    Preview --> Placed: Approve within limit
    Preview --> HighTotal: Approve above ₹2,000
    HighTotal --> Placed: Approve again with fresh ID
    Preview --> Expired: Expiry or cart change
    HighTotal --> Expired: Expiry or cart change
    Placed --> [*]
```

A confirmation is a random, short-lived value tied to one user and one cart revision. The commerce service checks ownership, revision, stage and expiry inside a transaction. It rechecks the current cart against profile and basket constraints, records the order snapshot, clears the cart and removes confirmation claims atomically. SQLite serializes competing writes, so concurrent requests can place an order only once. The first approval of a high total rotates the claim and leaves the basket intact. Genie displays the exact preview and accepts a standalone affirmative reply for each stage. External MCP clients collect the user’s approval before submitting the claim.

## Ask versus act

A request can prepare a cart when it gives a dish, cuisine, restaurant or actionable filter. A vague request such as “something nice” gets one question. A cart edit such as “make it two” needs a uniquely identified existing item. A requested item with no eligible match produces an availability response and a question before changing constraints. Suggestions require acceptance before adding. Changing the quantity or swapping a dish creates a fresh preview. Saved limits are carried through a cart edit.

## ETA and simulator

For each dish, ETA is prep time plus `ceil(4 + 1.2 × distance_km × 60 / 28)` minutes. Distance is the Haversine distance from the restaurant to the profile location. Use city-centre coordinates when the profile has no location. A cart’s ETA is the slowest dish in that single restaurant. The estimate models a road-distance multiplier, a 28 km/h riding speed and a four-minute handoff.

The simulator derives status from the persisted placement time with 12-second steps. It moves through PLACED, ACCEPTED, PREPARING, OUT_FOR_DELIVERY and DELIVERED. Cancellation is allowed before PREPARING. Browser events are sent on changes. Time-based status derivation survives application restarts.

## Deployment model

One Node process serves HTTP, SSE and MCP with a SQLite database on a persistent disk. SQLite WAL supports concurrent requests to that service. The Docker deployment uses one replica with the writable database outside the image. The sample catalogue’s allergen labels describe the seed data. Live restaurant use would require verified ingredient and cross-contact information and a geocoding provider for text addresses.
