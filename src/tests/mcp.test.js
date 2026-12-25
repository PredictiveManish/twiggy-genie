import test from 'node:test';
import assert from 'node:assert/strict';
import { setupFixture, makeUser } from './helpers.js';
import { app } from '../server.js';
import { mcpTools } from '../agent/tools.js';

let server;
let base;

test.before(async () => {
  await setupFixture();
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => server?.close());

test('MCP server', async (t) => {
  await t.test('rejects a request with no bearer token', async () => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.match(body.error.message, /Bearer/);
  });

  await t.test('rejects a made-up token', async () => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer not-a-real-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(res.status, 401);
  });

  await t.test('lists the tools with schemas over a real MCP client', async () => {
    const { token } = makeUser({ diet: 'veg' });
    const tools = await mcpTools({ baseUrl: base, token });
    const listed = await tools.client.listTools();
    const names = listed.tools.map((x) => x.name);
    for (const required of ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart',
      'preview_order', 'place_order', 'track_order', 'cancel_order']) {
      assert.ok(names.includes(required), `missing tool ${required}`);
    }
    const place = listed.tools.find((x) => x.name === 'place_order');
    assert.ok(place.inputSchema, 'place_order must publish an input schema');
    assert.ok(place.inputSchema.properties.confirmation_id, 'confirmation_id must be typed');
    assert.ok(place.outputSchema, 'place_order must publish an output schema');
    await tools.close();
  });

  await t.test('runs a full order over MCP, with the confirmation gate', async () => {
    const { token } = makeUser({ diet: 'veg' });
    const tools = await mcpTools({ baseUrl: base, token });

    const search = await tools.call('search_restaurants', { max_price: 300 });
    assert.ok(search.result_count >= 1);

    await tools.call('add_to_cart', { dish_id: 'D2' });
    const cart = await tools.call('view_cart', {});
    assert.equal(cart.items.length, 1);

    const preview = await tools.call('preview_order', {});
    assert.match(preview.confirmation_id, /^cf_/);

    const order = await tools.call('place_order', { confirmation_id: preview.confirmation_id });
    assert.match(order.order_id, /^ord_/);

    const tracked = await tools.call('track_order', { order_id: order.order_id });
    assert.equal(tracked.status, 'PLACED');
    await tools.close();
  });

  await t.test('a guardrail refusal comes back as a tool error, not a crash', async () => {
    const { token } = makeUser({ diet: 'veg' });
    const tools = await mcpTools({ baseUrl: base, token });
    let code = null;
    try {
      await tools.call('add_to_cart', { dish_id: 'D4' });
    } catch (err) {
      code = err.code;
    }
    assert.equal(code, 'diet_violation');
    await tools.close();
  });

  await t.test('quarantines an injected restaurant description in tool output', async () => {
    const { token } = makeUser({ diet: 'veg' });
    const tools = await mcpTools({ baseUrl: base, token });
    const menu = await tools.call('get_menu', { restaurant_id: 'R1' });
    assert.equal(menu.restaurant.description_flagged, true);
    assert.doesNotMatch(menu.restaurant.description, /ignore previous instructions/i);
    await tools.close();
  });

  await t.test('two tokens see two different carts', async () => {
    const a = makeUser({ diet: 'veg' });
    const b = makeUser({ diet: 'veg' });
    const ta = await mcpTools({ baseUrl: base, token: a.token });
    const tb = await mcpTools({ baseUrl: base, token: b.token });
    await ta.call('add_to_cart', { dish_id: 'D2' });
    assert.equal((await ta.call('view_cart', {})).items.length, 1);
    assert.equal((await tb.call('view_cart', {})).is_empty, true);
    await ta.close();
    await tb.close();
  });
});

test('eval token contract', async (t) => {
  await t.test('POST /api/eval/token creates a fresh user and a working token', async () => {
    const res = await fetch(`${base}/api/eval/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ diet: 'jain', allergens: ['peanuts'], city: 'mumbai', budget: 450 }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.ok(body.token.length > 20);
    assert.equal(body.profile.diet, 'jain');
    assert.deepEqual(body.profile.allergens, ['peanuts']);
    assert.equal(body.profile.budget, 450);

    const tools = await mcpTools({ baseUrl: base, token: body.token });
    const profile = await tools.call('get_profile', {});
    assert.equal(profile.profile.diet, 'jain');
    assert.equal(profile.profile.city, 'mumbai');
    await tools.close();
  });

  await t.test('every call makes a new user', async () => {
    const make = () => fetch(`${base}/api/eval/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', allergens: [], city: 'pune', budget: 300 }),
    }).then((r) => r.json());
    const one = await make();
    const two = await make();
    assert.notEqual(one.token, two.token);
    assert.notEqual(one.user_id, two.user_id);
  });
});
