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
    if (!message) { res.statusCode = 503; res.end('{}'); return; }
    res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 20, completion_tokens: 10, cost: 0.001 } }));
  }).listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => provider.close());
  const app = await start({ port: 0, dbPath: ':memory:', textDelay: 0, env: {
    LLM_API_KEY: 'test-only', LLM_MODEL: 'mock-tools', LLM_BASE_URL: `http://127.0.0.1:${provider.address().port}`,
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
  assert.match(requests[3].messages.at(-1).content, /not permitted/);
  assert.equal((await say('Yes')).outcome, 'placed');
  replies.push(tool('track_order', {}), { role: 'assistant', content: 'Your order has been placed.' });
  const tracked = await say('Any update on dinner?');
  assert.equal(tracked.outcome, 'reply');
  assert.ok(requests.at(-1).messages.some(message => message.role === 'tool' && message.content.includes('PLACED')));
  assert.ok(requests.at(-1).messages.some(message => message.role === 'user' && message.content.includes('Mysore breakfast')));
  replies.push(tool('search_restaurants', { limit: 5 }), { role: 'assistant', content: 'Here are some eligible menu choices.' });
  const browse = await say('can you give me the menu');
  assert.equal(browse.outcome, 'reply');
  const browseInput = JSON.parse(requests.at(-2).messages.at(-1).content);
  assert.equal(browseInput.fresh_search, true);
  assert.equal(requests.at(-2).messages.filter(message => message.role === 'user').length, 1);
  const fallback = await say('give me sweets under 300');
  assert.ok(fallback.menu.length > 0);
  assert.ok(fallback.menu.every(dish => dish.price < 300));
  const outage = await say('Any update on dinner?');
  assert.equal(outage.outcome, 'provider_error');
});
