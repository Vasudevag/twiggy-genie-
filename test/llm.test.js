import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { start } from '../src/server.js';

const tool = (name, args) => ({ role: 'assistant', content: null,
  tool_calls: [{ id: `call_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

test('LLM uses real MCP results, cannot place, previews edits, remembers turns and reports outages', async t => {
  const replies = [
    tool('get_menu', { restaurant_id: 'R001', dish_query: 'Mysore Masala Dosa' }),
    tool('add_to_cart', { dish_id: 'D0001', quantity: 1 }),
    tool('place_order', { confirmation_id: 'invented' }),
    { role: 'assistant', content: 'Ready.' },
  ];
  const requests = [];
  const provider = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const message = replies.shift();
    res.setHeader('Content-Type', 'application/json');
    if (typeof message === 'number' || !message) {
      res.statusCode = message ?? 503;
      res.end('{}');
      return;
    }
    res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 20, completion_tokens: 10, cost: 0.001 } }));
  }).listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => provider.close());
  const app = await start({ port: 0, dbPath: ':memory:', textDelay: 0, env: {
    LLM_API_KEY: 'test-only', LLM_MODEL: 'mock-tools', LLM_FALLBACK_MODELS: 'backup, backup, spare',
    LLM_BASE_URL: `http://127.0.0.1:${provider.address().port}`,
  } });
  t.after(() => app.stop());
  const tokenResponse = await fetch(`${app.url}/api/eval/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 500 }) });
  const { token } = await tokenResponse.json();
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  async function say(message) {
    const response = await fetch(`${app.url}/api/chat`, { method: 'POST', headers, body: JSON.stringify({ message }) });
    const frames = (await response.text()).split('\n\n');
    const done = frames.find(frame => frame.startsWith('event: done\n'));
    assert.ok(done, frames.join('\n'));
    return JSON.parse(done.split('\ndata: ')[1]);
  }
  const preview = await say('Could you get me that Mysore breakfast from Chaat Hub 1? No peanuts, below 400.');
  assert.equal(preview.outcome, 'preview');
  assert.equal(preview.cart.total, 343);
  assert.equal(preview.cart.budget_limit, 399);
  assert.equal(preview.metrics.model_calls, 4);
  assert.ok(requests.every(request => !request.tools.some(entry => entry.function.name === 'place_order')));
  assert.ok(requests.every(request => request.tools.some(entry => entry.function.name === 'list_orders')));
  assert.match(requests[3].messages.at(-1).content, /not permitted/);
  const placed = await say('Yes');
  assert.equal(placed.outcome, 'placed');
  replies.push(tool('track_order', {}), { role: 'assistant', content: 'Your order has been placed.' });
  const tracked = await say('Any update on dinner?');
  assert.equal(tracked.outcome, 'reply');
  assert.ok(requests.at(-1).messages.some(message => message.role === 'tool' && message.content.includes('PLACED')));
  assert.ok(requests.at(-1).messages.some(message => message.role === 'user' && message.content.includes('Mysore breakfast')));
  replies.push(
    tool('list_orders', {}),
    tool('add_to_cart', { dish_id: 'D0001', quantity: 1 }),
    tool('get_menu', { restaurant_id: 'R001', dish_query: 'Mysore Masala Dosa' }),
    { role: 'assistant', content: 'Your usual is Mysore Masala Dosa from Chaat Hub 1.' },
  );
  const usual = await say('What is my usual?');
  assert.equal(usual.outcome, 'reply');
  const usualMessages = requests.at(-1).messages;
  assert.ok(usualMessages.some(message => message.role === 'tool' && message.content.includes(placed.order.order_id)));
  assert.ok(usualMessages.some(message => message.role === 'tool' && message.content.includes('Search the catalogue or get the menu before selecting a dish ID.')));
  const beforeCancel = requests.length;
  replies.push(tool('cancel_order', { order_id: placed.order.order_id }), 503);
  const cancelled = await say('Cancel my order');
  assert.equal(cancelled.outcome, 'reply');
  assert.match(cancelled.message, /order was cancelled/i);
  assert.deepEqual(requests.slice(beforeCancel).map(request => request.model), ['mock-tools', 'mock-tools']);
  replies.push(tool('search_restaurants', { limit: 5 }), { role: 'assistant', content: 'Here are some eligible menu choices.' });
  const browse = await say('can you give me the menu');
  assert.equal(browse.outcome, 'reply');
  const browseInput = JSON.parse(requests.at(-2).messages.at(-1).content);
  assert.equal(browseInput.fresh_search, true);
  assert.equal(requests.at(-2).messages.filter(message => message.role === 'user').length, 1);

  const beforeFallback = requests.length;
  replies.push(429, 503, tool('track_order', {}), { role: 'assistant', content: 'Your order is progressing.' });
  const recovered = await say('Where is my dinner now?');
  assert.equal(recovered.outcome, 'reply');
  assert.equal(recovered.metrics.model_calls, 4);
  assert.deepEqual(requests.slice(beforeFallback).map(request => request.model), ['mock-tools', 'backup', 'spare', 'spare']);
  assert.deepEqual(requests[beforeFallback].messages, requests[beforeFallback + 1].messages);
  assert.deepEqual(requests[beforeFallback + 1].messages, requests[beforeFallback + 2].messages);

  const beforeAuthError = requests.length;
  replies.push(401);
  assert.equal((await say('Any update on dinner?')).outcome, 'provider_error');
  assert.equal(requests.length - beforeAuthError, 1);
  assert.equal(requests.at(-1).model, 'mock-tools');

  const fallback = await say('give me sweets under 300');
  assert.ok(fallback.menu.length > 0);
  assert.ok(fallback.menu.every(dish => dish.price < 300));
  const outage = await say('Any update on dinner?');
  assert.equal(outage.outcome, 'provider_error');
  assert.deepEqual(requests.slice(-3).map(request => request.model), ['mock-tools', 'backup', 'spare']);

  const beforeEdit = requests.length;
  replies.push(429, tool('get_menu', { restaurant_id: 'R001', dish_query: 'Mysore Masala Dosa' }),
    tool('add_to_cart', { dish_id: 'D0001', quantity: 1 }), 503);
  const edited = await say('Please add one Mysore Masala Dosa from Chaat Hub 1.');
  assert.equal(edited.outcome, 'preview');
  assert.equal(edited.cart.total, 343);
  assert.deepEqual(requests.slice(beforeEdit).map(request => request.model), ['mock-tools', 'backup', 'backup', 'backup']);
});

test('LLM falls back on timeout, retries a timed-out follow-up once, and does not save outages in history', async t => {
  const queue = [];
  const requests = [];
  const provider = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const next = queue.shift();
    res.setHeader('Content-Type', 'application/json');
    if (next === 'timeout') {
      const timer = setTimeout(() => { if (!res.destroyed) res.end('{}'); }, 500);
      res.on('close', () => clearTimeout(timer));
      return;
    }
    if (typeof next === 'number' || !next) {
      res.statusCode = next ?? 503;
      res.end('{}');
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: next }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0 } }));
  }).listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => provider.close());
  const app = await start({ port: 0, dbPath: ':memory:', textDelay: 0, env: {
    LLM_API_KEY: 'test-only', LLM_MODEL: 'primary', LLM_FALLBACK_MODELS: 'backup',
    LLM_BASE_URL: `http://127.0.0.1:${provider.address().port}`, LLM_TIMEOUT_MS: '150',
  } });
  t.after(() => app.stop());
  const tokenResponse = await fetch(`${app.url}/api/eval/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ city: 'Hyderabad', diet: 'veg', allergens: ['peanut'], budget: 500 }) });
  const { token } = await tokenResponse.json();
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  async function say(message) {
    const response = await fetch(`${app.url}/api/chat`, { method: 'POST', headers, body: JSON.stringify({ message }) });
    const frames = (await response.text()).split('\n\n');
    const done = frames.find(frame => frame.startsWith('event: done\n'));
    assert.ok(done, frames.join('\n'));
    return JSON.parse(done.split('\ndata: ')[1]);
  }

  // Exact production failure: primary returns 503, backup calls a tool, then times out once on step 1 and recovers on retry.
  queue.push(503, tool('search_restaurants', { limit: 2 }), 'timeout', { role: 'assistant', content: 'Found two options.' });
  const recovered = await say('Any more spicy veg options?');
  assert.equal(recovered.outcome, 'reply');
  assert.equal(recovered.message, 'Found two options.');
  assert.deepEqual(requests.map(request => request.model), ['primary', 'backup', 'backup', 'backup']);

  // Primary timing out on step 0 switches to backup.
  const beforeTimeoutFallback = requests.length;
  queue.push('timeout', { role: 'assistant', content: 'Backup answered.' });
  const switched = await say('What else?');
  assert.equal(switched.outcome, 'reply');
  assert.equal(switched.message, 'Backup answered.');
  assert.deepEqual(requests.slice(beforeTimeoutFallback).map(request => request.model), ['primary', 'backup']);

  // Outage message must not be saved into conversation history.
  queue.push(503, 503);
  const failed = await say('Show more please');
  assert.equal(failed.outcome, 'provider_error');
  const beforeNext = requests.length;
  queue.push({ role: 'assistant', content: 'Back online.' });
  const nextTurn = await say('Still there?');
  assert.equal(nextTurn.outcome, 'reply');
  assert.ok(requests[beforeNext].messages.every(message => !String(message.content ?? '').includes('AI service is unavailable')));

  // Refresh/reset on an empty cart clears old chat memory so prior filters do not stick.
  const reset = await fetch(`${app.url}/api/chat/reset`, { method: 'POST', headers });
  assert.equal(reset.status, 204);
  const afterReset = requests.length;
  queue.push({ role: 'assistant', content: 'Fresh search.' });
  await say('Now i need any sweets');
  assert.equal(requests[afterReset].messages.filter(message => message.role === 'user').length, 1);

  // After placing an order, a new dish request starts fresh without old under-300/ETA history.
  queue.push(
    tool('get_menu', { restaurant_id: 'R100' }),
    tool('add_to_cart', { dish_id: 'D2493', quantity: 1, max_total: 299, max_eta_minutes: 30 }),
    { role: 'assistant', content: 'Ready.' },
  );
  const preview = await say('Order spicy veg under 300 within 30 minutes from Masala Point 100');
  assert.equal(preview.outcome, 'preview');
  const placed = await say('Yes');
  assert.equal(placed.outcome, 'placed');
  const afterOrder = requests.length;
  queue.push({ role: 'assistant', content: 'Searching fresh for paneer biryani.' });
  await say('order any panner briyani');
  const freshPayload = JSON.parse(requests[afterOrder].messages.at(-1).content);
  assert.equal(freshPayload.fresh_search, true);
  assert.equal(freshPayload.constraints.max_total, undefined);
  assert.equal(freshPayload.constraints.max_eta_minutes, undefined);
  assert.equal(requests[afterOrder].messages.filter(message => message.role === 'user').length, 1);
});
