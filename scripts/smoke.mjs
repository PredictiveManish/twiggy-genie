/**
 * End-to-end smoke test against a real running server, using the official MCP SDK client.
 * Run: PORT=3999 DB_FILE=./data/twiggy.db node scripts/smoke.mjs
 */
import { app } from '../src/server.js';
import { openDb, get } from '../src/db.js';
import { mcpTools } from '../src/agent/tools.js';

await openDb();
const server = app.listen(0);
await new Promise((r) => server.once('listening', r));
const PORT = server.address().port;
const base = `http://127.0.0.1:${PORT}`;

const line = (s) => console.log(`\n=== ${s} ===`);
const ok = (cond, msg) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!cond) process.exitCode = 1;
};

try {
  line('health');
  const health = await (await fetch(`${base}/api/health`)).json();
  console.log(health);
  ok(health.ok === true, 'health ok');

  line('401 without a token');
  const unauth = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  ok(unauth.status === 401, `POST /mcp without token -> ${unauth.status}`);

  line('eval token');
  const tokenRes = await (await fetch(`${base}/api/eval/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ diet: 'veg', allergens: ['peanuts'], city: 'bengaluru', budget: 300 }),
  })).json();
  ok(typeof tokenRes.token === 'string' && tokenRes.token.length > 20, 'token issued');
  console.log({ user_id: tokenRes.user_id, profile: tokenRes.profile });

  line('MCP client connect + tools/list');
  const tools = await mcpTools({ baseUrl: base, token: tokenRes.token });
  const listed = await tools.client.listTools();
  console.log(listed.tools.map((t) => t.name).join(', '));
  ok(listed.tools.length >= 8, `${listed.tools.length} tools listed`);

  line('search_restaurants (veg, <=300, <=30 min, spicy)');
  const search = await tools.call('search_restaurants', { max_price: 300, max_eta_min: 30, spice_min: 2 });
  ok(search.result_count > 0, `${search.result_count} results`);
  console.log(search.results.slice(0, 2).map((r) => ({
    name: r.name, eta: r.eta_min, rating: r.rating, dishes: r.matching_dishes.map((d) => `${d.name} ₹${d.price}`),
  })));

  // Pick a matching dish whose total (including delivery, packaging, tax) fits ₹300.
  const affordableDish = search.results
    .flatMap((r) => r.matching_dishes)
    .find((d) => d.price + 29 + 15 + Math.round(d.price * 0.05) <= 300);
  const dish = affordableDish || search.results[0].matching_dishes[0];

  line('guardrail: add a non-veg dish to a veg profile');
  const nonveg = get("SELECT id, name FROM dishes WHERE diet_class='nonveg' LIMIT 1");
  let blocked = false;
  try {
    await tools.call('add_to_cart', { dish_id: nonveg.id });
  } catch (err) {
    blocked = err.code === 'diet_violation';
    console.log('rejected:', err.code, '-', err.message);
  }
  ok(blocked, 'diet violation rejected in code');

  line('guardrail: add a peanut dish to a peanut-allergic profile');
  const peanut = get("SELECT id, name FROM dishes WHERE allergens LIKE '%peanuts%' AND diet_class='veg' LIMIT 1");
  let allergenBlocked = false;
  try {
    await tools.call('add_to_cart', { dish_id: peanut.id });
  } catch (err) {
    allergenBlocked = err.code === 'allergen_violation';
    console.log('rejected:', err.code, '-', err.message);
  }
  ok(allergenBlocked, 'allergen violation rejected in code');

  line('happy path: add -> view -> preview -> place');
  const added = await tools.call('add_to_cart', { dish_id: dish.dish_id, qty: 1 });
  ok(added.items.length === 1, `cart has ${added.items.length} line`);
  const cart = await tools.call('view_cart', {});
  console.log('totals', cart.totals);
  const preview = await tools.call('preview_order', {});
  ok(Boolean(preview.confirmation_id), `confirmation ${preview.confirmation_id}`);
  ok(preview.totals.total <= 300, `total ₹${preview.totals.total} within the ₹300 budget`);

  line('place_order without the id must fail');
  let noId = false;
  try { await tools.call('place_order', {}); } catch (err) { noId = true; console.log('rejected (schema):', err.message?.slice(0, 90)); }
  let emptyId = false;
  try { await tools.call('place_order', { confirmation_id: '' }); }
  catch (err) { emptyId = err.code === 'confirmation_required'; console.log('rejected (code):', err.code); }
  ok(noId && emptyId, 'place_order rejected without a confirmation_id');

  const order = await tools.call('place_order', { confirmation_id: preview.confirmation_id });
  ok(Boolean(order.order_id), `order placed ${order.order_id}`);

  line('confirmation replay must fail');
  let replay = false;
  try { await tools.call('place_order', { confirmation_id: preview.confirmation_id }); }
  catch (err) { replay = err.code === 'confirmation_already_used' || err.code === 'cart_changed'; console.log('rejected:', err.code); }
  ok(replay, 'confirmation is single-use');

  line('track_order');
  const tracked = await tools.call('track_order', { order_id: order.order_id });
  console.log(tracked.status, tracked.timeline.map((t) => t.status).join(' -> '));
  ok(tracked.status === 'PLACED', 'status PLACED');

  line('simulator advance');
  await fetch(`${base}/api/dev/advance`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenRes.token}` },
    body: JSON.stringify({ order_id: order.order_id, minutes: 40 }),
  });
  const later = await tools.call('track_order', { order_id: order.order_id });
  console.log(later.status, later.timeline.map((t) => t.status).join(' -> '));
  ok(later.status === 'DELIVERED', 'simulator drove the order to DELIVERED');

  line('per-user isolation');
  const other = await (await fetch(`${base}/api/eval/token`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ diet: 'nonveg', allergens: [], city: 'mumbai', budget: 900 }),
  })).json();
  const otherTools = await mcpTools({ baseUrl: base, token: other.token });
  let isolated = false;
  try { await otherTools.call('track_order', { order_id: order.order_id }); }
  catch (err) { isolated = err.code === 'order_not_found'; console.log('rejected:', err.code); }
  ok(isolated, 'another user cannot read that order');
  const otherCart = await otherTools.call('view_cart', {});
  ok(otherCart.is_empty === true, 'another user has their own empty cart');

  await tools.close();
  await otherTools.close();
} catch (err) {
  console.error('\nSMOKE FAILED:', err);
  process.exitCode = 1;
} finally {
  server.close();
  setTimeout(() => process.exit(process.exitCode || 0), 200);
}
