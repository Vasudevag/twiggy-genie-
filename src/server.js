import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { dishes, restaurants } from './catalogue.js';
import { createCommerce } from './commerce.js';
import { runGenie } from './genie.js';
import { connectMcp, serveMcp, toolsFor } from './mcp.js';
import { city, loginSchema, profileSchema, registerSchema } from './schemas.js';
import { AppError, openStore } from './store.js';

const publicPath = fileURLToPath(new URL('../public', import.meta.url));
const defaultPath = fileURLToPath(new URL('../var/twiggy.sqlite', import.meta.url));
const originsFor = (env, port) => new Set([
  `http://localhost:${port}`, `http://127.0.0.1:${port}`,
  ...(env.APP_ORIGIN ?? '').split(',').map(value => value.trim()).filter(Boolean),
]);
const searchNumberKeys = ['max_price', 'min_rating', 'min_dish_rating', 'max_eta_minutes', 'min_spice_level', 'max_spice_level', 'limit'];
const searchBooleanKeys = ['open_only', 'veg', 'jain_friendly'];
const chatInput = z.object({ message: z.string().trim().min(1).max(600) });

function parseQuery(query) {
  const args = { ...query };
  for (const key of searchNumberKeys) if (typeof args[key] === 'string' && args[key].trim()) args[key] = Number(args[key]);
  for (const key of searchBooleanKeys) if (args[key] === 'true' || args[key] === 'false') args[key] = args[key] === 'true';
  if (typeof args.exclude_allergens === 'string') args.exclude_allergens = args.exclude_allergens.split(',');
  return args;
}

export function createApp({ env = process.env, dbPath = env.DB_PATH || defaultPath, commerceOptions = {}, textDelay = 10 } = {}) {
  const app = express();
  const store = openStore(dbPath);
  const commerce = createCommerce(store, commerceOptions);
  const table = toolsFor(commerce);
  const activeChats = new Set();
  const streamsPerUser = new Map();
  if (env.TRUST_PROXY_HOPS && /^[1-9]$/.test(env.TRUST_PROXY_HOPS)) app.set('trust proxy', Number(env.TRUST_PROXY_HOPS));
  app.disable('x-powered-by');
  app.use(helmet({ contentSecurityPolicy: {
    directives: {
      'default-src': ["'self'"], 'script-src': ["'self'"], 'style-src': ["'self'"],
      'img-src': ["'self'", 'data:'], 'font-src': ["'self'"], 'connect-src': ["'self'"],
      'upgrade-insecure-requests': null,
    },
  } }));
  app.use(express.json({ limit: '32kb' }));
  app.use('/api', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.use('/mcp', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  function auth(req, res, next) {
    const match = req.get('Authorization')?.match(/^Bearer ([A-Za-z0-9_-]+)$/i);
    req.token = match?.[1];
    req.user = store.authenticate(req.token);
    if (!req.user) {
      res.set('WWW-Authenticate', 'Bearer realm="twiggy"');
      throw new AppError('UNAUTHORIZED', 'Use a valid Twiggy bearer token.', 401);
    }
    next();
  }

  function checkOrigin(req, _res, next) {
    const origin = req.get('Origin');
    if (origin && !originsFor(env, req.socket.localPort).has(origin)) {
      throw new AppError('ORIGIN_NOT_ALLOWED', 'This request origin is not configured.', 403);
    }
    next();
  }

  function throttle(limit, windowMs, keyGenerator) {
    return rateLimit({
      limit, windowMs, standardHeaders: 'draft-8', legacyHeaders: false,
      message: { error: { code: 'RATE_LIMITED', message: 'Too many requests. Please wait and try again.' } },
      ...(keyGenerator ? { keyGenerator } : {}),
    });
  }
  const authLimit = throttle(18, 15 * 60000);
  const demoLimit = throttle(40, 15 * 60000);
  const evalLimit = throttle(120, 10 * 60000);
  const chatLimit = throttle(60, 60000, req => req.user.id);
  const mcpLimit = throttle(240, 60000, req => req.user.id);
  app.get('/api/health', (_req, res) => res.json({ ok: true, restaurants: restaurants.length, dishes: dishes.length }));
  app.post('/api/auth/signup', checkOrigin, authLimit, async (req, res) => res.status(201).json(await store.signup(registerSchema.parse(req.body))));
  app.post('/api/auth/login', checkOrigin, authLimit, async (req, res) => res.json(await store.login(loginSchema.parse(req.body))));
  app.post('/api/auth/logout', auth, (_req, res) => { store.revoke(_req.token); res.sendStatus(204); });
  app.post('/api/eval/token', checkOrigin, evalLimit, (req, res) => {
    if (env.ENABLE_EVAL_TOKENS === 'false') throw new AppError('NOT_FOUND', 'Not found.', 404);
    const { token } = store.newDemo(profileSchema.parse(req.body));
    res.status(201).json({ token });
  });
  app.post('/api/demo/token', checkOrigin, demoLimit, (req, res) => {
    if (env.ENABLE_DEMO === 'false') throw new AppError('NOT_FOUND', 'Not found.', 404);
    const selectedCity = city.parse(req.body?.city ?? 'Bengaluru');
    res.status(201).json(store.newDemo(profileSchema.parse({ city: selectedCity, diet: 'veg', allergens: ['peanut'], budget: 500 }), 'demo'));
  });
  app.get('/api/me', auth, (req, res) => res.json({ user: req.user }));
  app.put('/api/me', auth, (req, res) => {
    const input = profileSchema.extend({
      address: z.string().trim().min(3).max(250),
      confirm_cart_clear: z.boolean().optional(),
    }).parse(req.body);
    if (req.user.kind === 'eval') throw new AppError('FIXED_EVAL_PROFILE', 'Request a new token to test another profile.', 403);
    const { confirm_cart_clear: confirmCartClear, ...profile } = input;
    const user = commerce.updateProfile(req.user.id, profile, confirmCartClear);
    store.saveGenie(req.user.id, {});
    res.json({ user, cart: commerce.viewCart(req.user.id) });
  });

  const rest = (name, status = 200, params = req => req.body ?? {}) => (req, res) => {
    const tool = table[name];
    res.status(status).json(tool.output.parse(tool.invoke(req.user.id, tool.input.parse(params(req)))));
  };
  app.get('/api/restaurants', auth, rest('search_restaurants', 200, req => parseQuery(req.query)));
  app.get('/api/restaurants/:id/menu', auth, rest('get_menu', 200, req => ({ ...parseQuery(req.query), restaurant_id: req.params.id })));
  app.get('/api/cart', auth, rest('view_cart', 200, () => ({})));
  app.post('/api/cart/items', auth, rest('add_to_cart'));
  app.post('/api/orders/preview', auth, rest('preview_order'));
  app.post('/api/orders', auth, rest('place_order'));
  app.get('/api/orders', auth, rest('list_orders', 200, req => ({
    ...req.query,
    ...(typeof req.query.include_cancelled === 'string' ? { include_cancelled: req.query.include_cancelled === 'true' } : {}),
    ...(typeof req.query.limit === 'string' && req.query.limit.trim() ? { limit: Number(req.query.limit) } : {}),
  })));
  app.get('/api/orders/latest', auth, rest('track_order', 200, () => ({})));
  app.get('/api/orders/:id', auth, rest('track_order', 200, req => ({ order_id: req.params.id })));
  app.post('/api/orders/:id/cancel', auth, rest('cancel_order', 200, req => ({ order_id: req.params.id })));

  app.all('/mcp', checkOrigin, auth, mcpLimit, (req, res) => {
    if (req.method === 'POST') return serveMcp(req, res, req.user, table);
    res.set('Allow', 'POST').status(405).json({
      jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method not supported by stateless transport.' },
    });
  });

  function sse(res) {
    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform, no-store',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    return (kind, data) => {
      if (!res.destroyed && !res.writableEnded) res.write(`event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`);
    };
  }

  app.post('/api/chat/reset', auth, (req, res) => {
    if (!commerce.viewCart(req.user.id).items.length) store.saveGenie(req.user.id, {});
    res.sendStatus(204);
  });
  app.post('/api/chat', auth, chatLimit, async (req, res) => {
    const { message } = chatInput.parse(req.body);
    const userId = req.user.id;
    if (activeChats.has(userId)) throw new AppError('CHAT_IN_PROGRESS', 'Wait for Genie to finish the current turn.', 409);
    activeChats.add(userId);
    const send = sse(res);
    let client;
    try {
      send('ready', {});
      client = await connectMcp(`http://127.0.0.1:${req.socket.localPort}`, req.token);
      const state = store.getGenie(userId);
      const result = await runGenie({ text: message, user: req.user, client, state, emit: send, env });
      store.saveGenie(userId, state);
      const pieces = result.message.match(/\S+\s*/g) ?? [];
      for (let index = 0; index < pieces.length && !res.destroyed; index += 3) {
        send('delta', { text: pieces.slice(index, index + 3).join('') });
        if (textDelay) await delay(textDelay);
      }
      send('done', result);
    } catch (error) {
      console.error('Genie turn failed', error.name);
      send('turn_error', { message: 'Genie could not finish this turn. Check the cart and try again.' });
    } finally {
      if (client) await client.close().catch(() => {});
      activeChats.delete(userId);
      res.end();
    }
  });

  app.get('/api/orders/:id/events', auth, (req, res) => {
    const userId = req.user.id;
    const id = req.params.id;
    const initial = commerce.track(userId, id);
    const count = streamsPerUser.get(userId) ?? 0;
    if (count >= 3) throw new AppError('TOO_MANY_STREAMS', 'Close one tracking view before opening another.', 429);
    streamsPerUser.set(userId, count + 1);
    const send = sse(res);
    let status;
    function publish(order) {
      if (status !== order.status) {
        status = order.status;
        send('order', order);
      } else {
        send('ping', {});
      }
      if (['DELIVERED', 'CANCELLED'].includes(status)) res.end();
    }
    const watch = setInterval(() => publish(commerce.track(userId, id)), 1800);
    const timeout = setTimeout(() => res.end(), 90000);
    res.on('close', () => {
      clearInterval(watch);
      clearTimeout(timeout);
      const remaining = (streamsPerUser.get(userId) ?? 1) - 1;
      if (remaining) streamsPerUser.set(userId, remaining);
      else streamsPerUser.delete(userId);
    });
    publish(initial);
  });

  app.use(express.static(publicPath, { extensions: ['html'] }));
  app.use((_req, _res, next) => next(new AppError('NOT_FOUND', 'Not found.', 404)));
  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: { code: 'INVALID_INPUT', message: 'Check the input fields.', issues: error.issues.map(({ path, message }) => ({ path, message })) } });
    }
    if (error instanceof AppError) {
      return res.status(error.status).json({ error: { code: error.code, message: error.message, details: error.details } });
    }
    if (error.status === 400 || error.status === 413) {
      return res.status(error.status).json({ error: { code: 'INVALID_JSON', message: 'Could not parse the request JSON.' } });
    }
    console.error('Server request failed', error.name);
    return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' } });
  });
  return { app, store };
}

export async function start(options = {}) {
  const { app, store } = createApp(options);
  const env = options.env ?? process.env;
  const server = app.listen(options.port ?? Number(env.PORT || 3000), '0.0.0.0');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    stop: () => new Promise((resolve, reject) => {
      server.close(error => {
        store.close();
        if (error) reject(error);
        else resolve();
      });
      server.closeAllConnections();
    }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const running = await start();
  console.log(`Twiggy and Genie are ready at ${running.url}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void running.stop());
}
