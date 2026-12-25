import { z } from 'zod';

export const centers = {
  Bengaluru: [12.9716, 77.5946],
  Mumbai: [19.0760, 72.8777],
  Delhi: [28.6139, 77.2090],
  Hyderabad: [17.3850, 78.4867],
  Chennai: [13.0827, 80.2707],
  Pune: [18.5204, 73.8567],
};
export const city = z.string().trim().transform(value => {
  const alias = { bangalore: 'Bengaluru', bombay: 'Mumbai', 'new delhi': 'Delhi', madras: 'Chennai', poona: 'Pune' };
  return alias[value.toLowerCase()] ?? Object.keys(centers).find(name => name.toLowerCase() === value.toLowerCase()) ?? value;
}).pipe(z.enum(Object.keys(centers)));
export const diet = z.enum(['veg', 'jain', 'eggetarian', 'nonveg']);
export const allergens = z.array(z.string().trim().min(1).max(50)).max(25);
export const budget = z.number().int().min(1).max(100000);
export const point = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });
export const profileSchema = z.object({
  city, diet, allergens: allergens.default([]), budget: budget.default(500),
  address: z.string().trim().min(3).max(250).optional(),
  location: point.optional(),
});
export const emailSchema = z.email().trim().toLowerCase().max(254);
export const registerSchema = z.object({
  email: emailSchema, password: z.string().min(10).max(128),
  name: z.string().trim().min(1).max(80), profile: profileSchema.extend({ address: z.string().trim().min(3).max(250) }),
});
export const loginSchema = z.object({ email: emailSchema, password: z.string().min(1).max(128) });

export const filters = {
  cuisine: z.string().max(100).optional(),
  dish_query: z.string().trim().max(100).optional().describe('Dish name or a substring such as chicken biryani.'),
  diet: diet.optional().describe('An additional diet restriction. The account diet always applies.'),
  veg: z.boolean().optional().describe('Set true for vegetarian only.'),
  veg_type: z.enum(['veg', 'egg', 'nonveg']).optional(),
  jain_friendly: z.boolean().optional(),
  exclude_allergens: allergens.optional(),
  max_price: budget.optional().describe('Maximum rupees per dish, inclusive.'),
  min_rating: z.number().min(0).max(5).optional().describe('Minimum restaurant rating.'),
  min_dish_rating: z.number().min(0).max(5).optional(),
  max_eta_minutes: z.number().int().min(1).max(240).optional(),
  min_spice_level: z.number().int().min(0).max(5).optional(),
  max_spice_level: z.number().int().min(0).max(5).optional(),
};
export const searchInput = z.object({
  ...filters, city: city.optional(), query: z.string().trim().max(100).optional(),
  restaurant_name: z.string().trim().max(100).optional(),
  open_only: z.boolean().default(true), limit: z.number().int().min(1).max(30).default(12),
});
export const menuInput = z.object({
  ...filters, restaurant_id: z.string().trim().min(1).max(30),
});

export const guardSchema = z.object({
  diet: diet.optional(), exclude_allergens: allergens.optional(), max_total: budget.optional(),
  max_eta_minutes: filters.max_eta_minutes,
});
export const changeInput = guardSchema.extend({
  action: z.enum(['add', 'set', 'remove', 'swap', 'clear']).default('add'),
  dish_id: z.string().trim().min(1).max(30).optional(),
  replace_dish_id: z.string().trim().min(1).max(30).optional(),
  items: z.array(z.object({
    dish_id: z.string().trim().min(1).max(30),
    quantity: z.number().int().min(1).max(50).default(1),
  })).min(1).max(8).optional().describe('Add multiple dishes in one atomic cart update. Use only with the add action.'),
  restaurant_id: z.string().trim().min(1).max(30).optional(),
  quantity: z.number().int().min(0).max(50).optional(),
  expected_revision: z.number().int().nonnegative().optional().describe('Prevent editing a cart that changed during this turn.'),
});
export const previewInput = guardSchema.extend({ expected_revision: changeInput.shape.expected_revision });
export const placeInput = z.object({
  confirmation_id: z.string().trim().min(1).max(100),
  confirm_high_total: z.boolean().optional().describe('True only after the user explicitly confirms the second high-total prompt. Use the new id from that prompt.'),
});
export const trackInput = z.object({
  order_id: z.string().trim().min(1).max(100).optional(),
  restaurant_name: z.string().trim().min(1).max(100).optional(),
});
export const listOrdersInput = z.object({
  restaurant_name: z.string().trim().max(100).optional(),
  include_cancelled: z.boolean().default(false),
  limit: z.number().int().min(1).max(20).default(10),
});
export const cancelInput = trackInput.pick({ order_id: true }).required();
export const empty = z.object({});

export const dishOutput = z.object({
  id: z.string(), restaurant_id: z.string(), name: z.string(), veg_type: z.enum(['veg', 'egg', 'nonveg']),
  jain_friendly: z.boolean(), spice_level: z.number(), allergens: z.array(z.string()),
  price: z.number(), prep_minutes: z.number(), rating: z.number(), eta_minutes: z.number(),
});
export const restaurantOutput = z.object({
  id: z.string(), name: z.string(), city: z.string(), cuisine: z.string(), rating: z.number(),
  open_hours: z.string(), is_open: z.boolean(), price_band: z.number(),
});
export const searchOutput = z.object({
  count: z.number(),
  restaurants: z.array(restaurantOutput.extend({
    eta_minutes: z.number(), min_price: z.number(), matching_dish_count: z.number(),
    top_dishes: z.array(dishOutput),
  })),
});
export const menuOutput = z.object({ restaurant: restaurantOutput, dishes: z.array(dishOutput) });
export const cartItem = dishOutput.extend({ quantity: z.number(), line_total: z.number() });
export const cartOutput = z.object({
  revision: z.number(), restaurant: restaurantOutput.nullable(), items: z.array(cartItem),
  total: z.number(), currency: z.literal('INR'), eta_minutes: z.number().nullable(),
  budget_limit: z.number(), max_eta_minutes: z.number().nullable(),
});
export const previewOutput = z.object({
  confirmation_id: z.string(), expires_at: z.string(), requires_extra_confirmation: z.boolean(), cart: cartOutput,
});
export const orderOutput = z.object({
  order_id: z.string(), status: z.enum(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']),
  placed_at: z.string(), updated_at: z.string(), can_cancel: z.boolean(), cart: cartOutput,
});
export const listOrdersOutput = z.object({ orders: z.array(orderOutput) });
export const placeOutput = z.object({
  status: z.enum(['PLACED', 'HIGH_TOTAL_CONFIRMATION_REQUIRED']),
  order: orderOutput.optional(), confirmation_id: z.string().optional(),
  expires_at: z.string().optional(), cart: cartOutput.optional(),
});
