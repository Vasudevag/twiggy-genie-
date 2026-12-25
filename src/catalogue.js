import { readFileSync } from 'node:fs';
import { centers } from './schemas.js';

function load(name) {
  return JSON.parse(readFileSync(new URL(`../data/${name}.json`, import.meta.url), 'utf8'));
}

// Explicit allowlists keep supplied descriptions out of all public and model-facing data.
export const restaurants = load('restaurants').map(({ id, name, city, cuisine, lat, lng, rating, open_hours, is_open, price_band }) => ({
  id, name, city, cuisine, lat, lng, rating, open_hours, is_open, price_band,
}));
export const restaurantById = new Map(restaurants.map(restaurant => [restaurant.id, restaurant]));
export function restaurantSummary({ id, name, city, cuisine, rating, open_hours, is_open, price_band }) {
  return { id, name, city, cuisine, rating, open_hours, is_open, price_band };
}

const allergenAliases = {
  peanuts: 'peanut', groundnut: 'peanut', groundnuts: 'peanut', moongfali: 'peanut',
  tree_nuts: 'tree_nut', treenut: 'tree_nut', treenuts: 'tree_nut',
  almond: 'tree_nut', almonds: 'tree_nut', cashew: 'tree_nut', cashews: 'tree_nut',
  nut: 'all_nuts', nuts: 'all_nuts', walnut: 'tree_nut', walnuts: 'tree_nut', pistachio: 'tree_nut',
  milk: 'dairy', lactose: 'dairy', cheese: 'dairy', eggs: 'egg', wheat: 'gluten',
  soya: 'soy', soybean: 'soy', soybeans: 'soy', prawn: 'shellfish', prawns: 'shellfish',
  shrimp: 'shellfish', crab: 'shellfish', crustaceans: 'shellfish',
};
export function normalizeAllergens(values = []) {
  return [...new Set(values.flatMap(value => {
    const key = value.toLowerCase().trim().replace(/[\s-]+/g, '_');
    const canonical = allergenAliases[key] ?? key;
    return canonical === 'all_nuts' ? ['peanut', 'tree_nut'] : [canonical];
  }))].sort();
}
export function normalizeText(value = '') {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

const nameAllergens = [
  [/\b(peanut|groundnut|kung pao|dabeli)\b/i, ['peanut']],
  [/\b(paneer|butter|rasmalai|custard|gulab jamun|makhani)\b/i, ['dairy']],
  [/\b(prawn|shrimp|crab)\b/i, ['shellfish']],
  [/\begg\b/i, ['egg']],
  [/\b(rava|pav|bhature|paratha|hakka noodles|kathi roll|brownie|bhel puri)\b/i, ['gluten']],
];
export const dishes = load('dishes').map(dish => ({
  ...dish,
  allergens: normalizeAllergens([
    ...dish.allergens, ...(dish.veg_type === 'egg' ? ['egg'] : []),
    ...nameAllergens.flatMap(([pattern, values]) => pattern.test(dish.name) ? values : []),
  ]),
}));
export const dishById = new Map(dishes.map(dish => [dish.id, dish]));
const dishesByRestaurant = Map.groupBy(dishes, dish => dish.restaurant_id);

export function dietAllows(dish, diet) {
  switch (diet) {
    case 'jain': return dish.veg_type === 'veg' && dish.jain_friendly;
    case 'veg': return dish.veg_type === 'veg';
    case 'eggetarian': return dish.veg_type !== 'nonveg';
    default: return true;
  }
}

const knownAllergens = new Set(dishes.flatMap(dish => dish.allergens));
export function isKnownAllergen(allergen) {
  return knownAllergens.has(allergen);
}
export function blockedAllergen(dish, exclusions) {
  return exclusions.find(allergen => !isKnownAllergen(allergen) || dish.allergens.includes(allergen));
}

export function travelMinutes(restaurant, profile) {
  const [lat, lng] = profile.location ? [profile.location.lat, profile.location.lng] : centers[profile.city];
  const rad = Math.PI / 180;
  const chord = Math.sin((restaurant.lat - lat) * rad / 2) ** 2
    + Math.cos(lat * rad) * Math.cos(restaurant.lat * rad) * Math.sin((restaurant.lng - lng) * rad / 2) ** 2;
  const distance = 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(chord)));
  return Math.ceil(4 + distance * 1.2 * 60 / 28);
}

export function withEta(dish, profile) {
  return { ...dish, eta_minutes: dish.prep_minutes + travelMinutes(restaurantById.get(dish.restaurant_id), profile) };
}

export function matchingMenu(restaurant, profile, args) {
  if (args.cuisine && normalizeText(args.cuisine) !== normalizeText(restaurant.cuisine)) return [];
  if (args.min_rating !== undefined && restaurant.rating < args.min_rating) return [];
  const exclusions = normalizeAllergens([...profile.allergens, ...(args.exclude_allergens ?? [])]);
  const query = normalizeText(args.dish_query);
  const travel = travelMinutes(restaurant, profile);
  return dishesByRestaurant.get(restaurant.id)
    .filter(dish => dietAllows(dish, profile.diet) && dietAllows(dish, args.diet)
      && (!args.veg || dish.veg_type === 'veg')
      && (!args.veg_type || dish.veg_type === args.veg_type)
      && (!args.jain_friendly || dietAllows(dish, 'jain'))
      && !blockedAllergen(dish, exclusions)
      && (!query || normalizeText(dish.name).includes(query))
      && dish.price <= (args.max_price ?? Infinity)
      && dish.rating >= (args.min_dish_rating ?? 0)
      && dish.prep_minutes + travel <= (args.max_eta_minutes ?? Infinity)
      && dish.spice_level >= (args.min_spice_level ?? 0)
      && dish.spice_level <= (args.max_spice_level ?? 5))
    .map(dish => ({ ...dish, eta_minutes: dish.prep_minutes + travel }))
    .sort((left, right) => right.rating - left.rating || left.price - right.price || left.eta_minutes - right.eta_minutes);
}
