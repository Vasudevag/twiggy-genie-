import { performance } from 'node:perf_hooks';
import { AppError } from './store.js';
import { normalizeAllergens, normalizeText } from './catalogue.js';
import { enrich, orderAction, parseRequest, readModelIntent, stricterDiet } from './intent.js';
import { runLlmGenie } from './llm-genie.js';
import { HIGH_TOTAL } from './commerce.js';
import { invokeMcp } from './mcp.js';

const approval = /^(?:(?:yes|yes please|yes order|yes confirm|yes place (?:the |my )?order|confirm|confirm order|place (?:the |my )?order|haan|haan karo|ji haan|go ahead))$/;
const activeCart = request => request.quantityEdit || request.swap || request.remove;
const formatMoney = amount => `₹${amount.toLocaleString('en-IN')}`;
const safeError = error => error instanceof AppError;
const formatItems = cart => cart.items.map(item => `${item.quantity} × ${item.name}`).join(', ');
const previewText = cart => `${formatItems(cart)} from ${cart.restaurant.name} · ${formatMoney(cart.total)} · about ${cart.eta_minutes} min.`;

function selectLine(cart, text, query) {
  if (query) {
    const matches = cart.items.filter(item => normalizeText(item.name).includes(query));
    return matches.length === 1 ? matches[0] : undefined;
  }
  if (cart.items.length === 1) return cart.items[0];
  const matches = cart.items.filter(item => {
    const words = normalizeText(item.name.split(' (')[0]).split(' ').filter(word => word.length > 3);
    return words.some(word => text.includes(word));
  });
  return matches.length === 1 ? matches[0] : undefined;
}

function rankDishes(dishes) {
  return [...dishes].sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes || a.price - b.price);
}

function orderGuards(previous, request) {
  return {
    diet: stricterDiet(previous.diet, request.diet),
    exclude_allergens: normalizeAllergens([...(previous.exclude_allergens ?? []), ...request.exclude_allergens]),
    max_total: request.budget ?? previous.max_total,
    max_eta_minutes: request.eta ?? previous.max_eta_minutes,
  };
}

export async function runGenie({ text, user, client, state, emit, env }) {
  const started = performance.now();
  const normalized = normalizeText(text);
  const direct = parseRequest(text);
  let toolCalls = 0;
  let usage = { input_tokens: 0, output_tokens: 0, cost_usd: 0, cost_known: true, model_calls: 0 };
  const prior = state.pending;
  const priorOffer = state.offer;
  const call = async (name, params = {}) => {
    toolCalls += 1;
    const callId = toolCalls;
    emit('tool', { id: callId, name, phase: 'started' });
    const result = await invokeMcp(client, name, params);
    const count = result.restaurants?.length ?? result.dishes?.length;
    emit('tool', {
      id: callId, name, phase: safeError(result) ? 'blocked' : 'done',
      detail: safeError(result) ? result.message : count !== undefined ? `${count} matches` : undefined,
      code: safeError(result) ? result.code : undefined,
    });
    return result;
  };
  const finish = (message, outcome, extra = {}) => ({
    message, outcome, ...extra, metrics: { tool_calls: toolCalls, latency_ms: Math.round(performance.now() - started), ...usage },
  });
  const failure = result => finish(result.message, 'blocked', { code: result.code });
  const checkout = async (cart, guards) => {
    emit('cart', cart);
    const result = await call('preview_order', { ...guards, expected_revision: cart.revision });
    if (safeError(result)) return failure(result);
    delete state.offer;
    state.pending = { id: result.confirmation_id, stage: 1 };
    emit('preview', { cart: result.cart, expires_at: result.expires_at, high_total: result.requires_extra_confirmation, stage: 1 });
    return finish(
      `${previewText(result.cart)} ${result.requires_extra_confirmation ? 'Totals above ₹2,000 need a second approval. ' : ''}Place this order?`,
      'preview', { cart: result.cart, high_total: result.requires_extra_confirmation },
    );
  };

  if ((approval.test(normalized) && (prior || priorOffer || !env.LLM_API_KEY || !env.LLM_MODEL)) || (priorOffer && /^(add it|add that|add this)$/.test(normalized))) {
    if (!prior && priorOffer) {
      delete state.offer;
      const added = await call('add_to_cart', { ...priorOffer.guards, dish_id: priorOffer.dishId,
        quantity: priorOffer.quantity, expected_revision: priorOffer.revision });
      if (safeError(added)) return failure(added);
      state.guards = priorOffer.guards;
      return checkout(added, priorOffer.guards);
    }
    if (!prior) return finish('What would you like to order? I’ll show the cart before checkout.', 'clarification');
    const placed = await call('place_order', { confirmation_id: prior.id, confirm_high_total: prior.stage === 2 });
    if (safeError(placed)) {
      delete state.pending;
      return failure(placed);
    }
    if (placed.status === 'HIGH_TOTAL_CONFIRMATION_REQUIRED') {
      state.pending = { id: placed.confirmation_id, stage: 2 };
      emit('preview', { cart: placed.cart, expires_at: placed.expires_at, high_total: true, stage: 2 });
      return finish(`Please confirm again that you want to spend ${formatMoney(placed.cart.total)} on this order.`, 'high_total_confirmation', { cart: placed.cart });
    }
    delete state.pending;
    delete state.guards;
    delete state.waiting;
    delete state.menu;
    state.postOrder = true;
    const empty = await call('view_cart');
    if (!safeError(empty)) emit('cart', empty);
    emit('order', placed.order);
    return finish(`Order placed for ${formatItems(placed.order.cart)}. I’ll keep the progress updated here.`, 'placed', { order: placed.order });
  }
  if (/^(no|no thanks|no not yet|not yet|dont order|do not order|no order|nahi|stop)$/.test(normalized)) {
    delete state.pending;
    delete state.offer;
    return finish('Your cart is still available. Tell me what you’d like to change.', 'declined');
  }
  const orderRequest = env.LLM_API_KEY && env.LLM_MODEL ? undefined : orderAction(text);
  if (orderRequest) {
    const id = text.match(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/i)?.[0];
    const order = await call('track_order', id ? { order_id: id } : {});
    if (safeError(order)) return failure(order);
    if (orderRequest === 'cancel') {
      const cancelled = await call('cancel_order', { order_id: order.order_id });
      if (safeError(cancelled)) return failure(cancelled);
      emit('order', cancelled);
      return finish('Your order was cancelled.', 'cancelled', { order: cancelled });
    }
    emit('order', order);
    return finish(`Your order is ${order.status.toLowerCase().replaceAll('_', ' ')}.`, 'tracked', { order });
  }

  const cart = await call('view_cart');
  if (safeError(cart)) return failure(cart);
  emit('cart', cart);
  if (/^(empty|clear|reset) (?:my |the )?cart$/.test(normalized)) {
    delete state.pending;
    delete state.offer;
    const cleared = await call('add_to_cart', { action: 'clear', expected_revision: cart.revision });
    if (safeError(cleared)) return failure(cleared);
    emit('cart', cleared);
    delete state.guards;
    delete state.waiting;
    delete state.llmHistory;
    delete state.menu;
    delete state.previous;
    delete state.postOrder;
    return finish('Your cart is empty. What would you like to try?', 'cleared', { cart: cleared });
  }
  if (/^(review|preview|show) (?:my |the )?cart$|^(checkout|check out)$/.test(normalized)) {
    return cart.items.length ? checkout(cart, state.guards ?? {}) : finish('Your cart is empty. What would you like to order?', 'clarification');
  }
  if (/^(hi|hey|hello|namaste|help)$/.test(normalized)) {
    return finish('What are you craving? You can name a dish or tell me your budget, spice and delivery preferences.', 'clarification');
  }

  const exactMenuItem = normalized.match(/^add menu item ([a-z0-9]+) at revision (\d+)$/);
  if (exactMenuItem) {
    const menu = state.menu;
    const dishId = exactMenuItem[1].toUpperCase();
    const revision = Number(exactMenuItem[2]);
    if (!menu || menu.revision !== revision || cart.revision !== revision || !menu.ids.includes(dishId)) {
      return finish('That menu selection has expired. Open Browse menu again for current options.', 'clarification',
        { preserves_preview: Boolean(state.pending) });
    }
    const changed = await call('add_to_cart', {
      ...menu.guards, dish_id: dishId, expected_revision: revision,
    });
    if (safeError(changed)) return failure(changed);
    state.guards = menu.guards;
    delete state.menu;
    return checkout(changed, menu.guards);
  }

  if (env.LLM_API_KEY && env.LLM_MODEL) {
    const newSearch = Boolean(direct.browseMenu || direct.browseCuisines || direct.query || direct.cuisine || direct.restaurant || direct.broad);
    const freshSearch = !cart.items.length && (
      direct.browseMenu || direct.browseCuisines || Boolean(state.postOrder && newSearch)
    );
    if (freshSearch) {
      delete state.guards;
      delete state.postOrder;
    }
    const reply = await runLlmGenie({ text, user, client, state, env, cart,
      guards: orderGuards(freshSearch ? {} : (state.guards ?? {}), direct), freshSearch, call, checkout, finish, emit,
      setUsage: value => { usage = value; },
    });
    // On AI failure only recover with a read-only catalogue lookup.
    if (reply.outcome !== 'provider_error' || cart.items.length || direct.items || activeCart(direct)
      || !(direct.browseMenu || direct.cuisine) || direct.query) return reply;
    direct.browseMenu = true;
  }

  let request = direct;
  if (!activeCart(direct) && !direct.query && !direct.cuisine && !direct.restaurant && !direct.broad && !direct.browseCuisines && !direct.browseMenu && !/^my usual\b/.test(normalized)) {
    emit('thinking', { message: 'Checking what you asked for' });
    const interpreted = await readModelIntent(text, state.previous, env);
    usage = interpreted.usage;
    request = enrich(direct, interpreted.plan);
  }
  state.previous = text;
  const waiting = state.waiting ?? {};
  const browseCategory = request.cuisine && normalizeText(request.cuisine) === normalized;
  const browsing = request.browseCuisines || request.browseMenu || browseCategory;
  const previousGuards = state.guards ?? {};
  // An empty cart opens a new browse. Keep food restrictions, but use the saved budget
  // and any time or budget limits explicitly requested for this browse.
  const guards = orderGuards(browsing && !cart.items.length && !usage.model_calls
    ? { diet: previousGuards.diet, exclude_allergens: previousGuards.exclude_allergens }
    : previousGuards, request);
  if ((guards.max_total !== undefined && guards.max_total < 1) || (guards.max_eta_minutes !== undefined && (guards.max_eta_minutes < 1 || guards.max_eta_minutes > 240))) {
    return finish('What budget of at least ₹1 and delivery limit of up to 240 minutes should I use?', 'clarification');
  }
  if (request.quantity !== undefined && (request.quantity < 1 || request.quantity > 50)) {
    return finish('How many servings would you like, between 1 and 50?', 'clarification');
  }
  if (browsing) {
    delete state.offer;
    if (request.diet || request.exclude_allergens.length || request.budget !== undefined || request.eta !== undefined) {
      delete state.pending;
    }
    const filters = { diet: guards.diet, exclude_allergens: guards.exclude_allergens, max_eta_minutes: guards.max_eta_minutes, min_spice_level: request.minSpice, max_spice_level: request.maxSpice };
    const budget = Math.min(cart.budget_limit, guards.max_total ?? Infinity);
    const menuDetails = dishes => {
      state.menu = { ids: dishes.map(dish => dish.id), guards, revision: cart.revision };
      return { menu: dishes, menu_revision: cart.revision, preserves_preview: Boolean(state.pending) };
    };
    if (cart.restaurant && (!request.restaurant || normalizeText(cart.restaurant.name).includes(normalizeText(request.restaurant))) && (request.browseMenu || (browseCategory && request.cuisine === cart.restaurant.cuisine))) {
      const remaining = budget - cart.total;
      if (remaining <= 0) return finish('Your cart has reached its budget. You can say “Review cart” or remove an item first.', 'unavailable');
      const menu = await call('get_menu', { ...filters, restaurant_id: cart.restaurant.id, max_price: remaining });
      if (safeError(menu)) return failure(menu);
      const names = [...new Set(menu.dishes.map(dish => `${dish.name} · ${formatMoney(dish.price)}`))];
      return finish(names.length && menu.restaurant.is_open
        ? `Eligible menu at ${menu.restaurant.name}:\n${names.map(name => `• ${name}`).join('\n')}\n\nWhich dish would you like to add?`
        : `I found no eligible additions from ${cart.restaurant.name}. You can say “Review cart” or “Clear cart” to start again.`, 'clarification',
      menuDetails(menu.restaurant.is_open ? menu.dishes : []));
    }
    const result = await call('search_restaurants', { ...filters, restaurant_name: request.restaurant, cuisine: request.cuisine, max_price: budget, limit: 20 });
    if (safeError(result)) return failure(result);
    if ((request.browseMenu || browseCategory) && result.restaurants.length) {
      const options = [];
      const listings = [];
      for (const restaurant of result.restaurants.slice(0, 5)) {
        const menu = await call('get_menu', { ...filters, restaurant_id: restaurant.id, max_price: budget });
        if (safeError(menu)) return failure(menu);
        if (!menu.restaurant.is_open) continue;
        const dishGroups = Map.groupBy(menu.dishes, dish => normalizeText(dish.name.split(' (')[0]));
        const dishes = request.restaurant ? menu.dishes : [...dishGroups.values()].slice(0, 3).map(group => group[0]);
        if (!dishes.length) continue;
        listings.push(`${restaurant.name}: ${dishes.map(dish => `${dish.name} · ${formatMoney(dish.price)}`).join(', ')}`);
        options.push(...dishes.map(dish => ({ ...dish, restaurant_name: restaurant.name })));
      }
      if (!listings.length) return finish('The matching menus are currently unavailable.', 'unavailable');
      const heading = request.restaurant ? 'Matching restaurant menus' : `Menu highlights in ${user.profile.city}`;
      return finish(`${heading}:\n${listings.join('\n')}\n\nWhich dish would you like?`, 'clarification', menuDetails(cart.restaurant ? [] : options));
    }
    const cuisines = [...new Set(result.restaurants.map(restaurant => restaurant.cuisine))];
    return finish(cuisines.length
      ? `Available cuisines in ${user.profile.city} include ${cuisines.join(', ')}. Which would you like to explore?`
      : 'I found no open menus that fit your current preferences and budget.', 'clarification', { preserves_preview: Boolean(state.pending) });
  }
  delete state.pending;
  delete state.offer;
  const cartArgs = { ...guards, expected_revision: cart.revision };
  if (request.items && !activeCart(request)) {
    const items = request.items;
    if (items.length > 8 || items.some(item => !item.query || item.quantity < 1 || item.quantity > 50)) {
      return finish('Which dishes and quantities should I add? Try “Add one pav bhaji and two pani puri.”', 'clarification');
    }
    const availableBudget = Math.min(cart.budget_limit, guards.max_total ?? Infinity) - cart.total;
    const filters = { diet: guards.diet, exclude_allergens: guards.exclude_allergens,
      max_eta_minutes: Math.min(guards.max_eta_minutes ?? Infinity, cart.max_eta_minutes ?? Infinity),
      min_spice_level: request.minSpice, max_spice_level: request.maxSpice };
    if (!Number.isFinite(filters.max_eta_minutes)) delete filters.max_eta_minutes;
    if (availableBudget < 1) return finish('Your cart has reached its budget. Remove an item or review the cart.', 'budget_limit');
    let restaurants = cart.restaurant ? [cart.restaurant] : [];
    if (!cart.restaurant) {
      const search = await call('search_restaurants', { ...filters, dish_query: items[0].query, restaurant_name: request.restaurant, limit: 20 });
      if (safeError(search)) return failure(search);
      restaurants = search.restaurants;
    }
    for (const restaurant of restaurants) {
      if (request.restaurant && !normalizeText(restaurant.name).includes(normalizeText(request.restaurant))) continue;
      const menu = await call('get_menu', { ...filters, restaurant_id: restaurant.id, max_price: availableBudget });
      if (safeError(menu)) return failure(menu);
      if (!menu.restaurant.is_open) continue;
      const picks = items.map(item => {
        const matches = menu.dishes.filter(dish => normalizeText(dish.name).includes(item.query));
        return matches.reduce((cheapest, dish) => !cheapest || dish.price < cheapest.price ? dish : cheapest, undefined);
      });
      if (picks.some(dish => !dish)) continue;
      const subtotal = picks.reduce((total, dish, index) => total + dish.price * items[index].quantity, 0);
      if (subtotal > availableBudget) continue;
      const changed = await call('add_to_cart', {
        ...cartArgs, action: 'add', restaurant_id: restaurant.id,
        items: picks.map((dish, index) => ({ dish_id: dish.id, quantity: items[index].quantity })),
      });
      if (safeError(changed)) return failure(changed);
      state.guards = guards;
      delete state.waiting;
      return checkout(changed, guards);
    }
    const place = cart.restaurant ? ` at ${cart.restaurant.name}` : ' at one restaurant';
    return finish(`I couldn’t fit every requested dish and quantity into one eligible cart${place}. Your basket is as it was. Say “Show menu” to choose dishes individually.`, 'unavailable');
  }
  const matchedLine = selectLine(cart, normalized, request.remove ? request.query : request.editTarget);
  if (activeCart(request) && !matchedLine) {
    return finish(cart.items.length ? `Which item should I change? Your cart has ${formatItems(cart)}.` : 'Which dish would you like me to start with?', 'clarification');
  }
  if (request.quantityEdit && request.quantity === undefined) {
    return finish('How many servings would you like?', 'clarification');
  }
  if (request.quantityEdit || request.remove) {
    const changed = await call('add_to_cart', {
      ...cartArgs, action: request.remove ? 'remove' : 'set', dish_id: matchedLine.id, quantity: request.quantity,
    });
    if (safeError(changed)) {
      const high = changed.details?.high_total ? ' A total above ₹2,000 will also need two approvals.' : '';
      const recovery = changed.code === 'BUDGET_EXCEEDED' ? ' Your current quantities are saved. Review the cart or ask for fewer servings.' : '';
      return finish(changed.message + high + recovery, 'blocked', { code: changed.code });
    }
    if (!changed.items.length) {
      delete state.guards;
      emit('cart', changed);
      return finish('Removed the item. Your cart is empty.', 'cleared', { cart: changed });
    }
    state.guards = guards;
    return checkout(changed, guards);
  }

  if (/^my usual\b/.test(normalized)) {
    const previousOrder = await call('track_order', { restaurant_name: request.restaurant });
    if (safeError(previousOrder) || previousOrder.status === 'CANCELLED') {
      return finish(
        request.restaurant
          ? `I couldn't find a previous order from ${request.restaurant}. Which dish would you like to order there?`
          : 'What dish would you like to make your usual?',
        'clarification',
      );
    }
    const matchingItems = request.query
      ? previousOrder.cart.items.filter(item => normalizeText(item.name).includes(normalizeText(request.query)))
      : previousOrder.cart.items;
    if (matchingItems.length !== 1) {
      const choices = previousOrder.cart.items.map(item => item.name).join(', ');
      return finish(
        `Which dish from your last order at ${previousOrder.cart.restaurant.name} would you like again? ${choices}`,
        'clarification',
      );
    }
    const previousItem = matchingItems[0];
    request = { ...request, query: previousItem.name, restaurant: previousOrder.cart.restaurant.name, quantity: previousItem.quantity };
  }

  const shouldFollow = waiting.query || waiting.cuisine || waiting.restaurant || waiting.broad;
  const filterOnly = !request.query && !request.cuisine && !request.restaurant && !request.minSpice && !request.maxSpice
    && (request.budget || request.eta || request.diet || request.exclude_allergens.length);
  const continueRequest = shouldFollow && filterOnly;
  const quantity = request.quantity ?? (request.swap ? matchedLine.quantity : continueRequest ? waiting.quantity : 1) ?? 1;
  const dishQuery = request.swap ? request.replacement : request.query ?? (continueRequest ? waiting.query : undefined);
  const cuisine = request.cuisine ?? (continueRequest ? waiting.cuisine : undefined);
  const restaurantName = request.restaurant ?? (continueRequest ? waiting.restaurant : undefined);
  if (!dishQuery && !cuisine && !restaurantName && !request.broad && !request.swap && !request.minSpice && !request.maxSpice && !request.eta && !request.budget && !request.diet && !request.exclude_allergens.length) {
    return finish('Which dish would you like? Try “masala dosa” or say “Show cuisines” to see available options.', 'clarification');
  }
  state.waiting = { query: dishQuery, cuisine, restaurant: restaurantName, quantity, broad: request.broad };
  state.guards = guards;

  const remainingTotal = cart.total - (request.swap ? matchedLine.line_total : 0);
  const budgetLimit = Math.min(cart.budget_limit, guards.max_total ?? Infinity);
  const unitBudget = Math.floor((budgetLimit - remainingTotal) / quantity);
  const maxSpice = request.lessSpicy ? Math.min(request.maxSpice ?? 5, matchedLine.spice_level - 1) : request.maxSpice;
  if (maxSpice < 0) return finish('This item already has the lowest spice level. Which dish would you like instead?', 'clarification');
  const preferences = {
    dish_query: dishQuery, cuisine, diet: guards.diet, exclude_allergens: guards.exclude_allergens,
    max_eta_minutes: guards.max_eta_minutes, min_spice_level: request.minSpice, max_spice_level: maxSpice,
  };
  const menuFilters = unitBudget > 0 ? { ...preferences, max_price: unitBudget } : preferences;
  let options = [];
  if (request.swap || (cart.restaurant && !request.suggest && !restaurantName)) {
    const menu = await call('get_menu', { ...menuFilters, restaurant_id: cart.restaurant.id });
    if (safeError(menu)) return failure(menu);
    options = menu.dishes.filter(item => !request.swap || item.id !== matchedLine.id);
  } else {
    const limit = 20;
    const search = unitBudget <= 0 ? { restaurants: [] }
      : await call('search_restaurants', { ...menuFilters, restaurant_name: restaurantName, limit });
    if (safeError(search)) return failure(search);
    options = search.restaurants.flatMap(restaurant => restaurant.top_dishes);
  }
  const pick = rankDishes(options)[0];
  if (!pick || pick.price * quantity + remainingTotal > budgetLimit) {
    if (dishQuery && quantity > 1 && !request.swap) {
      const nearby = await call('search_restaurants', { ...preferences, restaurant_name: restaurantName, limit: 20 });
      if (!safeError(nearby) && nearby.restaurants.length) {
        const estimate = Math.min(...nearby.restaurants.map(restaurant => restaurant.min_price)) * quantity + remainingTotal;
        if (estimate > budgetLimit) {
          const high = estimate > HIGH_TOTAL ? ' This would also need a second approval.' : '';
          return finish(`The lowest matching total is ${formatMoney(estimate)} and the current limit is ${formatMoney(budgetLimit)}.${high} Would you like fewer servings?`, 'budget_limit', { high_total: estimate > HIGH_TOTAL });
        }
      }
    }
    if (restaurantName) return finish(`I couldn’t find a matching option from ${restaurantName} in ${user.profile.city}. Which other restaurant would you like me to check?`, 'unavailable');
    if (request.swap) return finish('I couldn’t find a matching replacement from this restaurant. Which item or spice level should I look for?', 'unavailable');
    const goal = dishQuery ?? cuisine ?? 'a dish';
    if (cart.restaurant && (dishQuery || cuisine)) {
      const perServing = Math.floor(budgetLimit / quantity);
      const other = perServing > 0 ? await call('search_restaurants', { ...preferences, max_price: perServing, limit: 20 }) : { restaurants: [] };
      if (safeError(other)) return failure(other);
      const available = other.restaurants.find(restaurant => restaurant.id !== cart.restaurant.id);
      if (available) return finish(`Your cart is from ${cart.restaurant.name}. ${available.top_dishes[0].name} is available from ${available.name}. Say “What else can I add?” to keep this cart, or “Clear cart” to switch restaurants.`, 'unavailable');
      return finish(`I couldn’t find ${goal} that fits this cart. Say “What else can I add?” to see options from ${cart.restaurant.name}.`, 'unavailable');
    }
    return finish(`I couldn’t find ${goal} that meets your menu, dietary, budget and delivery limits in ${user.profile.city}. Say “Show cuisines” to see the available options.`, 'unavailable');
  }
  const menu = await call('get_menu', { ...menuFilters, restaurant_id: pick.restaurant_id });
  if (safeError(menu)) return failure(menu);
  if (!menu.restaurant.is_open || !menu.dishes.some(dish => dish.id === pick.id)) {
    return finish('That dish just became unavailable. Which other dish would you like?', 'unavailable');
  }
  if (request.suggest) {
    const canAdd = !cart.restaurant || cart.restaurant.id === pick.restaurant_id;
    if (canAdd) {
      state.offer = { dishId: pick.id, quantity, guards, revision: cart.revision };
    }
    return finish(`${pick.name} from ${menu.restaurant.name} is ${formatMoney(pick.price)} and takes about ${pick.eta_minutes} min. ${canAdd ? 'Would you like me to add it?' : `Your current cart is from ${cart.restaurant.name}.`}`,
      'suggestion', { suggestion: { ...pick, restaurant: menu.restaurant.name, can_add: canAdd } });
  }
  if (cart.restaurant && cart.restaurant.id !== pick.restaurant_id) {
    return finish(`Your cart is from ${cart.restaurant.name}. Say “Clear cart” to switch to ${menu.restaurant.name}, or “What else can I add?” to keep this cart.`, 'clarification');
  }
  const changed = await call('add_to_cart', {
    ...cartArgs, dish_id: pick.id, quantity, action: request.swap ? 'swap' : 'add', replace_dish_id: request.swap ? matchedLine.id : undefined,
  });
  if (safeError(changed)) return failure(changed);
  delete state.waiting;
  return checkout(changed, guards);
}
