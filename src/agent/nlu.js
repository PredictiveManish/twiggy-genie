/**
 * Deterministic natural-language understanding for Genie.
 *
 * This is the default path when no LLM key is configured. It is rule-based on purpose:
 * the eval numbers have to be reproducible, and the decision of when to ask versus act
 * has to be inspectable. Every field it extracts is also a field the LLM path is told about.
 */

const NUM_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5,
};

const CUISINES = [
  ['south indian', 'South Indian'], ['north indian', 'North Indian'], ['chinese', 'Chinese'],
  ['mughlai', 'Mughlai'], ['biryani', 'Biryani'], ['street food', 'Street Food'],
  ['healthy', 'Healthy'], ['dessert', 'Desserts'], ['desserts', 'Desserts'],
  ['kerala', 'Kerala'], ['bengali', 'Bengali'], ['sattvik', 'Jain / Sattvik'],
  ['continental', 'Continental'], ['seafood', 'Seafood'], ['coastal', 'Seafood'],
  ['cafe', 'Cafe'], ['punjabi', 'North Indian'], ['tandoori', 'North Indian'],
];

const DISH_WORDS = [
  'hyderabadi chicken biryani', 'veg dum biryani', 'paneer biryani', 'mutton biryani',
  'chicken biryani', 'egg biryani', 'paneer butter masala', 'mysore masala dosa',
  'veg hakka noodles', 'schezwan fried rice', 'egg fried rice', 'chicken kathi roll',
  'grilled chicken bowl', 'paneer tikka salad', 'kung pao chicken', 'chettinad chicken',
  'chocolate brownie', 'fruit custard', 'gulab jamun', 'peanut chikki', 'millet khichdi',
  'sprouts chaat', 'chole bhature', 'aloo paratha', 'dal makhani', 'kadai paneer',
  'chilli paneer', 'butter chicken', 'rogan josh', 'crab masala', 'prawn curry',
  'fish fry', 'masala dosa', 'idli sambar', 'medu vada', 'rava upma', 'lemon rice',
  'jeera rice', 'veg manchurian', 'veg thali', 'bhel puri', 'pani puri', 'pav bhaji',
  'vada pav', 'dabeli', 'rasmalai', 'quinoa salad', 'fried rice',
  'biryani', 'dosa', 'idli', 'vada', 'upma', 'pongal', 'paneer', 'dal', 'thali', 'pizza',
  'pasta', 'burger', 'momo', 'roll', 'chaat', 'puri', 'samosa', 'noodles', 'noodle',
  'manchurian', 'kebab', 'tikka', 'curry', 'fish', 'prawn', 'chicken', 'mutton', 'egg',
  'cake', 'brownie', 'coffee', 'lassi', 'soup', 'parotta', 'paratha', 'salad', 'custard',
  'appam', 'khichdi', 'pulao', 'rice', 'roti', 'naan', 'sandwich', 'fries', 'crab',
  'lobster', 'omelette', 'muffin', 'cheesecake', 'chikki', 'bhaji', 'bhature', 'quinoa',
];

/** Meal words are not dish names — they must never become a name filter. */
const MEAL_WORDS = ['breakfast', 'lunch', 'dinner', 'meal', 'combo', 'snack', 'snacks', 'starter', 'tiffin'];

/** Words that name a menu section rather than a dish name. */
const CATEGORY_WORDS = {
  dessert: 'dessert', desserts: 'dessert', sweet: 'dessert', sweets: 'dessert', mithai: 'dessert', meetha: 'dessert',
  starter: 'starter', appetiser: 'starter', appetizer: 'starter', salad: 'starter',
  snack: 'snack', snacks: 'snack', chaat: 'snack',
  beverage: 'beverage', drink: 'beverage', drinks: 'beverage', coffee: 'beverage', tea: 'beverage', chai: 'beverage',
  bread: 'bread', rice: 'rice', side: 'side',
};

/**
 * Remove "no peanuts", "without prawn or crab", "allergic to fish" style clauses before
 * looking for a dish or cuisine, so an avoided ingredient never becomes the search term.
 */
export function stripNegated(text) {
  return String(text || '')
    .replace(/\b(?:no|without|avoid|avoiding|free of|free from|allergic to|allergy to|minus|bina)\s+[a-z&,\s]{1,45}/g, ' ')
    .replace(/\b[a-z]+[- ]free\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const ALLERGEN_WORDS = {
  peanuts: ['peanut', 'peanuts', 'groundnut', 'moongphali', 'shengdana'],
  tree_nuts: ['nut', 'nuts', 'tree nut', 'tree nuts', 'cashew', 'almond', 'badam', 'kaju', 'pistachio', 'walnut'],
  dairy: ['dairy', 'milk', 'paneer', 'cheese', 'butter', 'ghee', 'curd', 'yogurt', 'cream', 'doodh'],
  gluten: ['gluten', 'wheat', 'maida', 'bread', 'naan', 'roti'],
  soy: ['soy', 'soya', 'tofu'],
  egg: ['egg', 'eggs', 'anda', 'ande'],
  shellfish: ['shellfish', 'prawn', 'prawns', 'crab', 'shrimp', 'lobster'],
  fish: ['fish', 'seafood', 'machli'],
  sesame: ['sesame', 'til', 'tahini'],
  mustard: ['mustard', 'rai', 'sarson'],
};

const AFFIRMATIVE = [
  'yes', 'yeah', 'yep', 'yup', 'sure', 'ok', 'okay', 'confirm', 'confirmed', 'place it',
  'order it', 'go ahead', 'do it', 'proceed', 'sounds good', 'perfect', 'haan', 'han',
  'haanji', 'theek hai', 'thik hai', 'kar do', 'kardo', 'chalega', 'order kar do', 'bilkul',
];

const NEGATIVE = ['no', 'nope', 'nah', 'not now', 'cancel', 'stop', 'dont', "don't", 'nahi', 'mat karo', 'nahi chahiye'];

const normalise = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

export function isAffirmative(text) {
  const t = normalise(text);
  if (!t) return false;
  if (NEGATIVE.some((n) => t === n || t.startsWith(`${n} `))) return false;
  return AFFIRMATIVE.some((a) => t === a || new RegExp(`\\b${a}\\b`).test(t));
}

export function isNegative(text) {
  const t = normalise(text);
  return NEGATIVE.some((n) => t === n || t.startsWith(`${n} `) || t.endsWith(` ${n}`));
}

/** Words that mean "add to what is already there" rather than "start a new order". */
export function isAdditive(text) {
  const t = normalise(text);
  return /\b(also|too|another|one more|more|add|extra|as well|aur ek|bhi)\b/.test(t);
}

function extractPrice(t) {
  const patterns = [
    /(?:under|below|less than|cheaper than|within|upto|up to)\s*(?:rs\.?|inr|₹)?\s*(\d{2,5})/,
    /(?:rs\.?|inr|₹)\s*(\d{2,5})\s*(?:tak|ke andar|mein|only)?/,
    /(\d{2,5})\s*(?:rupees|rs|rupaye)\b/,
    /budget\s*(?:of|is|:)?\s*(?:rs\.?|inr|₹)?\s*(\d{2,5})/,
    /(\d{2,5})\s*(?:tak|ke andar|ke neeche|ke niche)/,
  ];
  for (const re of patterns) {
    const m = t.match(re);
    if (m) {
      const v = Number(m[1]);
      if (v >= 50 && v <= 20000) return v;
    }
  }
  return undefined;
}

function extractEta(t) {
  const m = t.match(/(?:within|in|under|by|arrive[sd]? in|deliver(?:ed)? in|quick(?:ly)?|fast)\D{0,12}(\d{1,3})\s*(?:min|mins|minutes|m\b)/)
    || t.match(/(\d{1,3})\s*(?:min|mins|minutes)\s*(?:or less|max|tak|ke andar)?/);
  if (m) {
    const v = Number(m[1]);
    if (v >= 5 && v <= 180) return v;
  }
  if (/\bquick|fast|asap|jaldi|fatfat\b/.test(t)) return 25;
  return undefined;
}

function extractCount(t) {
  const NON_COUNT_NEXT = new Set(['min', 'mins', 'minute', 'minutes', 'rs', 'inr', 'rupees', 'rupaye', 'tak', 'ke', 'star', 'stars', 'am', 'pm']);
  const explicit = t.match(/\b(\d{1,2})\s*(?:x|of|plates?|portions?|items?|dishes?|bowls?|boxes?)\b/);
  if (explicit) return Math.max(1, Math.min(20, Number(explicit[1])));

  // Support natural phrases like "order 10 paneer biryanis for the office"
  const orderQty = t.match(/\b(?:order|get|want|send|buy|need|give me|bring|make it|add)\s+(\d{1,2})\s+([a-z]+)/);
  if (orderQty && !NON_COUNT_NEXT.has(orderQty[2])) {
    const n = Number(orderQty[1]);
    if (n >= 1 && n <= 20) return n;
  }

  // Generic "<number> <dish>" at start of utterance (avoiding prices/times)
  const leading = t.match(/^(\d{1,2})\s+([a-z]+)/);
  if (leading && !NON_COUNT_NEXT.has(leading[2])) {
    const n = Number(leading[1]);
    if (n >= 1 && n <= 20) return n;
  }

  if (/\bfor two\b|\bfor 2\b|\bdo bana\b|\bdo de do\b/.test(t)) return 2;
  if (/\bfor (three|3)\b/.test(t)) return 3;
  if (/\bfor (four|4)\b/.test(t)) return 4;
  if (/\bfor (five|5)\b/.test(t)) return 5;

  for (const [w, n] of Object.entries(NUM_WORDS)) {
    if (new RegExp(`\\b${w}\\b`).test(t)) return n;
  }
  return undefined;
}

function extractDiet(t, profile) {
  if (/\bjain\b|\bbina pyaa?z\b|\bno onion\b|\bno garlic\b|\bsattvik\b/.test(t)) return 'jain';
  if (/\begg(etarian|itarian)?\b|\begg only\b/.test(t)) return 'eggetarian';
  if (/\bnon[- ]?veg\b|\bchicken\b|\bmutton\b|\bfish\b|\bprawn\b|\bseafood\b/.test(t)) return 'nonveg';
  if (/\bveg(etarian)?\b|\bveg only\b|\bpure veg\b|\bshakahari\b/.test(t)) return 'veg';
  return profile?.diet;
}

function extractExplicitDiet(t) {
  if (/\bjain\b|\bbina pyaa?z\b|\bno onion\b|\bno garlic\b|\bsattvik\b/.test(t)) return 'jain';
  if (/\begg(etarian|itarian)?\b|\begg only\b/.test(t)) return 'eggetarian';
  if (/\bveg(etarian)?\b|\bveg only\b|\bpure veg\b|\bshakahari\b/.test(t)) return 'veg';
  return undefined;
}

function extractAvoid(t) {
  const out = new Set();
  const negated = t.match(/\b(?:no|without|avoid|free of|allergic to|allergy to|minus|bina)\s+([a-z\s,&]+?)(?:\s*(?:and|,|\.|$|please|under|below))/g) || [];
  const scope = `${negated.join(' ')} ${t}`;
  for (const [allergen, words] of Object.entries(ALLERGEN_WORDS)) {
    for (const w of words) {
      const re = new RegExp(`\\b(?:no|without|avoid|free of|allergic to|allergy to|minus|bina)\\s+(?:any\\s+)?${w}`);
      if (re.test(scope)) out.add(allergen);
      const re2 = new RegExp(`\\b${w}[- ]free\\b`);
      if (re2.test(t)) out.add(allergen);
    }
  }
  return [...out];
}

function extractCuisine(t, dishQuery) {
  const clean = stripNegated(t);
  for (const [needle, label] of CUISINES) {
    // Do not lock the cuisine filter when the word is just part of the dish name (e.g. "paneer biryani").
    if (dishQuery && needle === 'biryani' && dishQuery.includes('biryani')) continue;
    if (dishQuery && needle.startsWith('dessert') && dishQuery.includes('dessert')) continue;
    if (clean.includes(needle)) return label;
  }
  return undefined;
}

function extractDishQuery(t) {
  const clean = stripNegated(t);
  const hits = DISH_WORDS.filter((w) => new RegExp(`\\b${w}(?:s|es)?\\b`).test(clean));
  if (!hits.length) return undefined;
  // Prefer the most specific (longest) match, e.g. "paneer biryani" over "biryani".
  hits.sort((a, b) => b.length - a.length);
  return hits[0];
}

function extractSpice(t) {
  if (/\bvery spicy\b|\bextra spicy\b|\bfiery\b|\bbahut teekha\b|\bzyada teekha\b/.test(t)) return { min: 4 };
  if (/\bless spicy\b|\bmild\b|\blight\b|\bnot spicy\b|\bno spice\b|\bkam teekha\b|\bhalka\b/.test(t)) return { max: 2 };
  if (/\bspicy\b|\bteekha\b|\bhot\b|\bchatpata\b/.test(t)) return { min: 3 };
  return {};
}

function extractRating(t) {
  if (/\bhighest rated\b|\bbest rated\b|\btop rated\b|\bbest\b|\bhighly rated\b/.test(t)) return 4.2;
  if (/\bgood rating\b|\bwell rated\b/.test(t)) return 4.0;
  return undefined;
}

function extractEdit(t) {
  if (/\bmake it\b|\bdouble\b|\bquantity\b|\bjust one\b|\bonly one\b|\bdo bana do\b/.test(t)) return { kind: 'quantity' };
  const swap = t.match(/\b(?:swap|replace|change)\s+(?:the\s+)?([a-z\s]{3,30}?)\s+(?:for|with)\s+([a-z\s]{3,30})/);
  if (swap) return { kind: 'swap', from: swap[1].trim(), to: swap[2].trim() };
  if (/\bremove\b|\bdelete\b|\bdrop\b|\btake out\b|\bhata do\b/.test(t)) return { kind: 'remove' };
  return undefined;
}

function extractTrackOrUsual(t) {
  if (/\b(?:track|where is|status of)\b/.test(t) && /\border\b/.test(t)) return 'track';
  if (/\busual\b|\bregular order\b|\bsame as last\b|\breorder\b/.test(t)) return 'usual';
  return undefined;
}

/**
 * Turn an utterance into a structured intent. `ambiguous` is true when there is nothing
 * searchable — that is the signal to ask one clarifying question instead of guessing.
 */
export function parseUtterance(text, profile) {
  const t = normalise(text);
  const mealType = MEAL_WORDS.find((w) => new RegExp(`\\b${w}\\b`).test(t));
  const categoryWord = Object.keys(CATEGORY_WORDS)
    .find((w) => new RegExp(`\\b${w}\\b`).test(t));
  const spice = extractSpice(t);
  const explicitDiet = extractExplicitDiet(t);
  const avoid = extractAvoid(t);
  const actionHint = extractTrackOrUsual(t);
  const edit = extractEdit(t);
  const pointsAtRestaurant = /\b(?:from|at)\s+[a-z0-9]/i.test(t) || /\br\d{3}\b/i.test(t);

  const dishQuery = extractDishQuery(t);
  const intent = {
    text: t,
    price_max: extractPrice(t),
    eta_max: extractEta(t),
    count: extractCount(t),
    diet: extractDiet(t, profile),
    explicit_diet: explicitDiet,
    avoid,
    cuisine: extractCuisine(t, dishQuery),
    dish_query: dishQuery,
    spice_min: spice.min,
    spice_max: spice.max,
    min_rating: extractRating(t),
    meal_type: mealType,
    category: categoryWord ? CATEGORY_WORDS[categoryWord] : undefined,
    distinct: /\b(dishes|items|things|plates)\b/.test(t),
    meat: (['mutton', 'chicken', 'fish', 'prawn', 'crab', 'egg'].find((w) => new RegExp(`\\b${w}\\b`).test(t)) || undefined),
    edit,
    action_hint: actionHint,
    points_at_restaurant: pointsAtRestaurant,
    affirmative: isAffirmative(t),
    negative: isNegative(t),
    additive: isAdditive(t),
    // Pluralised dish intent ("10 paneer biryanis") is a deliberate bulk order, not an accident.
    bulk_order: Boolean((extractCount(t) || 0) >= 6),
  };

  const hasSearchableSignal = Boolean(
    intent.dish_query
    || intent.cuisine
    || intent.category
    || intent.price_max !== undefined
    || intent.spice_min !== undefined
    || intent.spice_max !== undefined
    || intent.eta_max !== undefined
    || intent.meal_type
    || intent.explicit_diet
    || intent.avoid.length > 0
    || intent.action_hint
    || intent.points_at_restaurant,
  );

  // Notice: `edit` ("make it two") with NO searchable dish is handled against an existing cart;
  // when the cart is empty, planner-agent asks a clarifying question!
  intent.ambiguous = !hasSearchableSignal && !intent.edit && !intent.affirmative && !intent.negative;
  return intent;
}

export { CUISINES, DISH_WORDS, MEAL_WORDS };
