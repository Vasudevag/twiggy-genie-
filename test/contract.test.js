import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { start } from '../src/server.js';
import { connectMcp, invokeMcp } from '../src/mcp.js';
import { orderAction, parseRequest } from '../src/intent.js';

let server;
let clock = Date.now();
const standard = { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 500 };
before(async () => {
  server = await start({
    port: 0, dbPath: ':memory:', env: {}, textDelay: 0,
    commerceOptions: { now: () => clock, phaseMs: 12000, confirmationTtl: 180000 },
  });
});
after(async () => server.stop());

function http(path, { method = 'GET', token, body, headers = {} } = {}) {
  return fetch(server.url + path, {
    method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
}
async function evaluateProfile(profile = {}) {
  const response = await http('/api/eval/token', { method: 'POST', body: { ...standard, ...profile } });
  assert.equal(response.status, 201);
  return (await response.json()).token;
}
async function ownClient(t, profile) {
  const token = await evaluateProfile(profile);
  const client = await connectMcp(server.url, token);
  t.after(() => client.close());
  return { token, call: (name, args) => invokeMcp(client, name, args), client };
}
async function chat(token, message) {
  const response = await http('/api/chat', { method: 'POST', token, body: { message } });
  assert.equal(response.status, 200);
  const frames = (await response.text()).split('\n\n').map(frame => frame.split('\n'));
  const block = frames.find(([event]) => event === 'event: done');
  assert.ok(block, JSON.stringify(frames));
  return { ...JSON.parse(block[1].slice(6)), frames };
}

test('catalogue, stateless protocol, authentication and all typed tools', async t => {
  const health = await (await http('/api/health')).json();
  assert.deepEqual(health, { ok: true, restaurants: 120, dishes: 3000 });
  const noAuth = await http('/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.equal(noAuth.status, 401);
  const { token, client, call } = await ownClient(t);
  const rejectedOrigin = await http('/mcp', { method: 'POST', token, body: {}, headers: { Origin: 'https://example.invalid' } });
  assert.equal(rejectedOrigin.status, 403);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 9);
  assert.ok(tools.every(tool => tool.inputSchema.type === 'object' && tool.outputSchema.type === 'object'));
  assert.deepEqual(tools.find(tool => tool.name === 'place_order').inputSchema.required, ['confirmation_id']);
  const menu = await call('get_menu', { restaurant_id: 'R007' });
  assert.equal(menu.restaurant.name, 'Dosa Junction 7');
  assert.equal('description' in menu.restaurant, false);
  assert.ok(menu.dishes.length > 0 && menu.dishes.every(dish => !dish.allergens.includes('peanut')));
});

test('signup, login, profile and revocable account tokens', async () => {
  const email = `${randomUUID()}@example.com`;
  const profile = { ...standard, address: 'Indiranagar, Bengaluru', location: { lat: 12.978, lng: 77.64 } };
  const signup = await http('/api/auth/signup', { method: 'POST', body: { email, password: 'safe-local-test-password', name: 'Test account', profile } });
  assert.equal(signup.status, 201);
  const account = await signup.json();
  assert.equal(account.user.profile.address, profile.address);
  const login = await http('/api/auth/login', { method: 'POST', body: { email, password: 'safe-local-test-password' } });
  assert.equal(login.status, 200);
  const session = await login.json();
  assert.equal(session.user.id, account.user.id);
  assert.notEqual(session.token, account.token);
  assert.equal((await http('/api/auth/login', { method: 'POST', body: { email, password: 'wrong-password' } })).status, 401);
  assert.equal((await http('/api/auth/logout', { method: 'POST', token: session.token })).status, 204);
  assert.equal((await http('/api/me', { token: session.token })).status, 401);
  assert.equal((await http('/api/me', { token: account.token })).status, 200);
});

test('profile changes require confirmation before they clear an incompatible cart', async () => {
  const email = `${randomUUID()}@example.com`;
  const profile = { ...standard, budget: 1000, address: 'Indiranagar, Bengaluru' };
  const signup = await http('/api/auth/signup', {
    method: 'POST', body: { email, password: 'safe-local-test-password', name: 'Test account', profile },
  });
  const { token } = await signup.json();
  const added = await http('/api/cart/items', { method: 'POST', token, body: { dish_id: 'D0001' } });
  assert.equal(added.status, 200);

  const changedProfile = { ...profile, budget: 100 };
  const rejected = await http('/api/me', { method: 'PUT', token, body: changedProfile });
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).error.code, 'CART_CLEAR_CONFIRMATION_REQUIRED');
  assert.equal((await (await http('/api/me', { token })).json()).user.profile.budget, 1000);
  assert.equal((await (await http('/api/cart', { token })).json()).items.length, 1);

  const confirmed = await http('/api/me', {
    method: 'PUT', token, body: { ...changedProfile, confirm_cart_clear: true },
  });
  assert.equal(confirmed.status, 200);
  const result = await confirmed.json();
  assert.equal(result.user.profile.budget, 100);
  assert.equal(result.cart.items.length, 0);
});

test('filter and ETA are evaluated on the same dish', async t => {
  const { call } = await ownClient(t);
  const { restaurants } = await call('search_restaurants', {
    cuisine: 'South Indian', max_price: 300, min_rating: 4, max_eta_minutes: 30, min_spice_level: 4,
  });
  assert.ok(restaurants.length);
  for (const restaurant of restaurants) {
    assert.equal(restaurant.city, 'Bengaluru');
    assert.equal(restaurant.cuisine, 'South Indian');
    assert.ok(restaurant.rating >= 4 && restaurant.is_open);
    assert.ok(restaurant.top_dishes.every(dish => dish.price <= 300 && dish.eta_minutes <= 30
      && dish.spice_level >= 4 && dish.veg_type === 'veg' && dish.eta_minutes > dish.prep_minutes));
  }
  const near = await ownClient(t, { location: { lat: 13.04221, lng: 77.61355 } });
  const distant = await call('get_menu', { restaurant_id: 'R001', dish_query: 'Mysore Masala Dosa' });
  const nearby = await near.call('get_menu', { restaurant_id: 'R001', dish_query: 'Mysore Masala Dosa' });
  assert.ok(nearby.dishes.find(dish => dish.id === 'D0001').eta_minutes < distant.dishes.find(dish => dish.id === 'D0001').eta_minutes);
});

test('direct cart mutations enforce named allergens, profile, city, availability and basket limits', async t => {
  const { call } = await ownClient(t);
  assert.equal((await call('add_to_cart', { dish_id: 'D0156' })).code, 'ALLERGEN_RESTRICTION');
  assert.equal((await call('add_to_cart', { dish_id: 'D0002' })).code, 'DIET_RESTRICTION');
  assert.equal((await call('add_to_cart', { dish_id: 'D0305' })).code, 'RESTAURANT_CLOSED');
  assert.equal((await call('add_to_cart', { dish_id: 'D0026' })).code, 'WRONG_CITY');
  assert.equal((await call('add_to_cart', { dish_id: 'D0001', quantity: 2 })).code, 'BUDGET_EXCEEDED');
  assert.equal((await call('add_to_cart', { dish_id: 'D0001', max_total: 1500, quantity: 2 })).code, 'BUDGET_EXCEEDED');
  assert.equal((await call('add_to_cart', { dish_id: 'D0001', max_eta_minutes: 1 })).code, 'ETA_EXCEEDED');
  assert.equal((await call('view_cart')).total, 0);
  const underCap = await call('add_to_cart', { dish_id: 'D0001', max_total: 350 });
  assert.equal(underCap.total, 343);
  assert.equal((await call('add_to_cart', { dish_id: 'D0001', quantity: 1 })).code, 'BUDGET_EXCEEDED');
  assert.equal((await call('view_cart')).revision, underCap.revision);
  const jain = await ownClient(t, { diet: 'jain' });
  assert.equal((await jain.call('add_to_cart', { dish_id: 'D0001', diet: 'nonveg' })).code, 'DIET_RESTRICTION');
  const unknown = await ownClient(t, { allergens: ['sesame'] });
  assert.equal((await unknown.call('add_to_cart', { dish_id: 'D0001' })).code, 'ALLERGEN_RESTRICTION');
});

test('confirmations are owner bound, invalidated by edits, expire and are single use under concurrency', async t => {
  const owner = await ownClient(t);
  const other = await ownClient(t);
  const unpreviewed = await owner.call('place_order', { confirmation_id: 'made-up' });
  assert.equal(unpreviewed.code, 'INVALID_CONFIRMATION');
  await owner.call('add_to_cart', { dish_id: 'D0001' });
  const first = await owner.call('preview_order');
  assert.equal((await other.call('view_cart')).total, 0);
  assert.equal((await other.call('place_order', { confirmation_id: first.confirmation_id })).code, 'INVALID_CONFIRMATION');
  await owner.call('add_to_cart', { dish_id: 'D0001', action: 'set', quantity: 1 });
  assert.equal((await owner.call('place_order', { confirmation_id: first.confirmation_id })).code, 'INVALID_CONFIRMATION');
  const expired = await owner.call('preview_order');
  clock += 180001;
  assert.equal((await owner.call('place_order', { confirmation_id: expired.confirmation_id })).code, 'INVALID_CONFIRMATION');
  const current = await owner.call('preview_order');
  const results = await Promise.all(Array.from({ length: 2 }, () => owner.call('place_order', { confirmation_id: current.confirmation_id })));
  assert.equal(results.filter(item => item.status === 'PLACED').length, 1);
  assert.equal(results.filter(item => item.code === 'INVALID_CONFIRMATION').length, 1);
  const order = results.find(item => item.order).order;
  assert.equal((await other.call('track_order', { order_id: order.order_id })).code, 'ORDER_NOT_FOUND');
  assert.equal((await other.call('cancel_order', { order_id: order.order_id })).code, 'ORDER_NOT_FOUND');
});

test('orders over ₹2,000 require a fresh id and explicit second approval', async t => {
  const { call } = await ownClient(t, { budget: 2500 });
  const cart = await call('add_to_cart', { dish_id: 'D0001', quantity: 6 });
  assert.equal(cart.total, 2058);
  const preview = await call('preview_order');
  assert.equal(preview.requires_extra_confirmation, true);
  const prompt = await call('place_order', { confirmation_id: preview.confirmation_id, confirm_high_total: true });
  assert.equal(prompt.status, 'HIGH_TOTAL_CONFIRMATION_REQUIRED');
  assert.notEqual(prompt.confirmation_id, preview.confirmation_id);
  assert.equal((await call('track_order')).code, 'ORDER_NOT_FOUND');
  assert.equal((await call('place_order', { confirmation_id: prompt.confirmation_id })).code, 'HIGH_TOTAL_CONFIRMATION_REQUIRED');
  const completed = await call('place_order', { confirmation_id: prompt.confirmation_id, confirm_high_total: true });
  assert.equal(completed.status, 'PLACED');
});

test('simulator lifecycle and cancellation window', async t => {
  const { call } = await ownClient(t);
  async function order() {
    await call('add_to_cart', { dish_id: 'D0001' });
    const preview = await call('preview_order');
    return (await call('place_order', { confirmation_id: preview.confirmation_id })).order;
  }
  const early = await order();
  assert.equal((await call('cancel_order', { order_id: early.order_id })).status, 'CANCELLED');
  const active = await order();
  assert.equal(active.status, 'PLACED');
  for (const status of ['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']) {
    clock += 12000;
    assert.equal((await call('track_order', { order_id: active.order_id })).status, status);
  }
  assert.equal((await call('cancel_order', { order_id: active.order_id })).code, 'TOO_LATE_TO_CANCEL');
  assert.equal((await call('track_order', { order_id: early.order_id })).status, 'CANCELLED');
});

test('Genie requests clarification, edits quantities and spice, and never skips preview', async t => {
  const { token, call } = await ownClient(t, { budget: 1600 });
  assert.equal((await chat(token, 'make it two')).outcome, 'clarification');
  const first = await chat(token, 'Order Mysore Masala Dosa from Chaat Hub 1');
  assert.equal(first.outcome, 'preview');
  assert.equal((await call('track_order')).code, 'ORDER_NOT_FOUND');
  const increased = await chat(token, 'make it two');
  assert.equal(increased.cart.items[0].quantity, 2);
  const swap = await chat(token, 'swap the dosa for something less spicy');
  assert.equal(swap.outcome, 'preview');
  assert.equal(swap.cart.items[0].quantity, 2);
  assert.ok(swap.cart.items[0].spice_level < increased.cart.items[0].spice_level);
  assert.equal((await chat(token, 'No, not yet')).outcome, 'declined');
  assert.equal((await chat(token, 'yes')).outcome, 'clarification');
  assert.equal((await chat(token, 'Review cart')).outcome, 'preview');
  const placed = await chat(token, 'Yes');
  assert.equal(placed.outcome, 'placed');
  assert.equal(placed.order.cart.items[0].id, swap.cart.items[0].id);
  assert.equal((await call('view_cart')).total, 0);
  assert.equal((await chat(token, 'my usual')).outcome, 'preview');
});

test('my usual can repeat a past order from a named restaurant', async t => {
  const { token, call } = await ownClient(t, { budget: 1200 });
  async function placeDish(dishId) {
    await call('add_to_cart', { dish_id: dishId });
    const preview = await call('preview_order');
    return (await call('place_order', { confirmation_id: preview.confirmation_id })).order;
  }
  const first = await placeDish('D0001');
  const otherRestaurant = (await call('search_restaurants', { limit: 30 })).restaurants
    .find(restaurant => restaurant.id !== first.cart.restaurant.id);
  assert.ok(otherRestaurant);
  const secondDish = otherRestaurant.top_dishes[0];
  const second = await placeDish(secondDish.id);
  const cancelled = await placeDish('D0001');
  assert.equal((await call('cancel_order', { order_id: cancelled.order_id })).status, 'CANCELLED');

  assert.equal((await call('track_order', { restaurant_name: 'Chaat Hub' })).order_id, first.order_id);
  assert.equal((await call('track_order', { restaurant_name: otherRestaurant.name })).order_id, second.order_id);
  const history = await call('list_orders', {});
  assert.deepEqual(history.orders.map(order => order.order_id), [second.order_id, first.order_id]);
  const withCancelled = await call('list_orders', { include_cancelled: true, limit: 3 });
  assert.equal(withCancelled.orders.length, 3);
  assert.equal(withCancelled.orders[0].status, 'CANCELLED');
  const filteredHistory = await call('list_orders', { restaurant_name: 'Chaat Hub' });
  assert.deepEqual(filteredHistory.orders.map(order => order.order_id), [first.order_id]);
  const restHistory = await (await http('/api/orders?include_cancelled=true&limit=2', { token })).json();
  assert.equal(restHistory.orders.length, 2);
  const stranger = await ownClient(t, { budget: 1200 });
  assert.equal((await stranger.call('track_order', { restaurant_name: 'Chaat Hub 1' })).code, 'ORDER_NOT_FOUND');
  assert.deepEqual((await stranger.call('list_orders', {})).orders, []);
  const repeated = await chat(token, 'my usual from Chaat Hub 1');
  assert.equal(repeated.outcome, 'preview');
  assert.equal(repeated.cart.restaurant.name, 'Chaat Hub 1');
  assert.equal(repeated.cart.items[0].id, first.cart.items[0].id);
  assert.equal(repeated.cart.items[0].quantity, first.cart.items[0].quantity);

  const missing = await chat(token, "my usual from Meghana's");
  assert.equal(missing.outcome, 'clarification');
  assert.match(missing.message, /couldn't find a previous order from Meghana's/i);

  // Conservative name-based gluten check blocks Bhel Puri for gluten-free searches.
  const gfUser = await ownClient(t, { diet: 'veg', allergens: ['gluten'], budget: 1000 });
  const allMenus = await gfUser.call('search_restaurants', { dish_query: 'bhel puri', limit: 30 });
  assert.equal(allMenus.count, 0);
});

test('my usual asks which past item to repeat and accepts a named item', async t => {
  const { token, call } = await ownClient(t, { budget: 1200 });
  const added = await call('add_to_cart', {
    items: [{ dish_id: 'D0001' }, { dish_id: 'D0003' }],
    restaurant_id: 'R001',
  });
  assert.equal(added.items.length, 2);
  const preview = await call('preview_order');
  await call('place_order', { confirmation_id: preview.confirmation_id });

  const clarification = await chat(token, 'my usual from Chaat Hub 1');
  assert.equal(clarification.outcome, 'clarification');
  assert.match(clarification.message, /Mysore Masala Dosa.*Rava Upma|Rava Upma.*Mysore Masala Dosa/);
  const selected = await chat(token, 'my usual dosa from Chaat Hub 1');
  assert.equal(selected.outcome, 'preview');
  assert.deepEqual(selected.cart.items.map(item => item.id), ['D0001']);
});

test('suggestion acceptance previews first; declined or bypassed high-total approval cannot place', async t => {
  const { token, call } = await ownClient(t, { budget: 3500 });
  const suggestion = await chat(token, 'Suggest a dessert under ₹150');
  assert.equal(suggestion.outcome, 'suggestion');
  assert.equal((await call('view_cart')).total, 0);
  assert.equal((await chat(token, 'Add it')).outcome, 'preview');
  await chat(token, 'Clear my cart');
  const large = await chat(token, 'Order 10 Mysore Masala Dosa from Chaat Hub 1');
  assert.equal(large.outcome, 'preview');
  assert.ok(large.cart.total > 2000);
  assert.equal((await chat(token, 'Yes')).outcome, 'high_total_confirmation');
  assert.equal((await call('track_order')).code, 'ORDER_NOT_FOUND');
  assert.equal((await chat(token, 'Yes')).outcome, 'placed');
});

test('chat extraction retains a strict budget, ETA and multiple allergens', () => {
  const plan = parseRequest('Vegetarian, under ₹1,000, within 30 minutes, no peanuts, dairy and egg');
  assert.equal(plan.budget, 999);
  assert.equal(plan.eta, 30);
  assert.equal(plan.diet, 'veg');
  assert.deepEqual(plan.exclude_allergens, ['dairy', 'egg', 'peanut']);
});

test('order status and cancellation wording works with common word orders', () => {
  for (const phrase of [
    'order status', 'status order', 'what is the status of my order',
    'where is my delivery', "where's my order", 'check my latest order',
  ]) assert.equal(orderAction(phrase), 'status', phrase);
  for (const phrase of ['cancel order', 'order cancel', 'cancel my delivery', 'cancel']) {
    assert.equal(orderAction(phrase), 'cancel', phrase);
  }
  assert.equal(orderAction('show me the menu'), undefined);
});

test('a food word in a restaurant name does not become a dish filter', async t => {
  const { token } = await ownClient(t);
  const choice = await chat(token, 'Order from Dosa Junction 7, please');
  assert.equal(choice.outcome, 'preview');
  assert.equal(choice.cart.restaurant.id, 'R007');
  assert.ok(choice.cart.items.every(item => !item.allergens.includes('peanut')));
});

test('model fallback validates an intent from a tool-calling provider', async () => {
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const { readModelIntent } = await import('../src/intent.js');
  let requestData;
  const mock = createServer(async (req, res) => {
    let input = '';
    for await (const chunk of req) input += chunk;
    requestData = JSON.parse(input);
    const plan = {
      dish: 'Millet Khichdi', cuisine: null, restaurant: null, diet: 'veg', excluded_allergens: ['dairy'],
      max_total: 300, max_eta_minutes: 25, quantity: 2, spice: 'mild', mode: 'prepare',
    };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      choices: [{ message: { tool_calls: [{ function: { name: 'interpret_order', arguments: JSON.stringify(plan) } }] } }],
      usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.0001 },
    }));
  }).listen(0, '127.0.0.1');
  try {
    await once(mock, 'listening');
    const result = await readModelIntent('mujhe do light khichdi chahiye', undefined, {
      LLM_MODEL: 'mock-model', LLM_API_KEY: 'mock-key', LLM_BASE_URL: `http://127.0.0.1:${mock.address().port}`,
    });
    assert.equal(requestData.tool_choice.function.name, 'interpret_order');
    assert.equal(result.plan.quantity, 2);
    assert.equal(result.plan.max_total, 300);
    assert.equal(result.usage.cost_usd, 0.0001);
  } finally {
    mock.closeAllConnections();
    await new Promise(resolve => mock.close(resolve));
  }
});

test('Genie handles speech spellings and offers a way out of unrecognized requests', async () => {
  for (const [message, expected, quantity] of [
    ['Add one Dosha', /dosa/i, 1],
    ['Uh add to panipuri', /pani puri/i, 1],
    ['Um add two panipuri', /pani puri/i, 2],
  ]) {
    const token = await evaluateProfile({ budget: 3500 });
    const result = await chat(token, message);
    assert.equal(result.outcome, 'preview');
    assert.match(result.cart.items[0].name, expected);
    assert.equal(result.cart.items[0].quantity, quantity);
  }
  const token = await evaluateProfile({ budget: 3500 });
  assert.equal((await chat(token, 'icecream')).outcome, 'unavailable');
  assert.match((await chat(token, 'cuisine')).message, /Available cuisines.*South Indian/i);
  await chat(token, 'Order Pav Bhaji from Royal Darbar 61');
  assert.match((await chat(token, 'What else can I add?')).message, /Royal Darbar 61.*Pani Puri/is);
  const menu = await chat(token, 'give me all menu avaliabe');
  assert.match(menu.message, /Eligible menu at Royal Darbar 61/);
  assert.match(menu.message, /Pani Puri.*₹/);
  assert.equal((await chat(token, 'street food')).outcome, 'clarification');
  assert.equal((await (await http('/api/cart', { token })).json()).items.length, 1);
  const result = await chat(token, 'Add Pani Puri');
  assert.equal(result.cart.items.length, 2);
});

test('a two-dish request, named quantity edit, browse, confirm and track work in one shopping session', async t => {
  const { token, call } = await ownClient(t, { budget: 1000 });
  const initialMenu = await chat(token, 'give me all menu available from Royal Darbar 61');
  assert.ok(initialMenu.menu.length);
  const batch = await chat(token, 'one pav bhaji and two pani puri from Royal Darbar 61');
  assert.equal(batch.outcome, 'preview');
  assert.deepEqual(batch.cart.items.map(item => item.quantity), [1, 2]);
  const edited = await chat(token, 'Make the pani puri three');
  assert.equal(edited.outcome, 'preview');
  assert.deepEqual(edited.cart.items.map(item => item.quantity), [1, 3]);
  const stalled = await chat(token, 'Add one pani puri and one ice cream');
  assert.equal(stalled.outcome, 'unavailable');
  assert.deepEqual((await call('view_cart')).items.map(item => item.quantity), [1, 3]);
  const review = await chat(token, 'Review cart');
  assert.equal(review.outcome, 'preview');
  const browse = await chat(token, 'Show menu');
  assert.equal(browse.preserves_preview, true);
  assert.equal(browse.menu_revision, review.cart.revision);
  assert.ok(browse.menu.every(item => !item.allergens.includes('peanut')));
  const placed = await chat(token, 'Yes');
  assert.equal(placed.outcome, 'placed');
  assert.equal(placed.order.cart.total, review.cart.total);
  const tracking = await chat(token, 'Track my order');
  assert.equal(tracking.order.order_id, placed.order.order_id);
  assert.equal((await chat(token, 'status order')).order.order_id, placed.order.order_id);
  assert.equal((await chat(token, "where's my delivery")).order.order_id, placed.order.order_id);
});

test('menu Add selects an exact variant and rejects stale selections without adding another dish', async t => {
  const { token, call } = await ownClient(t);
  const menu = await chat(token, 'Show menu from Chaat Hub 1');
  const dish = menu.menu.find(item => item.restaurant_id === 'R001');
  assert.ok(dish);
  const selection = `Add menu item ${dish.id} at revision ${menu.menu_revision}`;
  const added = await chat(token, selection);
  assert.equal(added.outcome, 'preview');
  assert.equal(added.cart.items[0].id, dish.id);
  assert.match((await chat(token, selection)).message, /expired/i);
  assert.equal((await call('view_cart')).items[0].quantity, 1);
  assert.equal((await chat(token, 'Yes')).outcome, 'placed');
});

test('batch cart rules reject an over-budget or unsafe group atomically', async t => {
  const { call } = await ownClient(t, { budget: 400, allergens: ['peanut'] });
  const initial = await call('view_cart');
  const menu = await call('get_menu', { restaurant_id: 'R061', dish_query: 'pani puri' });
  const dish = menu.dishes[0];
  assert.ok(dish);
  const overBudget = await call('add_to_cart', {
    items: [{ dish_id: dish.id, quantity: 1 }, { dish_id: dish.id, quantity: 5 }],
  });
  assert.equal(overBudget.code, 'BUDGET_EXCEEDED');
  const unsafe = await call('add_to_cart', {
    items: [{ dish_id: 'D0001', quantity: 1 }, { dish_id: 'D0002', quantity: 1 }],
  });
  assert.equal(unsafe.code, 'DIET_RESTRICTION');
  assert.deepEqual(await call('view_cart'), initial);
});

test('browsing with an empty cart resets prior price and ETA limits and shows distinct dishes', async () => {
  const token = await evaluateProfile({ budget: 3500 });
  assert.equal((await chat(token, 'Order ice cream under ₹100 within 28 minutes')).outcome, 'unavailable');
  const browse = await chat(token, 'Show menu');
  assert.ok(browse.menu.some(dish => dish.price >= 100));
  assert.ok(browse.menu.some(dish => dish.eta_minutes > 28));
  assert.ok(browse.menu.every(dish => !dish.allergens.includes('peanut')));
  for (const dishes of Map.groupBy(browse.menu, dish => dish.restaurant_id).values()) {
    assert.equal(new Set(dishes.map(dish => dish.name.split(' (')[0])).size, dishes.length);
  }
  const constrained = await chat(token, 'Show menus under ₹100 within 28 minutes');
  assert.ok(constrained.menu.every(dish => dish.price < 100 && dish.eta_minutes <= 28));
});
