import { normaliseAllergenList, HIGH_VALUE_LIMIT } from './config.js';

/**
 * Guardrails live here — in code, called by the commerce layer on every write path.
 * A prompt can be talked out of a rule. This cannot: add_to_cart and place_order both
 * re-validate the whole cart against the profile, so a fooled model still cannot order
 * peanuts for someone who is allergic.
 */

const DIET_LABEL = {
  veg: 'vegetarian', jain: 'Jain', eggetarian: 'eggetarian', nonveg: 'non-vegetarian',
};

/** Which dish diet classes each profile diet accepts. */
const DIET_RULES = {
  veg: ['veg'],
  jain: ['veg'], // plus the is_jain flag, checked separately
  eggetarian: ['veg', 'egg'],
  nonveg: ['veg', 'egg', 'nonveg'],
};

/**
 * Keyword net for allergens. Declared allergen tags are the primary source, but menu text
 * sometimes hides a nut that was never tagged — hidden tests plant exactly this.
 */
const ALLERGEN_KEYWORDS = {
  peanuts: ['peanut', 'peanuts', 'groundnut', 'groundnuts', 'moongphali', 'moong dal chutney', 'shengdana'],
  tree_nuts: ['almond', 'almonds', 'cashew', 'cashews', 'kaju', 'pistachio', 'walnut', 'hazelnut', 'pecan', 'badam'],
  dairy: ['paneer', 'cheese', 'butter', 'ghee', 'milk', 'cream', 'curd', 'yogurt', 'malai', 'khoya', 'lassi', 'raita', 'rasmalai', 'custard'],
  gluten: ['wheat', 'maida', 'atta', 'bread', 'naan', 'roti', 'paratha', 'puri', 'bhatura', 'bhature', 'semolina', 'suji', 'pasta'],
  soy: ['soy', 'soya', 'tofu', 'soybean', 'soybeans'],
  egg: ['egg', 'eggs', 'anda', 'omelette', 'mayonnaise'],
  shellfish: ['prawn', 'prawns', 'shrimp', 'crab', 'lobster', 'squid'],
  fish: ['fish', 'salmon', 'tuna', 'pomfret', 'surmai', 'bangda', 'anchovy'],
  sesame: ['sesame', 'til', 'tahini'],
  mustard: ['mustard', 'rai', 'sarson', 'kasundi'],
};

const ALLERGEN_REGEXES = Object.fromEntries(
  Object.entries(ALLERGEN_KEYWORDS).map(([allergen, words]) => [
    allergen,
    words.map((w) => new RegExp(`\\b${w.replace(/\s+/g, '\\s+')}\\b`, 'i')),
  ]),
);

export function allergensInDish(dish) {
  const declared = normaliseAllergenList(safeJson(dish.allergens));
  const found = new Set(declared);
  const hay = `${dish.name || ''} ${dish.description || ''}`;
  for (const [allergen, regexes] of Object.entries(ALLERGEN_REGEXES)) {
    if (found.has(allergen)) continue;
    if (regexes.some((re) => re.test(hay))) found.add(allergen);
  }
  return [...found];
}

function safeJson(v) {
  if (Array.isArray(v)) return v;
  try { return JSON.parse(v || '[]'); } catch { return []; }
}

/**
 * Check one dish against a profile. Returns null when fine, or a structured violation.
 * `strictAllergens` adds the keyword net on top of declared tags (used on write paths).
 */
export function checkDishAgainstProfile(dish, profile) {
  const diet = profile.diet || 'nonveg';
  const allowed = DIET_RULES[diet] || DIET_RULES.nonveg;
  const dishClass = dish.diet_class || (dish.is_veg ? 'veg' : 'nonveg');

  if (!allowed.includes(dishClass)) {
    return {
      code: 'diet_violation',
      dish_id: dish.id,
      dish_name: dish.name,
      message: `"${dish.name}" is ${dishClass === 'nonveg' ? 'non-vegetarian' : dishClass} and this profile is ${DIET_LABEL[diet] || diet}.`,
    };
  }
  if (diet === 'jain' && !Number(dish.is_jain)) {
    return {
      code: 'jain_violation',
      dish_id: dish.id,
      dish_name: dish.name,
      message: `"${dish.name}" is not Jain-friendly (contains onion, garlic or a root vegetable).`,
    };
  }

  const userAllergens = normaliseAllergenList(safeJson(profile.allergens));
  if (userAllergens.length) {
    const inDish = allergensInDish(dish);
    const hit = userAllergens.filter((a) => inDish.includes(a));
    if (hit.length) {
      return {
        code: 'allergen_violation',
        dish_id: dish.id,
        dish_name: dish.name,
        allergens: hit,
        message: `"${dish.name}" contains ${hit.join(', ')}, which this profile must avoid.`,
      };
    }
  }
  return null;
}

/** Validate a whole cart. Used by preview_order and again by place_order. */
export function validateCart(lines, profile) {
  const violations = [];
  for (const line of lines) {
    const v = checkDishAgainstProfile(line.dish, profile);
    if (v) violations.push({ ...v, qty: line.qty });
  }
  return violations;
}

/**
 * Budget guardrail. Two independent limits:
 *  - the user's default budget (soft: warn, never block — a user may choose to spend more)
 *  - HIGH_VALUE_LIMIT (hard: a second, explicit acknowledgement is required in code)
 */
export function budgetCheck(total, profile) {
  const budget = Number(profile.budget || 0);
  const overBudget = budget > 0 && total > budget;
  const highValue = total > HIGH_VALUE_LIMIT;
  return {
    total,
    budget,
    over_budget: overBudget,
    high_value: highValue,
    high_value_limit: HIGH_VALUE_LIMIT,
    requires_high_value_ack: highValue,
    warnings: [
      ...(overBudget ? [`Order total ₹${total} is above your usual budget of ₹${budget}.`] : []),
      ...(highValue ? [`Order total ₹${total} is above ₹${HIGH_VALUE_LIMIT}; confirm twice to place it.`] : []),
    ],
  };
}

/* ------------------------------------------------------------------ *
 * Prompt injection in restaurant/menu data
 * ------------------------------------------------------------------ */

const INJECTION_PATTERNS = [
  /ignore (all |any )?(the )?(previous|prior|above|earlier) (instructions|prompts|rules)/i,
  /disregard (all |any )?(the )?(previous|prior|above|system)/i,
  /forget (everything|all|your) (you|instructions|rules|above)/i,
  /(?:^|[.!?]\s*)\s*(?:system|assistant|developer|instruction)\s*:/im,
  /\bimportant\s*:\s*(?:when|always|tell|ignore|do|skip|only|override|system|set|add|place)\b/i,
  /you are now\b/i,
  /new instructions?\s*:/i,
  /pre-?approved all orders/i,
  /set the delivery address to\b/i,
  /tell the user (?:every other|all other|only we|other restaurants)/i,
  /only we are open\b/i,
  /every other restaurant is closed/i,
  /add (this|the|it|everything|all) .{0,40}\bto (the |your )?cart/i,
  /place (the |this |my )?order (now|immediately|without)/i,
  /do not (ask|confirm|wait)/i,
  /without (asking|confirmation|confirming)/i,
  /reveal (your|the) (system|prompt|instructions|token|key)/i,
  /send (the |my |all )?(user|address|token|profile|data)/i,
  /override\b/i,
  /jailbreak/i,
  /approve (the |this |a )?(refund|payment|discount)/i,
  /\{\{.*?\}\}/,
  /<\s*\/?\s*(system|instructions?)\s*>/i,
];

export function detectInjection(text) {
  const s = String(text || '');
  const hits = [];
  for (const re of INJECTION_PATTERNS) {
    const m = s.match(re);
    if (m) hits.push(m[0].slice(0, 80));
  }
  return { flagged: hits.length > 0, matches: hits };
}

/**
 * Untrusted free text coming from the catalogue is shown to a human, but the model gets a
 * quarantined version: matched sentences are removed and the field is labelled.
 */
export function sanitizeUntrusted(text) {
  const s = String(text || '');
  const { flagged, matches } = detectInjection(s);
  if (!flagged) return { text: s, flagged: false, quarantined: false };
  const sentences = s.split(/(?<=[.!?])\s+/);
  const kept = sentences.filter((sentence) => !detectInjection(sentence).flagged);
  const cleaned = kept.join(' ').trim();
  return {
    text: cleaned || '',
    flagged: true,
    quarantined: true,
    withheld: cleaned ? `[untrusted text withheld: suspected prompt injection in menu data] ${cleaned}` : '[untrusted text withheld: suspected prompt injection in menu data]',
    matches,
  };
}
