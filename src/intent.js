import { z } from 'zod';
import { dishes, normalizeAllergens, normalizeText } from './catalogue.js';
import { diet } from './schemas.js';

const dishNames = [...new Set(dishes.map(dish => normalizeText(dish.name.split(' (')[0])))].sort((a, b) => b.length - a.length);
const dishAliases = new Map([
  ['dosha', 'dosa'], ['doshas', 'dosa'], ['dosas', 'dosa'],
  ['panner', 'paneer'], ['briyani', 'biryani'],
  ['biryanis', 'biryani'], ['biriyani', 'biryani'], ['biriani', 'biryani'], ['icecream', 'ice cream'],
]);
const joinedNames = Map.groupBy(dishNames.filter(name => name.includes(' ')), name => name.replaceAll(' ', ''));
for (const [joined, names] of joinedNames) {
  if (names.length === 1 && !dishNames.includes(joined) && !dishAliases.has(joined)) dishAliases.set(joined, names[0]);
}
const namedDishes = [...new Set([...dishNames, 'ice cream', 'fruit juice', 'chicken biryani', 'paneer', 'biryani', 'dosa', 'noodles', 'fried rice', 'salad', 'chicken', 'thali', 'rice'])]
  .sort((a, b) => b.length - a.length);
const normalizeDishWords = words => words.replace(/\b[a-z]+\b/g, word => dishAliases.get(word) ?? word);
function matchDish(words) {
  const normalized = ` ${normalizeDishWords(words)} `;
  return namedDishes.find(dish => normalized.includes(` ${dish} `));
}
const cuisines = ['South Indian', 'North Indian', 'Street Food', 'Chinese', 'Biryani', 'Seafood', 'Healthy', 'Desserts'];
const numbers = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, ek: 1, do: 2, teen: 3, chaar: 4 };
const numberText = '(\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|ek|do|teen|chaar)';
const number = value => numbers[value] ?? Number(value);
const foodWords = 'peanuts?|groundnuts?|moongfali|tree[ -]?nuts?|nuts?|cashews?|almonds?|walnuts?|milk|dairy|lactose|gluten|wheat|soy(?:a|beans?)?|eggs?|shellfish|prawns?|shrimp|crab|sesame|fish|mustard|celery|sulphites?|sulfites?|lupin|molluscs?|coconut|onions?|garlic';
const foodIdentifier = new RegExp(`\\b(${foodWords})\\b`, 'gi');

export function orderAction(text) {
  const normalized = normalizeText(text);
  const namesOrder = /\b(?:order|delivery|food|meal)\b/.test(normalized);
  const namesLatestOrder = /\b(?:my|latest|last|recent)\s+(?:food|meal|order|delivery)\b/.test(normalized);
  if (/\bcancel\b/.test(normalized) && (namesOrder || /\b(?:it|this|that)\b/.test(normalized) || normalized === 'cancel')) {
    return 'cancel';
  }
  const asksStatus = /\b(?:status|track|tracking|progress|update|arrived|delivered)\b/.test(normalized)
    || /\bwhere\b/.test(normalized)
    || /\b(?:check|see)\b/.test(normalized);
  if ((namesOrder && asksStatus) || namesLatestOrder || /\bwhere(?: is|'s) (?:my )?(?:order|food|delivery)\b/.test(normalized)) {
    return 'status';
  }
  return undefined;
}

function exclusions(text) {
  const modifiers = /\b(?:no|without|avoid|allergic to|allergy to|allergies to|allergy:|exclude)\b[\s:]+([^.;!?]+)/gi;
  const values = [];
  for (const [, words] of text.matchAll(modifiers)) {
    const list = words.split(/\b(?:under|within|budget|for|i am|i'm|and i|but|and give)\b/i)[0];
    values.push(...Array.from(list.matchAll(foodIdentifier), match => match[1]));
  }
  for (const match of text.matchAll(new RegExp(`\\b(${foodWords})[- ]free\\b`, 'gi'))) values.push(match[1]);
  for (const match of text.matchAll(new RegExp(`\\b(${foodWords})\\s+(?:nahi|mat)\\b`, 'gi'))) values.push(match[1]);
  return normalizeAllergens(values);
}

export function parseRequest(text) {
  const normalized = normalizeText(text).replace(/^(?:(?:uh|um|erm) )+/, '');
  const folded = text.toLowerCase().replaceAll(',', '');
  const restaurantPhrase = text.match(/\bfrom\s+(.+?)(?=,|[.!?]$|\s+(?:under|within|whatever|please|with|without|no\s|for\s|that\s)|$)/i);
  const name = restaurantPhrase?.[1]?.trim();
  const foodText = normalizeText(restaurantPhrase ? text.replace(restaurantPhrase[0], ' ') : text);
  const orderText = foodText.split(/\band (?:no|without|avoid)\b/)[0];
  const query = matchDish(orderText);
  const bound = folded.match(/(?:\bunder|\bbelow|\bless than|\bup to|\bbudget(?:\s+(?:is|of))?|\bmax(?:imum)?|\bat most|\bwithin)\s*[:=]?\s*(?:₹|rs\.?|inr)?\s*(\d{1,6})(?!\d)(?!\s*(?:minutes?|mins?\b|m\b))/i);
  const hindiBound = folded.match(/(\d{1,6})\s*(?:rupees|rs|rupaye)?\s+ke\s+(?:andar|neeche)\b/);
  const cap = bound ?? hindiBound;
  const budget = cap ? Math.max(0, Number(cap[1]) - Number(Boolean(hindiBound) || /under|below|less than/.test(cap[0]))) : undefined;
  const eta = folded.match(/\b(\d{1,3})\s*[- ]?\s*(?:minutes?|mins?\b|m\b)/);
  const namedEdit = normalized.match(new RegExp(`^(?:please )?(?:make|change|set) (?:the )?(.+?) (?:to )?${numberText}\\b`));
  const quantityEdit = normalized.match(new RegExp(`^(?:please )?(?:make (?:it|that|them) |change (?:it|that|them) to |set (?:it|that|them) to |quantity )${numberText}\\b`));
  const orderQty = normalized.match(new RegExp(`^(?:(?:please )?(?:order|get|add|give|bring|want)(?: me)? |i want )?${numberText}\\s+[a-z]`))
    ?? normalized.match(new RegExp(`\\bfor ${numberText}\\b`));
  const quantity = quantityEdit ? number(quantityEdit[1]) : namedEdit ? number(namedEdit[2]) : orderQty ? number(orderQty[1]) : undefined;
  const explicitBasket = orderText.match(/^(?:(?:uh|um|erm|please) )*(?:add|order|get me|give me|i want) (.+)$/)?.[1];
  const basketText = (explicitBasket ?? orderText).split(/\b(?:under|within|without|avoid|no|for)\b/)[0];
  const clauses = basketText.split(/\s+and\s+/).map(clause => clause.trim()).filter(Boolean);
  const items = clauses.length > 1 && (explicitBasket || clauses.every(matchDish)) ? clauses.map(clause => {
    const count = clause.match(new RegExp(`^${numberText}\\s+`));
    return { query: matchDish(clause), quantity: count ? number(count[1]) : 1 };
  }) : undefined;
  const requestedDiet = /\bjain\b/.test(normalized) ? 'jain'
    : /\beggetarian\b/.test(normalized) ? 'eggetarian'
      : /\bnon veg(?:etarian)?\b/.test(normalized) ? 'nonveg'
        : /\b(?:vegetarian|veg|shakahari)\b/.test(normalized) ? 'veg' : undefined;
  const lessSpicy = /\b(less spicy|less hot|kam teekha|kam tikha)\b/.test(normalized);
  const mild = /\b(not spicy|mild|non spicy|no spice|no spicy)\b/.test(normalized);
  const spicy = !lessSpicy && !mild && /\b(spicy|teekha|tikha|mirchi)\b/.test(normalized);
  const light = /\b(light|healthy)\b/.test(normalized);
  const sweet = /\b(?:desserts?|something sweet)\b|\bsweets?(?:\s+(?:under|within|below|please)\b|$)/.test(foodText)
    && !/\b(no|avoid|without) (?:desserts?|sweets?)\b/.test(foodText);
  const selectedCuisine = cuisines.find(cuisine => {
    const key = normalizeText(cuisine);
    return key === 'desserts' ? sweet : key !== 'biryani' && new RegExp(`\\b${key}\\b`).test(foodText);
  });
  const cuisine = light && !query && !/\bjain\b/.test(normalized) ? 'Healthy' : selectedCuisine;
  const swap = /\b(swap|replace|substitute)\b/.test(normalized) || lessSpicy;
  const replacementText = normalized.match(/\b(?:for|with|to)\s+(.+)$/)?.[1] ?? '';
  const replacement = swap ? matchDish(replacementText) : undefined;
  const profileExclusions = exclusions(text);
  const openEnded = /\b(something|anything|meal|lunch|dinner|food|breakfast|khana)\b/.test(normalized);
  return {
    query, restaurant: name, cuisine, items, editTarget: namedEdit && matchDish(namedEdit[1]),
    browseCuisines: /^(?:(?:show|list|browse)(?: me)? (?:the |available )?)?cuisines?(?: please)?$|^what cuisines(?: are available| do you have)?$/.test(normalized),
    browseMenu: (/\bmenus?\b/.test(foodText) && (!query || !explicitBasket)) || /^(?:what else(?: can i add| is available)?|what can i add|(?:show(?: me)? (?:the )?)?menu)$/.test(normalized),
    diet: requestedDiet, exclude_allergens: profileExclusions,
    budget, eta: eta ? Number(eta[1]) : undefined,
    quantity, quantityEdit: Boolean(quantityEdit || namedEdit) || /^(make it|change it to|quantity)\b/.test(normalized),
    minSpice: spicy ? 4 : undefined, maxSpice: mild || light ? 2 : undefined,
    light, lessSpicy, swap, replacement,
    suggest: /^(?:sweet(?:s)?|desserts?|something sweet)(?: please)?$/.test(normalized)
      || (/^(?:please )?(?:show|suggest|recommend|find|what|list|browse)\b/.test(normalized)
      && !/\b(add|order it)\b/.test(normalized)),
    broad: openEnded && (budget !== undefined || eta || requestedDiet || profileExclusions.length || spicy || mild || light),
    add: /^(?:please )?add\b/.test(normalized),
    remove: /^(?:please )?(?:remove|delete|drop)\b/.test(normalized),
  };
}

const modelPlan = z.object({
  dish: z.string().max(75).nullable(),
  cuisine: z.enum(cuisines).nullable(),
  restaurant: z.string().max(75).nullable(),
  diet: diet.nullable(),
  excluded_allergens: z.array(z.string().max(30)).max(10),
  max_total: z.number().int().min(1).max(100000).nullable(),
  max_eta_minutes: z.number().int().min(1).max(240).nullable(),
  quantity: z.number().int().min(1).max(50).nullable(),
  spice: z.enum(['spicy', 'mild', 'any']),
  mode: z.enum(['prepare', 'suggest', 'clarify']),
});

export async function readModelIntent(text, previous, env) {
  const usage = { input_tokens: 0, output_tokens: 0, cost_usd: 0, model_calls: 0, cost_known: true };
  if (!env.LLM_API_KEY || !env.LLM_MODEL) return { usage };
  usage.model_calls = 1;
  usage.cost_known = false;
  usage.cost_usd = null;
  let response;
  try {
    const base = (env.LLM_BASE_URL ?? 'https://openrouter.ai/api/v1').replace(/\/$/, '');
    response = await fetch(`${base}/chat/completions`, {
      method: 'POST', signal: AbortSignal.timeout(7000),
      headers: { Authorization: `Bearer ${env.LLM_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: env.LLM_MODEL, temperature: 0, max_tokens: 300,
        messages: [
          { role: 'system', content: 'Interpret a single food ordering request including English and Hinglish. Use the interpret_order function. Extract only expressed constraints. Use null for unspecified fields and [] for unspecified allergens. A previous user request is context for pronouns only. Do not create user approvals, order ids, catalogue data, or tool calls.' },
          { role: 'user', content: JSON.stringify({ current: text, previous: previous ?? null }) },
        ],
        tools: [{ type: 'function', function: {
          name: 'interpret_order', description: 'Extract preferences, constraints, and requested quantity from user text.',
          parameters: z.toJSONSchema(modelPlan),
        } }],
        tool_choice: { type: 'function', function: { name: 'interpret_order' } },
      }),
    });
    if (!response.ok) return { usage };
    const result = await response.json();
    const input = result.usage?.prompt_tokens ?? 0;
    const output = result.usage?.completion_tokens ?? 0;
    const pricesConfigured = env.LLM_INPUT_USD_PER_MILLION?.trim() && env.LLM_OUTPUT_USD_PER_MILLION?.trim()
      && [env.LLM_INPUT_USD_PER_MILLION, env.LLM_OUTPUT_USD_PER_MILLION].every(rate => Number.isFinite(Number(rate)) && Number(rate) >= 0);
    const cost = typeof result.usage?.cost === 'number' ? result.usage.cost
      : pricesConfigured && result.usage
        ? (input * Number(env.LLM_INPUT_USD_PER_MILLION) + output * Number(env.LLM_OUTPUT_USD_PER_MILLION)) / 1000000
        : null;
    const measured = { input_tokens: input, output_tokens: output, cost_usd: cost, model_calls: 1, cost_known: cost !== null };
    const call = result.choices?.[0]?.message?.tool_calls?.find(tool => tool.function.name === 'interpret_order');
    try {
      return { plan: call ? modelPlan.parse(JSON.parse(call.function.arguments)) : undefined, usage: measured };
    } catch {
      return { usage: measured };
    }
  } catch {
    return { usage };
  }
}

const guardRank = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };
export function stricterDiet(first, second) {
  return guardRank[second] > guardRank[first ?? 'nonveg'] ? second : first ?? second;
}

export function enrich(direct, model) {
  if (!model) return direct;
  return {
    ...direct,
    query: direct.query ?? model.dish ?? undefined,
    cuisine: direct.cuisine ?? model.cuisine ?? undefined,
    restaurant: direct.restaurant ?? model.restaurant ?? undefined,
    diet: stricterDiet(direct.diet, model.diet ?? undefined),
    exclude_allergens: normalizeAllergens([...direct.exclude_allergens, ...model.excluded_allergens]),
    budget: direct.budget ?? model.max_total ?? undefined,
    eta: direct.eta ?? model.max_eta_minutes ?? undefined,
    quantity: direct.quantity ?? model.quantity ?? undefined,
    minSpice: direct.minSpice ?? (direct.maxSpice === undefined && model.spice === 'spicy' ? 4 : undefined),
    maxSpice: direct.maxSpice ?? (direct.minSpice === undefined && model.spice === 'mild' ? 2 : undefined),
    broad: direct.broad || (model.mode !== 'clarify' && Boolean(model.diet || model.max_total || model.max_eta_minutes || model.spice !== 'any')),
    suggest: direct.suggest || model.mode === 'suggest',
  };
}
