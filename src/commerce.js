import { randomBytes, randomUUID } from 'node:crypto';
import {
  blockedAllergen, dietAllows, dishById, isKnownAllergen, matchingMenu, normalizeAllergens, normalizeText,
  restaurantById, restaurantSummary, restaurants, withEta,
} from './catalogue.js';
import { AppError } from './store.js';

export const HIGH_TOTAL = 2000;
const states = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const dietRank = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };

function restrict(previous, next) {
  const diet = dietRank[next.diet] > dietRank[previous.diet ?? 'nonveg'] ? next.diet : previous.diet;
  return {
    diet,
    exclude_allergens: normalizeAllergens([...(previous.exclude_allergens ?? []), ...(next.exclude_allergens ?? [])]),
    max_total: Math.min(previous.max_total ?? Infinity, next.max_total ?? Infinity),
    max_eta_minutes: Math.min(previous.max_eta_minutes ?? Infinity, next.max_eta_minutes ?? Infinity),
  };
}

function storedGuards(guards) {
  return JSON.stringify({
    ...guards,
    max_total: Number.isFinite(guards.max_total) ? guards.max_total : undefined,
    max_eta_minutes: Number.isFinite(guards.max_eta_minutes) ? guards.max_eta_minutes : undefined,
  });
}

export function createCommerce(store, { now = Date.now, confirmationTtl = 180000, phaseMs = 12000 } = {}) {
  const { stmt, transaction } = store;
  const getProfile = userId => store.getUser(userId).profile;
  const readCart = userId => stmt('SELECT revision, guards FROM carts WHERE user_id = ?').get(userId);
  const readItems = userId => stmt('SELECT dish_id, quantity FROM cart_items WHERE user_id = ? ORDER BY rowid').all(userId);
  const removeConfirmations = userId => stmt('DELETE FROM confirmations WHERE user_id = ?').run(userId);

  function cartFor(profile, revision, guards, rows) {
    const items = rows.map(({ dish_id, quantity }) => {
      const dish = withEta(dishById.get(dish_id), profile);
      return { ...dish, quantity, line_total: dish.price * quantity };
    });
    const restaurant = items.length ? restaurantSummary(restaurantById.get(items[0].restaurant_id)) : null;
    return {
      revision, restaurant, items, total: items.reduce((sum, item) => sum + item.line_total, 0),
      currency: 'INR', eta_minutes: items.length ? Math.max(...items.map(item => item.eta_minutes)) : null,
      budget_limit: Math.min(profile.budget, guards.max_total ?? Infinity),
      max_eta_minutes: Number.isFinite(guards.max_eta_minutes) ? guards.max_eta_minutes : null,
    };
  }

  function assertCart(profile, guards, cart) {
    for (const item of cart.items) {
      const restaurant = restaurantById.get(item.restaurant_id);
      if (!restaurant.is_open) throw new AppError('RESTAURANT_CLOSED', `${restaurant.name} is closed.`, 409);
      if (restaurant.city !== profile.city) throw new AppError('WRONG_CITY', 'This restaurant does not deliver to the account city.');
      if (restaurant.id !== cart.restaurant.id) throw new AppError('MIXED_RESTAURANTS', 'Choose dishes from one restaurant per cart.', 409);
      if (!dietAllows(item, profile.diet) || !dietAllows(item, guards.diet)) {
        throw new AppError('DIET_RESTRICTION', `${item.name} does not fit your diet.`, 409);
      }
      const allergen = blockedAllergen(item, [...profile.allergens, ...(guards.exclude_allergens ?? [])]);
      if (allergen) {
        const label = allergen.replaceAll('_', ' ');
        const message = isKnownAllergen(allergen) ? `${item.name} is flagged for ${label}.` : `The catalogue does not verify ${label}.`;
        throw new AppError('ALLERGEN_RESTRICTION', message, 409);
      }
    }
    if (cart.total > cart.budget_limit) {
      throw new AppError('BUDGET_EXCEEDED', `The cart would cost ₹${cart.total}, above your ₹${cart.budget_limit} limit.`, 409,
        { total: cart.total, budget_limit: cart.budget_limit, high_total: cart.total > HIGH_TOTAL });
    }
    if (cart.max_eta_minutes !== null && cart.eta_minutes > cart.max_eta_minutes) {
      throw new AppError('ETA_EXCEEDED', `The estimated delivery exceeds your ${cart.max_eta_minutes}-minute limit.`, 409);
    }
  }

  function search(userId, args) {
    const profile = getProfile(userId);
    const city = args.city ?? profile.city;
    const destination = city === profile.city ? profile : { ...profile, city, location: undefined };
    const query = normalizeText(args.query);
    const name = normalizeText(args.restaurant_name);
    const found = restaurants
      .filter(restaurant => restaurant.city === city && (!args.open_only || restaurant.is_open)
        && (!name || normalizeText(restaurant.name).includes(name)))
      .flatMap(restaurant => {
        const known = normalizeText(`${restaurant.name} ${restaurant.cuisine}`).includes(query);
        if (!known && args.dish_query) return [];
        const matching = matchingMenu(restaurant, destination, known ? args : { ...args, dish_query: query });
        if (!matching.length) return [];
        return [{
          ...restaurantSummary(restaurant), eta_minutes: Math.min(...matching.map(item => item.eta_minutes)),
          min_price: Math.min(...matching.map(item => item.price)), matching_dish_count: matching.length,
          top_dishes: matching.slice(0, 3),
        }];
      })
      .sort((left, right) => Number(right.is_open) - Number(left.is_open) || right.rating - left.rating || left.eta_minutes - right.eta_minutes);
    return { count: found.length, restaurants: found.slice(0, args.limit) };
  }

  function menu(userId, args) {
    const restaurant = restaurantById.get(args.restaurant_id.toUpperCase());
    if (!restaurant) throw new AppError('RESTAURANT_NOT_FOUND', 'Restaurant not found.', 404);
    const profile = getProfile(userId);
    const destination = restaurant.city === profile.city ? profile : { ...profile, city: restaurant.city, location: undefined };
    return { restaurant: restaurantSummary(restaurant), dishes: matchingMenu(restaurant, destination, args) };
  }

  function viewCart(userId) {
    const { revision, guards } = readCart(userId);
    return cartFor(getProfile(userId), revision, JSON.parse(guards), readItems(userId));
  }

  function replaceCart(userId, guards, rows) {
    stmt('DELETE FROM cart_items WHERE user_id = ?').run(userId);
    for (const { dish_id, quantity } of rows) stmt('INSERT INTO cart_items VALUES (?, ?, ?)').run(userId, dish_id, quantity);
    stmt('UPDATE carts SET revision = revision + 1, guards = ? WHERE user_id = ?').run(storedGuards(guards), userId);
    removeConfirmations(userId);
  }

  function assertRevision(args, revision) {
    if (args.expected_revision !== undefined && args.expected_revision !== revision) {
      throw new AppError('CART_CHANGED', 'Your cart changed. Review the latest cart before trying again.', 409);
    }
  }

  function changeCart(userId, args) {
    return transaction(() => {
      const profile = getProfile(userId);
      const current = readCart(userId);
      assertRevision(args, current.revision);
      const rows = new Map(readItems(userId).map(item => [item.dish_id, item.quantity]));
      const id = args.dish_id?.toUpperCase();
      const oldId = args.replace_dish_id?.toUpperCase();
      const quantity = args.quantity ?? 1;
      if (args.items) {
        if (args.action !== 'add' || id || args.quantity !== undefined || oldId) {
          throw new AppError('INVALID_CART_UPDATE', 'Choose either a batch of items or one cart edit.');
        }
        for (const item of args.items) {
          const dishId = item.dish_id.toUpperCase();
          const dish = dishById.get(dishId);
          if (!dish || (args.restaurant_id && dish.restaurant_id !== args.restaurant_id.toUpperCase())) {
            throw new AppError('DISH_NOT_FOUND', 'Dish not found at the selected restaurant.', 404);
          }
          const updatedQuantity = (rows.get(dishId) ?? 0) + item.quantity;
          if (updatedQuantity > 50) throw new AppError('INVALID_QUANTITY', 'Choose a quantity between 1 and 50.');
          rows.set(dishId, updatedQuantity);
        }
      } else if (args.action === 'clear') {
        rows.clear();
      } else if (args.action === 'remove' || (args.action === 'set' && quantity === 0)) {
        if (!rows.delete(id)) throw new AppError('CART_ITEM_NOT_FOUND', 'That item is not in your cart.', 404);
      } else {
        const dish = dishById.get(id);
        if (!dish || (args.restaurant_id && dish.restaurant_id !== args.restaurant_id.toUpperCase())) {
          throw new AppError('DISH_NOT_FOUND', 'Dish not found at the selected restaurant.', 404);
        }
        if (args.action === 'swap' && (!oldId || !rows.has(oldId))) {
          throw new AppError('CART_ITEM_NOT_FOUND', 'Choose an existing cart item to swap.', 404);
        }
        if (args.action === 'swap') rows.delete(oldId);
        const updatedQuantity = args.action === 'set' ? quantity : (rows.get(id) ?? 0) + quantity;
        if (quantity < 1 || updatedQuantity > 50) throw new AppError('INVALID_QUANTITY', 'Choose a quantity between 1 and 50.');
        rows.set(id, updatedQuantity);
      }
      const guards = rows.size ? restrict(JSON.parse(current.guards), args) : {};
      const updated = [...rows].map(([dish_id, quantity]) => ({ dish_id, quantity }));
      const cart = cartFor(profile, current.revision + 1, guards, updated);
      assertCart(profile, guards, cart);
      replaceCart(userId, guards, updated);
      return cart;
    });
  }

  function createConfirmation(userId, revision, stage) {
    const id = randomBytes(24).toString('base64url');
    const expires = now() + confirmationTtl;
    stmt('INSERT INTO confirmations VALUES (?, ?, ?, ?, ?)').run(id, userId, revision, stage, expires);
    return { confirmation_id: id, expires_at: new Date(expires).toISOString() };
  }

  function preview(userId, args) {
    return transaction(() => {
      const current = readCart(userId);
      assertRevision(args, current.revision);
      const rows = readItems(userId);
      if (!rows.length) throw new AppError('EMPTY_CART', 'Add something to your cart first.', 409);
      const guards = restrict(JSON.parse(current.guards), args);
      const changed = storedGuards(guards) !== current.guards;
      const cart = cartFor(getProfile(userId), current.revision + Number(changed), guards, rows);
      assertCart(getProfile(userId), guards, cart);
      if (changed) replaceCart(userId, guards, rows);
      removeConfirmations(userId);
      return { ...createConfirmation(userId, cart.revision, 1), requires_extra_confirmation: cart.total > HIGH_TOTAL, cart };
    });
  }

  function statusFor(row, time = now()) {
    const step = Math.max(0, Math.min(states.length - 1, Math.floor((time - row.placed_at) / phaseMs)));
    return {
      order_id: row.id, status: row.cancelled_at === null ? states[step] : 'CANCELLED',
      placed_at: new Date(row.placed_at).toISOString(),
      updated_at: new Date(row.cancelled_at ?? row.placed_at + step * phaseMs).toISOString(),
      can_cancel: row.cancelled_at === null && step < 2, cart: JSON.parse(row.snapshot),
    };
  }

  function findOrder(userId, id, restaurantName) {
    let row;
    if (id) {
      row = stmt('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(id, userId);
    } else if (restaurantName) {
      const restaurantQuery = normalizeText(restaurantName);
      if (restaurantQuery) {
        row = stmt('SELECT * FROM orders WHERE user_id = ? AND cancelled_at IS NULL ORDER BY placed_at DESC, rowid DESC')
          .all(userId)
          .find(order => normalizeText(JSON.parse(order.snapshot).restaurant?.name).includes(restaurantQuery));
      }
    } else {
      row = stmt('SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC, rowid DESC LIMIT 1').get(userId);
    }
    if (!row) throw new AppError('ORDER_NOT_FOUND', 'No matching order was found.', 404);
    return row;
  }

  function place(userId, args) {
    return transaction(() => {
      const ticket = stmt('SELECT * FROM confirmations WHERE id = ? AND user_id = ?').get(args.confirmation_id, userId);
      const { revision, guards: rawGuards } = readCart(userId);
      if (!ticket || ticket.expires_at <= now() || ticket.cart_revision !== revision) {
        throw new AppError('INVALID_CONFIRMATION', 'Preview the current cart again to get a fresh confirmation.', 409);
      }
      const guards = JSON.parse(rawGuards);
      const profile = getProfile(userId);
      const cart = cartFor(profile, revision, guards, readItems(userId));
      if (!cart.items.length) throw new AppError('EMPTY_CART', 'Add something to your cart first.', 409);
      assertCart(profile, guards, cart);
      if (cart.total > HIGH_TOTAL && ticket.stage === 1) {
        removeConfirmations(userId);
        return { status: 'HIGH_TOTAL_CONFIRMATION_REQUIRED', ...createConfirmation(userId, revision, 2), cart };
      }
      if (ticket.stage === 2 && args.confirm_high_total !== true) {
        throw new AppError('HIGH_TOTAL_CONFIRMATION_REQUIRED', 'Confirm the high-total prompt before placing this order.', 409);
      }
      const row = { id: randomUUID(), snapshot: JSON.stringify(cart), placed_at: now(), cancelled_at: null };
      stmt('INSERT INTO orders VALUES (?, ?, ?, ?, NULL)').run(row.id, userId, row.snapshot, row.placed_at);
      replaceCart(userId, {}, []);
      return { status: 'PLACED', order: statusFor(row) };
    });
  }

  function cancel(userId, orderId) {
    return transaction(() => {
      const row = findOrder(userId, orderId);
      if (row.cancelled_at !== null) return statusFor(row);
      const time = now();
      if (!statusFor(row, time).can_cancel) throw new AppError('TOO_LATE_TO_CANCEL', 'This order has already started preparing.', 409);
      stmt('UPDATE orders SET cancelled_at = ? WHERE id = ? AND user_id = ?').run(time, row.id, userId);
      return statusFor({ ...row, cancelled_at: time });
    });
  }

  function updateProfile(userId, profile, confirmCartClear = false) {
    return transaction(() => {
      const updated = { ...profile, allergens: normalizeAllergens(profile.allergens) };
      const { revision, guards: rawGuards } = readCart(userId);
      const guards = JSON.parse(rawGuards);
      const rows = readItems(userId);
      let cartWillClear = false;
      try {
        assertCart(updated, guards, cartFor(updated, revision, guards, rows));
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        cartWillClear = true;
      }
      if (cartWillClear && rows.length && !confirmCartClear) {
        throw new AppError(
          'CART_CLEAR_CONFIRMATION_REQUIRED',
          'These preferences make your current cart invalid. Saving them will empty your cart.',
          409,
        );
      }
      stmt('UPDATE users SET profile = ? WHERE id = ?').run(JSON.stringify(updated), userId);
      replaceCart(userId, cartWillClear ? {} : guards, cartWillClear ? [] : rows);
      return store.getUser(userId);
    });
  }

  function listOrders(userId, args = {}) {
    const query = normalizeText(args.restaurant_name);
    const includeCancelled = Boolean(args.include_cancelled);
    const limit = args.limit ?? 10;
    const rows = stmt('SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC, rowid DESC').all(userId);
    const orders = rows
      .filter(row => includeCancelled || row.cancelled_at === null)
      .filter(row => !query || normalizeText(JSON.parse(row.snapshot).restaurant?.name).includes(query))
      .slice(0, limit)
      .map(row => statusFor(row));
    return { orders };
  }

  return {
    search, menu, changeCart, viewCart, preview, place, cancel, updateProfile, listOrders,
    track: (userId, id, restaurantName) => statusFor(findOrder(userId, id, restaurantName)),
  };
}
