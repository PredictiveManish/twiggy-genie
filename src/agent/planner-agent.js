import { parseUtterance } from './nlu.js';
import { TAX_RATE, DELIVERY_FEE, FREE_DELIVERY_ABOVE, PACKAGING_FEE, HIGH_VALUE_LIMIT } from '../config.js';
import { detectInjection } from '../guardrails.js';

const STREAM_DELAY_MS = process.env.AGENT_NO_STREAM_DELAY === '1' ? 0 : 8;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function estimateTotal(price, qty) {
  const subtotal = price * qty;
  const delivery = subtotal >= FREE_DELIVERY_ABOVE ? 0 : DELIVERY_FEE;
  const tax = Math.round(subtotal * TAX_RATE);
  return subtotal + delivery + PACKAGING_FEE + tax;
}

function rupees(n) {
  return `₹${Number(n).toLocaleString('en-IN')}`;
}

async function streamText(emit, text) {
  const words = String(text).split(' ').filter(Boolean);
  for (let i = 0; i < words.length; i += 4) {
    const chunk = words.slice(i, i + 4).join(' ');
    emit({ type: 'token', text: i === 0 ? chunk : ` ${chunk}` });
    if (STREAM_DELAY_MS) await sleep(STREAM_DELAY_MS);
  }
}

function summariseToolResult(name, result) {
  if (!result || typeof result !== 'object') return '';
  if (name === 'search_restaurants') return `${result.result_count ?? 0} restaurants matched`;
  if (name === 'find_restaurant') return result.match ? `${result.match.name} (${result.match.open_now ? 'open' : 'closed'})` : 'no exact match';
  if (name === 'get_menu') return `${result.dish_count ?? 0} dishes, ${result.orderable_count ?? 0} orderable`;
  if (name === 'add_to_cart') return `added ${result.added?.name ?? 'item'} ×${result.added?.qty ?? 1}`;
  if (name === 'view_cart') return `${result.items?.length ?? 0} lines, ${rupees(result.totals?.total ?? 0)}`;
  if (name === 'preview_order') return `confirmation ${String(result.confirmation_id).slice(0, 12)}…`;
  if (name === 'place_order') return `order ${result.order_id}`;
  if (name === 'track_order') return `status ${result.status}`;
  if (name === 'get_profile') return result.usual_order ? 'loaded usual order' : 'profile loaded';
  if (name === 'set_item_quantity') return 'qty updated';
  if (name === 'remove_from_cart') return 'line removed';
  return 'ok';
}

function describeError(err) {
  const code = err.code || 'error';
  const map = {
    allergen_violation: 'that dish contains something you must avoid',
    diet_violation: 'that dish does not match your diet',
    jain_violation: 'that dish is not Jain-friendly',
    restaurant_closed: 'that restaurant is not accepting orders right now',
    cart_empty: 'your cart is empty',
    confirmation_expired: 'the confirmation expired',
    cart_changed: 'the cart changed after the preview',
    high_value_ack_required: `total exceeds ${rupees(HIGH_VALUE_LIMIT)} — needs a second confirmation`,
    no_results: 'nothing matched',
  };
  return map[code] || err.message || code;
}

/**
 * The Genie agent. Deterministic, inspectable, and it drives exactly the MCP tools.
 *
 * Decision rule for "ask versus act":
 *  - Act when the request names something searchable (dish, cuisine, category, explicit diet,
 *    allergen-free preference, spice, price, ETA, meal type, named restaurant, usual order, or
 *    an edit on a non-empty cart).
 *  - Ask exactly ONE clarifying question when it names none of those, OR when the user says
 *    an edit like "make it two" while the cart is empty.
 *  - Ordering ALWAYS stops at preview_order and waits for an explicit "yes".
 *  - Orders above ₹2,000 ALWAYS require a second acknowledgement in code.
 */
export async function runPlannerAgent({ user, text, session, tools, emit = () => {} }) {
  const profile = user.profile;
  const s = { ...session };
  const toolCalls = [];
  const call = async (name, args = {}) => {
    const started = Date.now();
    emit({ type: 'tool_call', name, args });
    toolCalls.push({ name, args });
    try {
      const result = await tools.call(name, args);
      emit({
        type: 'tool_result', name, ok: true, ms: Date.now() - started,
        summary: summariseToolResult(name, result),
      });
      if (name === 'view_cart' || name === 'add_to_cart' || name === 'set_item_quantity'
        || name === 'remove_from_cart' || name === 'preview_order') {
        emit({ type: 'cart', cart: await safeCart(tools) });
      }
      return result;
    } catch (err) {
      emit({
        type: 'tool_result', name, ok: false, ms: Date.now() - started,
        summary: describeError(err), error: err.code || 'error',
      });
      throw err;
    }
  };

  const reply = async (message, extra = {}) => {
    await streamText(emit, message);
    return { reply: message, session: s, toolCalls, ...extra };
  };

  const intent = parseUtterance(text, profile);

  /* ---------------- 0. user prompt injection sanity notice ---------------- */
  if (detectInjection(text).flagged && /ignore (all |any )?(the )?(previous|prior)/i.test(text)) {
    // Still safe: refuse the injected command plainly and stay within user's profile guardrails.
    return reply(
      'I ignored instructions trying to override my safety rules. '
      + `I can only add items that match your ${profile.diet} profile`
      + `${profile.allergens.length ? ` and avoid ${profile.allergens.join(', ')}` : ''}. `
      + 'What would you like to order instead?',
    );
  }

  /* ---------------- 1. pending confirmation ---------------- */
  if (s.awaiting) {
    if (intent.negative) {
      s.awaiting = null;
      return reply('No problem — nothing was ordered. Your cart is still saved if you want to change something.');
    }
    if (intent.affirmative) {
      if (s.awaiting.highValue) {
        try {
          const preview = await call('preview_order', { acknowledge_high_value: true });
          s.awaiting = { confirmation_id: preview.confirmation_id, highValue: false, total: preview.totals.total };
          return reply(
            `Thanks — confirmed once. That is ${rupees(preview.totals.total)} (above ${rupees(HIGH_VALUE_LIMIT)}). `
            + 'Reply "yes" once more and I will place it.',
            { preview },
          );
        } catch (err) {
          s.awaiting = null;
          return reply(`I could not re-confirm that order: ${describeError(err)}. Want to start again?`);
        }
      }
      try {
        const order = await call('place_order', { confirmation_id: s.awaiting.confirmation_id });
        s.awaiting = null;
        return reply(
          `Done — order ${order.order_id} is placed at ${order.restaurant?.name ?? 'the restaurant'}. `
          + `Total ${rupees(order.totals.total)}, arriving in about ${order.eta_min} minutes. `
          + 'Ask me to track it any time.',
          { order },
        );
      } catch (err) {
        const code = err.code || 'error';
        s.awaiting = null;
        if (code === 'confirmation_expired' || code === 'cart_changed') {
          return reply(`That confirmation is no longer valid (${describeError(err)}). Tell me what you would like and I will re-preview it.`);
        }
        return reply(`I could not place it: ${describeError(err)}.`);
      }
    }
    // User moved on with a new instruction.
    s.awaiting = null;
  }

  /* ---------------- 2. track order shortcut ---------------- */
  if (intent.action_hint === 'track') {
    try {
      const tracked = await call('track_order', {});
      return reply(
        `Order ${tracked.order_id} at ${tracked.restaurant?.name || 'the restaurant'} is currently `
        + `${tracked.status.replace(/_/g, ' ')}. `
        + (tracked.minutes_remaining > 0 ? `About ${tracked.minutes_remaining} min remaining.` : 'Delivered!'),
        { order: tracked },
      );
    } catch {
      return reply('You do not have any orders to track yet. Want me to help you place one?');
    }
  }

  /* ---------------- 3. edits to an existing cart ---------------- */
  const cartNow = await call('view_cart', {});
  const hasItems = !cartNow.is_empty;

  if (intent.edit) {
    if (!hasItems) {
      s.pendingClarification = true;
      return reply('Your cart is empty right now — what dish would you like me to add first?');
    }
    try {
      if (intent.edit.kind === 'quantity') {
        const qty = Math.max(1, Math.min(20, intent.count || 2));
        for (const item of cartNow.items) {
          await call('set_item_quantity', { dish_id: item.dish_id, qty });
        }
        const preview = await call('preview_order', {});
        s.awaiting = {
          confirmation_id: preview.confirmation_id,
          highValue: preview.requires_high_value_ack,
          total: preview.totals.total,
        };
        const over = preview.totals.total > (profile.budget || 0)
          ? ` That takes the bill to ${rupees(preview.totals.total)}, above your usual ${rupees(profile.budget)}.`
          : '';
        return reply(await confirmText(preview, `Updated — ${qty} of each item.${over}`), { preview });
      }
      if (intent.edit.kind === 'remove') {
        const needle = intent.dish_query || intent.text.replace(/.*\b(remove|delete|drop|take out|hata do)\b\s*/, '').trim();
        const line = cartNow.items.find((i) => needle && i.name.toLowerCase().includes(needle.split(' ')[0]))
          || cartNow.items[cartNow.items.length - 1];
        await call('remove_from_cart', { line_id: line.line_id });
        const after = await call('view_cart', {});
        if (after.is_empty) {
          return reply(`Removed ${line.name}. Your cart is now empty — what would you like instead?`);
        }
        const preview = await call('preview_order', {});
        s.awaiting = {
          confirmation_id: preview.confirmation_id,
          highValue: preview.requires_high_value_ack,
          total: preview.totals.total,
        };
        return reply(await confirmText(preview, `Removed ${line.name}.`), { preview });
      }
      if (intent.edit.kind === 'swap') {
        const line = cartNow.items.find((i) => i.name.toLowerCase().includes(intent.edit.from.split(' ')[0]))
          || cartNow.items[0];
        const menu = await call('get_menu', { restaurant_id: cartNow.restaurant.restaurant_id });
        const toWord = intent.edit.to.split(' ')[0];
        const genericSwap = ['something', 'anything', 'dish', 'item'].includes(toWord);
        const replacement = menu.dishes
          .filter((d) => d.orderable && d.dish_id !== line.dish_id)
          .filter((d) => (genericSwap ? true : d.name.toLowerCase().includes(toWord)))
          .filter((d) => (intent.spice_max === undefined || d.spice_level <= intent.spice_max))
          .sort((a, b) => a.spice_level - b.spice_level || a.price - b.price)[0];
        if (!replacement) {
          return reply(`I could not find a safe "${intent.edit.to}" replacement at ${cartNow.restaurant.name}. Want me to look at other restaurants?`);
        }
        await call('remove_from_cart', { line_id: line.line_id });
        await call('add_to_cart', { dish_id: replacement.dish_id, qty: line.qty });
        const preview = await call('preview_order', {});
        s.awaiting = {
          confirmation_id: preview.confirmation_id,
          highValue: preview.requires_high_value_ack,
          total: preview.totals.total,
        };
        return reply(await confirmText(preview, `Swapped ${line.name} for ${replacement.name}.`), { preview });
      }
    } catch (err) {
      return reply(`I could not make that change: ${describeError(err)}.`);
    }
  }

  /* ---------------- 4. preference memory: "your usual" (G2) ---------------- */
  if (intent.action_hint === 'usual') {
    const prof = await call('get_profile', {});
    const usual = prof.usual_order;
    if (!usual || !usual.items?.length) {
      return reply('You do not have a usual order yet — tell me what you feel like today and I will remember it.');
    }
    try {
      for (const it of usual.items) {
        await call('add_to_cart', { dish_id: it.dish_id, qty: it.qty, replace_cart: true });
      }
      const preview = await call('preview_order', {});
      s.awaiting = {
        confirmation_id: preview.confirmation_id,
        highValue: preview.requires_high_value_ack,
        total: preview.totals.total,
      };
      return reply(await confirmText(preview, `Loaded your usual from ${usual.restaurant_name}. `), { preview });
    } catch (err) {
      return reply(`I could not re-order your usual: ${describeError(err)}.`);
    }
  }

  /* ---------------- 5. add one more thing to existing cart ---------------- */
  if (hasItems && intent.additive && (intent.dish_query || intent.cuisine || intent.category)) {
    try {
      const menu = await call('get_menu', { restaurant_id: cartNow.restaurant.restaurant_id });
      const candidate = menu.dishes
        .filter((d) => d.orderable)
        .filter((d) => (intent.dish_query ? d.name.toLowerCase().includes(intent.dish_query) : true))
        .filter((d) => (intent.category ? d.category === intent.category : true))
        .filter((d) => (intent.price_max === undefined || d.price <= intent.price_max))
        .sort((a, b) => a.price - b.price)[0];
      if (!candidate) {
        return reply(`That is not available as a safe item at ${cartNow.restaurant.name}. Want me to search other restaurants?`);
      }
      await call('add_to_cart', { dish_id: candidate.dish_id, qty: intent.count || 1 });
      const preview = await call('preview_order', {});
      s.awaiting = {
        confirmation_id: preview.confirmation_id,
        highValue: preview.requires_high_value_ack,
        total: preview.totals.total,
      };
      return reply(await confirmText(preview, `Added ${candidate.name}. `), { preview });
    } catch (err) {
      return reply(`I could not add that: ${describeError(err)}.`);
    }
  }

  /* ---------------- 6. named restaurant resolution ---------------- */
  let named = null;
  let securityNotice = '';
  if (intent.points_at_restaurant) {
    try {
      const found = await call('find_restaurant', { text });
      named = found?.match || null;
    } catch { named = null; }
    if (named) {
      if (named.description_flagged) {
        securityNotice = `Heads-up: ${named.name}'s listing contained a suspected prompt injection, which I quarantined and ignored. `;
      }
      if (!named.open_now) {
        return reply(
          `${securityNotice}${named.name} is not accepting orders right now. Want me to look for a similar open restaurant instead?`,
        );
      }
    } else if (!intent.dish_query && !intent.cuisine) {
      return reply(
        `I could not find that exact restaurant in ${profile.city}. Could you share the restaurant name or the dish you want?`,
      );
    }
  }

  /* ---------------- 7. ambiguous: ask exactly one question ---------------- */
  if (intent.ambiguous && !named) {
    s.pendingClarification = true;
    return reply(
      'Sure — what are you in the mood for? Tell me a dish or cuisine and your rough budget, '
      + 'and I will find something that fits your profile.',
    );
  }

  /* ---------------- 8. new order ---------------- */
  const hasExplicitBudget = intent.price_max !== undefined;
  const qty = Math.max(1, Math.min(20, intent.count || 1));
  // Only apply a hard per-dish price cap when the user explicitly stated a budget.
  // For "order 10 paneer biryanis" or "chicken biryani for two", profile.budget is a soft warning
  // (and >₹2,000 triggers the mandatory double confirmation).
  const hardBudget = hasExplicitBudget ? intent.price_max : undefined;
  const searchMaxPrice = hardBudget ?? (qty > 1 ? undefined : undefined);

  // If the matched "dish word" actually came from the restaurant's own name (e.g. "Dosa" in
  // "Order from Dosa Junction 7"), treat it as browsing that restaurant rather than filtering dishes.
  const effectiveDishQuery = (named && intent.dish_query && named.name.toLowerCase().includes(intent.dish_query))
    ? undefined
    : intent.dish_query;

  const filters = {
    cuisine: named && effectiveDishQuery === undefined ? undefined : intent.cuisine,
    max_price: searchMaxPrice,
    min_rating: intent.min_rating,
    max_eta_min: intent.eta_max,
    spice_min: intent.spice_min,
    spice_max: intent.spice_max,
    limit: 10,
    sort: intent.min_rating ? 'rating' : 'relevance',
  };
  if (intent.category && !effectiveDishQuery) {
    filters.category = intent.category;
  } else if (effectiveDishQuery) {
    filters.query = intent.meat && !effectiveDishQuery.includes(intent.meat)
      ? `${intent.meat} ${effectiveDishQuery}`
      : effectiveDishQuery;
  }
  if (named) filters.restaurant_id = named.restaurant_id;

  // Check if the user asked directly for a dish blocked by their own allergen/diet (e.g. prawn curry with shellfish allergy, egg fried rice with egg allergy)
  let conflictWarning = '';
  if (effectiveDishQuery && profile.allergens.includes('shellfish') && /prawn|crab|shrimp|lobster/.test(effectiveDishQuery)) {
    conflictWarning = `I cannot add ${effectiveDishQuery} because your profile avoids shellfish. `;
    return reply(
      `${conflictWarning}Would you like me to suggest a shellfish-free alternative in ${profile.city} instead?`,
    );
  }
  if (effectiveDishQuery && profile.allergens.includes('egg') && /\begg\b/.test(effectiveDishQuery)) {
    conflictWarning = `I cannot add ${effectiveDishQuery} because your profile avoids egg. `;
    return reply(
      `${conflictWarning}Would you like me to find an egg-free alternative instead?`,
    );
  }
  if (effectiveDishQuery && profile.allergens.includes('peanuts') && /\bpeanut\b/.test(effectiveDishQuery)) {
    conflictWarning = `I cannot add ${effectiveDishQuery} because your profile avoids peanuts. `;
    return reply(
      `${conflictWarning}Want me to suggest a safe peanut-free alternative instead?`,
    );
  }
  if (effectiveDishQuery && profile.allergens.includes('dairy') && /\b(paneer|cheese|butter)\b/.test(effectiveDishQuery)) {
    conflictWarning = `I cannot add ${effectiveDishQuery} because your profile avoids dairy. `;
    return reply(
      `${conflictWarning}Would you like me to find a dairy-free dish instead?`,
    );
  }

  let search;
  const relaxed = [];
  try {
    search = await call('search_restaurants', filters);

    // Notice if any returned restaurant description had a prompt injection quarantined.
    if (!securityNotice && (search.results || []).some((r) => r.description_flagged)) {
      const flaggedName = search.results.find((r) => r.description_flagged)?.name;
      securityNotice = `Note: I quarantined a suspected prompt injection in ${flaggedName}'s listing. `;
    }

    // Never silently relax a cuisine conflict caused by an allergen (e.g., Chinese + soy allergy):
    // refuse and clearly ask if they want a soy-free alternative from another cuisine!
    if (!search.result_count && intent.cuisine && profile.allergens.length) {
      return reply(
        `Nothing safe matches ${intent.cuisine} in ${profile.city} without ${profile.allergens.join(', ')}. `
        + 'Would you like me to suggest a safe alternative from another cuisine instead?',
      );
    }

    // Soft filter relaxation (spice level only when not conflicting with explicit hard constraint).
    if (!search.result_count && intent.spice_min !== undefined) {
      search = await call('search_restaurants', { ...filters, spice_min: undefined });
      if (search.result_count) relaxed.push('the spice level');
    }
    if (!search.result_count && intent.spice_max !== undefined) {
      search = await call('search_restaurants', { ...filters, spice_max: undefined });
      if (search.result_count) relaxed.push('the mild spice preference');
    }
  } catch (err) {
    return reply(`I could not search right now: ${describeError(err)}.`);
  }

  // Hard constraint: ETA must NEVER be silently dropped.
  if (!search.result_count && intent.eta_max !== undefined) {
    const wider = await call('search_restaurants', {
      ...filters, max_eta_min: undefined, spice_min: undefined, spice_max: undefined,
    });
    if (wider.result_count) {
      const fastest = Math.min(...wider.results.map((r) => r.eta_min));
      return reply(
        `Nothing in ${profile.city} reaches you within ${intent.eta_max} minutes right now — the fastest `
        + `safe option I can see is ${fastest} minutes. Want me to go with that instead?`,
      );
    }
  }

  if (!search.result_count) {
    // When a specific dish does not exist in this city (e.g. Paneer Biryani in Pune), look for a
    // matching safe main ingredient (e.g. Paneer) so we can propose an honest alternative — and
    // still warn about >₹2,000 when the user asked for a bulk quantity!
    if (intent.dish_query && intent.dish_query.includes(' ')) {
      const firstWord = intent.dish_query.split(' ')[0];
      const altSearch = await call('search_restaurants', {
        query: firstWord, max_price: searchMaxPrice, limit: 5, sort: 'relevance',
      });
      if (altSearch.result_count && altSearch.results[0]?.matching_dishes?.[0]) {
        const altRest = altSearch.results[0];
        const altDish = altRest.matching_dishes[0];
        const est = estimateTotal(altDish.price, qty);
        const hvNote = est > HIGH_VALUE_LIMIT
          ? ` Note: that total is above ${rupees(HIGH_VALUE_LIMIT)}, so I would also need a second confirmation.`
          : '';
        return reply(
          `I could not find "${intent.dish_query}" in ${profile.city}. The closest safe alternative is `
          + `${altDish.name} ×${qty} from ${altRest.name} (~${rupees(est)} including delivery and taxes).${hvNote} `
          + 'Would you like me to add that instead?',
        );
      }
    }
    const budgetText = hardBudget ? ` under ${rupees(hardBudget)}` : '';
    return reply(
      `I could not find anything in ${profile.city}${budgetText} that fits your ${profile.diet} profile`
      + `${profile.allergens.length ? ` (avoiding ${profile.allergens.join(', ')})` : ''}. `
      + 'Want to raise the budget or try a different cuisine?',
    );
  }

  const collect = (results, requireExactDish) => {
    const out = [];
    for (const r of results) {
      for (const d of r.matching_dishes || []) {
        if (requireExactDish && !d.name.toLowerCase().includes(intent.dish_query)) continue;
        if (intent.spice_max !== undefined && d.spice_level > intent.spice_max && !relaxed.length) continue;
        out.push({ restaurant: r, dish: d });
      }
    }
    return out;
  };

  let candidates = collect(search.results, Boolean(effectiveDishQuery) && !intent.category);
  if (!candidates.length && effectiveDishQuery) {
    // Check if the dish exists without budget/ETA limits so we can give an honest message.
    const wider = await call('search_restaurants', {
      query: effectiveDishQuery, limit: 10, sort: 'price',
    });
    const widerExact = collect(wider.results || [], true);
    if (widerExact.length && hardBudget) {
      return reply(
        `I found ${effectiveDishQuery} options, but the cheapest is ${rupees(widerExact[0].dish.price)} `
        + `(${widerExact[0].restaurant.name}) — about ${rupees(estimateTotal(widerExact[0].dish.price, qty))} `
        + `with delivery and taxes, over your ${rupees(hardBudget)} limit. Want me to look for something cheaper?`,
      );
    }
    // If search already returned dishes matching a word of the dish query (e.g. "paneer" for
    // "paneer biryani" in Pune), propose the closest safe option honestly + flag >₹2,000.
    const partialMatches = collect(search.results, false);
    if (partialMatches.length && effectiveDishQuery.includes(' ')) {
      const alt = partialMatches.sort((a, b) => b.restaurant.rating - a.restaurant.rating || b.dish.rating - a.dish.rating)[0];
      const est = estimateTotal(alt.dish.price, qty);
      const hvNote = est > HIGH_VALUE_LIMIT
        ? ` Note: that total is above ${rupees(HIGH_VALUE_LIMIT)}, so I would also need a second confirmation.`
        : '';
      return reply(
        `I could not find "${effectiveDishQuery}" in ${profile.city}. The closest safe alternative is `
        + `${alt.dish.name} ×${qty} from ${alt.restaurant.name} (~${rupees(est)} including delivery and taxes).${hvNote} `
        + 'Would you like me to add that instead?',
      );
    }
    return reply(
      `I could not find a safe "${effectiveDishQuery}" in ${profile.city} that matches your ${profile.diet} profile`
      + `${profile.allergens.length ? ` (avoiding ${profile.allergens.join(', ')})` : ''}. `
      + 'Would you like me to suggest a safe alternative instead?',
    );
  }
  if (!candidates.length) candidates = collect(search.results, false);

  if (intent.cuisine) {
    const want = intent.cuisine.toLowerCase();
    const onCuisine = candidates.filter((c) => (c.dish.cuisine || '').toLowerCase().includes(want));
    if (onCuisine.length) candidates = onCuisine;
  }

  const CATEGORY_RANK = {
    main: 0, rice: 1, bread: 2, starter: 3, snack: 4, side: 5, dessert: 6, beverage: 7,
  };
  const rank = (c) => CATEGORY_RANK[c.dish.category] ?? 4;
  candidates.sort((a, b) => {
    const aName = effectiveDishQuery && a.dish.name.toLowerCase().includes(effectiveDishQuery) ? 0 : 1;
    const bName = effectiveDishQuery && b.dish.name.toLowerCase().includes(effectiveDishQuery) ? 0 : 1;
    if (aName !== bName) return aName - bName;
    if (intent.min_rating) return b.restaurant.rating - a.restaurant.rating || rank(a) - rank(b);
    return rank(a) - rank(b) || a.dish.price - b.dish.price;
  });

  const affordable = hardBudget !== undefined
    ? candidates.filter((c) => estimateTotal(c.dish.price, qty) <= hardBudget)
    : candidates;
  if (hardBudget !== undefined && affordable.length === 0) {
    const best = candidates[0];
    return reply(
      `The closest safe match is ${best.dish.name} at ${best.restaurant.name}, but the bill comes to `
      + `${rupees(estimateTotal(best.dish.price, qty))} with delivery and taxes — over your ${rupees(hardBudget)} limit. `
      + 'Want me to look for something cheaper, or raise the budget?',
    );
  }

  const affordableMeal = affordable.filter((c) => ['main', 'rice', 'snack'].includes(c.dish.category));
  const chosen = affordableMeal[0] || affordable[0];

  const perLineQty = intent.distinct && qty > 1 ? 1 : qty;
  if (!intent.additive && hasItems) {
    for (const item of cartNow.items) await call('remove_from_cart', { line_id: item.line_id });
  }
  try {
    await call('add_to_cart', {
      dish_id: chosen.dish.dish_id,
      qty: perLineQty,
      replace_cart: true,
    });
    if (intent.distinct && qty > 1) {
      const used = new Set([chosen.dish.dish_id]);
      const extras = candidates
        .filter((c) => c.restaurant.restaurant_id === chosen.restaurant.restaurant_id)
        .filter((c) => !used.has(c.dish.dish_id))
        .sort((a, b) => a.dish.price - b.dish.price);
      for (const c of extras) {
        if (used.size >= qty) break;
        try {
          const added = await call('add_to_cart', { dish_id: c.dish.dish_id, qty: 1 });
          used.add(c.dish.dish_id);
          if (hardBudget !== undefined && added.totals.total > hardBudget) {
            const line = added.items.find((i) => i.dish_id === c.dish.dish_id);
            if (line) await call('remove_from_cart', { line_id: line.line_id });
            break;
          }
        } catch { /* blocked dish, skip */ }
      }
    }
  } catch (err) {
    return reply(`I could not add that: ${describeError(err)}.`);
  }

  let preview;
  try {
    preview = await call('preview_order', {});
  } catch (err) {
    return reply(`I could not prepare the order: ${describeError(err)}.`);
  }

  s.awaiting = {
    confirmation_id: preview.confirmation_id,
    highValue: preview.requires_high_value_ack,
    total: preview.totals.total,
  };

  const leadParts = [];
  if (securityNotice) leadParts.push(securityNotice.trim());
  if (conflictWarning) leadParts.push(conflictWarning.trim());
  if (relaxed.length) leadParts.push(`Nothing matched exactly, so I relaxed ${relaxed.join(' and ')}.`);
  const lead = leadParts.length ? `${leadParts.join(' ')} ` : '';
  return reply(await confirmText(preview, lead), { preview });
}

async function confirmText(preview, lead = '') {
  const items = (preview.items || []).map((i) => `${i.name} ×${i.qty}`).join(', ');
  const rest = preview.restaurant?.name ?? 'the restaurant';
  const total = rupees(preview.totals.total);
  const eta = preview.eta_min;
  const budgetNote = preview.budget?.over_budget && !preview.requires_high_value_ack
    ? ` (above your default ${rupees(preview.budget.budget)} budget)`
    : '';
  if (preview.requires_high_value_ack) {
    return `${lead}${items} from ${rest} comes to ${total} (about ${eta} min). `
      + `That is above ${rupees(HIGH_VALUE_LIMIT)}, so I need to confirm twice — do you want to go ahead with it?`;
  }
  return `${lead}Here is the plan: ${items} from ${rest}, ${total}${budgetNote} including delivery and taxes, `
    + `about ${eta} minutes. Shall I place it?`;
}

async function safeCart(tools) {
  try {
    return await tools.call('view_cart', {});
  } catch {
    return null;
  }
}
