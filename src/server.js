import express from 'express';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { openDb, get, run as dbRun, flush } from './db.js';
import {
  createUser, login, createEvalUser, issueToken, revokeToken, requireAuth, bearerFrom,
  authenticate, updateProfile, normaliseProfile,
} from './auth.js';
import {
  searchRestaurants, getMenu, viewCart, addToCart, removeFromCart, setQty, clearCart,
  previewOrder, placeOrder, trackOrder, cancelOrder, listOrders, tickSimulator,
  CommerceError, usualOrder, listRestaurants, getSuggestions,
  createGroupOrder, listGroupOrders, getGroupOrder, addGroupItem, removeGroupItem, checkoutGroupOrder,
} from './commerce.js';
import { buildMcpServer, toolNames } from './mcp.js';
import { mcpTools, directTools } from './agent/tools.js';
import { runAgent, llmConfigured } from './agent/index.js';
import { PORT, PUBLIC_DIR, BUILD_ID, ALLERGENS } from './config.js';

const app = express();
app.use(express.json({ limit: '256kb' }));

/* --------------------------- CORS (MCP Inspector) --------------------------- */
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers',
    'Authorization,Content-Type,Accept,Mcp-Session-Id,Last-Event-ID,mcp-protocol-version');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
});

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function fail(res, err) {
  if (err instanceof CommerceError) {
    return res.status(400).json({ error: err.code, message: err.message, ...err.details });
  }
  return res.status(500).json({ error: 'internal_error', message: err.message });
}

/* --------------------------------- health --------------------------------- */

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'twiggy-genie',
    build: BUILD_ID,
    agent: llmConfigured() ? 'llm' : 'planner',
    tools: toolNames(),
    restaurants: get('SELECT COUNT(*) c FROM restaurants')?.c ?? 0,
    dishes: get('SELECT COUNT(*) c FROM dishes')?.c ?? 0,
  });
});

/* ---------------------------------- auth ---------------------------------- */

app.post('/api/auth/signup', wrap(async (req, res) => {
  const { email, password, name, profile } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'email_and_password_required' });
  if (String(password).length < 6) return res.status(400).json({ error: 'password_too_short' });
  if (get('SELECT id FROM users WHERE email = ?', [String(email).toLowerCase().trim()])) {
    return res.status(409).json({ error: 'email_taken' });
  }
  const user = createUser({ email, password, name, profile });
  const token = issueToken(user.id, 'session');
  res.status(201).json({ token, user });
}));

app.post('/api/auth/login', wrap(async (req, res) => {
  const { email, password } = req.body || {};
  const user = login(email, password);
  if (!user) return res.status(401).json({ error: 'invalid_credentials' });
  const token = issueToken(user.id, 'session');
  res.json({ token, user });
}));

app.post('/api/auth/logout', requireAuth, wrap(async (req, res) => {
  const token = bearerFrom(req);
  if (token) revokeToken(token);
  res.json({ ok: true });
}));

/**
 * Contract endpoint for the automated tests: a fresh user with this exact profile, and a
 * bearer token that works on /mcp.
 */
app.post('/api/eval/token', wrap(async (req, res) => {
  const spec = req.body || {};
  const { user, token } = createEvalUser(spec);
  res.status(201).json({
    token,
    user_id: user.id,
    profile: normaliseProfile(spec),
    mcp_endpoint: '/mcp',
    note: 'Use this token as the Authorization: Bearer header against POST /mcp.',
  });
}));

app.get('/api/me', requireAuth, wrap(async (req, res) => {
  res.json({ user: req.user, usual_order: usualOrder(req.user), orders: listOrders(req.user, 5) });
}));

app.put('/api/me', requireAuth, wrap(async (req, res) => {
  const user = updateProfile(req.user.id, req.body || {});
  res.json({ user });
}));

app.get('/api/allergens', (req, res) => res.json({ allergens: ALLERGENS }));

/* -------------------------------- commerce -------------------------------- */

app.get('/api/restaurants', requireAuth, wrap(async (req, res) => {
  res.json(listRestaurants(req.user, {
    city: req.query.city,
    open_only: req.query.open_only === 'true' || req.query.open_only === '1',
    limit: req.query.limit ? Number(req.query.limit) : 120,
  }));
}));

app.get('/api/suggestions', requireAuth, wrap(async (req, res) => {
  res.json(getSuggestions(req.user));
}));

app.get('/api/search', requireAuth, wrap(async (req, res) => {
  const params = {
    q: req.query.q ?? req.query.query,
    cuisine: req.query.cuisine,
    city: req.query.city,
    category: req.query.category,
    restaurant_id: req.query.restaurant_id,
    sort: req.query.sort,
    veg_only: req.query.veg_only === 'true' || req.query.veg_only === '1',
    max_price: req.query.max_price ? Number(req.query.max_price) : undefined,
    min_rating: req.query.min_rating ? Number(req.query.min_rating) : undefined,
    max_eta_min: req.query.max_eta_min ? Number(req.query.max_eta_min) : undefined,
    spice_min: req.query.spice_min !== undefined ? Number(req.query.spice_min) : undefined,
    spice_max: req.query.spice_max !== undefined ? Number(req.query.spice_max) : undefined,
    limit: req.query.limit ? Number(req.query.limit) : undefined,
  };
  res.json(searchRestaurants(req.user, params));
}));

app.get('/api/menu/:id', requireAuth, wrap(async (req, res) => {
  try {
    res.json(getMenu(req.user, { restaurant_id: req.params.id }));
  } catch (err) { fail(res, err); }
}));

app.get('/api/cart', requireAuth, wrap(async (req, res) => {
  res.json(viewCart(req.user));
}));

app.post('/api/cart/items', requireAuth, wrap(async (req, res) => {
  try {
    res.json(addToCart(req.user, req.body || {}));
  } catch (err) { fail(res, err); }
}));

app.patch('/api/cart/items', requireAuth, wrap(async (req, res) => {
  try {
    res.json(setQty(req.user, req.body || {}));
  } catch (err) { fail(res, err); }
}));

app.delete('/api/cart/items/:id', requireAuth, wrap(async (req, res) => {
  try {
    res.json(removeFromCart(req.user, { line_id: req.params.id }));
  } catch (err) { fail(res, err); }
}));

app.post('/api/cart/clear', requireAuth, wrap(async (req, res) => {
  res.json(clearCart(req.user));
}));

app.post('/api/orders/preview', requireAuth, wrap(async (req, res) => {
  try {
    res.json(previewOrder(req.user, req.body || {}));
  } catch (err) { fail(res, err); }
}));

app.post('/api/orders/place', requireAuth, wrap(async (req, res) => {
  try {
    res.json(placeOrder(req.user, req.body || {}));
  } catch (err) { fail(res, err); }
}));

app.get('/api/orders', requireAuth, wrap(async (req, res) => {
  res.json({ orders: listOrders(req.user, 20) });
}));

app.get('/api/orders/:id', requireAuth, wrap(async (req, res) => {
  try {
    res.json(trackOrder(req.user, { order_id: req.params.id }));
  } catch (err) { fail(res, err); }
}));

app.post('/api/orders/:id/cancel', requireAuth, wrap(async (req, res) => {
  try {
    res.json(cancelOrder(req.user, { order_id: req.params.id, reason: req.body?.reason }));
  } catch (err) { fail(res, err); }
}));

/* ------------------------------ group orders (Bonus) ------------------------------ */

app.get('/api/groups', requireAuth, wrap(async (req, res) => {
  res.json(listGroupOrders(req.user));
}));

app.post('/api/groups', requireAuth, wrap(async (req, res) => {
  try {
    res.status(201).json(createGroupOrder(req.user, req.body || {}));
  } catch (err) { fail(res, err); }
}));

app.get('/api/groups/:code', wrap(async (req, res) => {
  try {
    res.json(getGroupOrder(req.params.code));
  } catch (err) { fail(res, err); }
}));

app.post('/api/groups/:code/items', wrap(async (req, res) => {
  try {
    res.status(201).json(addGroupItem(req.params.code, req.body || {}));
  } catch (err) { fail(res, err); }
}));

app.delete('/api/groups/:code/items/:itemId', wrap(async (req, res) => {
  try {
    res.json(removeGroupItem(req.params.code, req.params.itemId));
  } catch (err) { fail(res, err); }
}));

app.post('/api/groups/:code/checkout', requireAuth, wrap(async (req, res) => {
  try {
    res.json(checkoutGroupOrder(req.user, req.params.code));
  } catch (err) { fail(res, err); }
}));

/* ------------------------------ live tracking (G3) ------------------------------ */

app.get('/api/orders/:id/stream', requireAuth, wrap(async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  let closed = false;
  req.on('close', () => { closed = true; });

  const push = () => {
    if (closed) return;
    try {
      const snapshot = trackOrder(req.user, { order_id: req.params.id });
      res.write(`data: ${JSON.stringify({ type: 'order', order: snapshot })}\n\n`);
      if (snapshot.status === 'DELIVERED' || snapshot.status === 'CANCELLED') {
        res.write('event: end\ndata: {}\n\n');
        clearInterval(timer);
        res.end();
      }
    } catch (err) {
      res.write(`data: ${JSON.stringify({ type: 'error', message: err.message })}\n\n`);
      clearInterval(timer);
      res.end();
    }
  };

  const timer = setInterval(push, 3000);
  push();
}));

/* ------------------------------- Genie chat ------------------------------- */

function loadSession(userId, sessionId) {
  const row = get('SELECT * FROM agent_sessions WHERE id = ? AND user_id = ?', [sessionId, userId]);
  if (!row) return { history: [] };
  try { return JSON.parse(row.state_json); } catch { return { history: [] }; }
}

function saveSession(userId, sessionId, state) {
  const now = Date.now();
  const existing = get('SELECT id FROM agent_sessions WHERE id = ?', [sessionId]);
  if (existing) {
    dbRun('UPDATE agent_sessions SET state_json = ?, updated_at = ? WHERE id = ?',
      [JSON.stringify(state), now, sessionId]);
  } else {
    dbRun('INSERT INTO agent_sessions (id,user_id,state_json,updated_at) VALUES (?,?,?,?)',
      [sessionId, userId, JSON.stringify(state), now]);
  }
}

app.post('/api/chat', requireAuth, wrap(async (req, res) => {
  const { message, sessionId } = req.body || {};
  if (!message || !String(message).trim()) return res.status(400).json({ error: 'message_required' });

  const sid = sessionId || crypto.randomUUID();
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const emit = (ev) => {
    try { res.write(`data: ${JSON.stringify(ev)}\n\n`); } catch { /* client gone */ }
  };

  emit({ type: 'session', sessionId: sid });

  const session = loadSession(req.user.id, sid);
  const token = bearerFrom(req);
  const baseUrl = process.env.PUBLIC_BASE_URL || `http://127.0.0.1:${PORT}`;

  let tools = directTools(req.user);
  try {
    tools = await mcpTools({ baseUrl, token });
    emit({ type: 'status', text: 'Connected to the Twiggy MCP server' });
  } catch (err) {
    emit({ type: 'status', text: `MCP client unavailable (${err.message}); using in-process tools`, error: true });
  }

  try {
    const result = await runAgent({ user: req.user, text: String(message), session, tools, emit });
    saveSession(req.user.id, sid, result.session);
    const cart = await safeCart(tools, req.user);
    emit({
      type: 'done',
      reply: result.reply,
      sessionId: sid,
      toolCalls: result.toolCalls,
      cart,
      order: result.order || null,
    });
  } catch (err) {
    emit({ type: 'error', message: err.message });
    emit({ type: 'done', reply: 'Something went wrong on my side. Please try again.', sessionId: sid });
  } finally {
    try { await tools.close?.(); } catch { /* ignore */ }
    res.end();
  }
}));

async function safeCart(tools, user) {
  try {
    return await tools.call('view_cart', {});
  } catch {
    try { return viewCart(user); } catch { return null; }
  }
}

/* ----------------------------------- MCP ----------------------------------- */

/**
 * Stateless Streamable HTTP. A fresh McpServer is built per request and bound to the user
 * resolved from the bearer token, so one client can never see another user's cart.
 */
app.post('/mcp', wrap(async (req, res) => {
  const auth = authenticate(bearerFrom(req));
  if (!auth) {
    res.status(401).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Unauthorized: send Authorization: Bearer <token>. Get one at POST /api/eval/token.' },
      id: null,
    });
    return;
  }

  const server = buildMcpServer(auth.user);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}));

app.get('/mcp', wrap(async (req, res) => {
  const auth = authenticate(bearerFrom(req));
  if (!auth) return res.status(401).json({ error: 'unauthorized' });
  // Stateless server: no server-initiated stream to offer.
  res.setHeader('Allow', 'POST, DELETE');
  res.status(405).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'This server is stateless; use POST /mcp for JSON-RPC.' },
    id: null,
  });
}));

app.delete('/mcp', wrap(async (req, res) => {
  const auth = authenticate(bearerFrom(req));
  if (!auth) return res.status(401).json({ error: 'unauthorized' });
  res.status(204).end();
}));

/* ----------------------------------- dev ----------------------------------- */

if (process.env.ALLOW_DEV_ENDPOINTS !== '0') {
  app.post('/api/dev/advance', requireAuth, wrap(async (req, res) => {
    const { order_id, minutes } = req.body || {};
    const row = get('SELECT * FROM orders WHERE id = ? AND user_id = ?', [order_id, req.user.id]);
    if (!row) return res.status(404).json({ error: 'order_not_found' });
    const backdate = Math.max(1, Number(minutes) || 5);
    dbRun('UPDATE orders SET placed_at = placed_at - ? WHERE id = ?', [backdate * 60000, order_id]);
    tickSimulator();
    res.json(trackOrder(req.user, { order_id }));
  }));

  app.post('/api/dev/reset-cart', requireAuth, wrap(async (req, res) => {
    res.json(clearCart(req.user));
  }));
}

/* --------------------------------- static --------------------------------- */

app.use(express.static(PUBLIC_DIR, { extensions: ['html'] }));
app.get('*', (req, res) => {
  if (req.path.startsWith('/api') || req.path === '/mcp') {
    return res.status(404).json({ error: 'not_found', path: req.path });
  }
  return res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.use((err, req, res, next) => {
  console.error('unhandled', err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'internal_error', message: err.message });
});

/* --------------------------------- startup --------------------------------- */

export async function start() {
  await openDb();
  if ((get('SELECT COUNT(*) c FROM restaurants')?.c ?? 0) === 0) {
    const { seedIfEmpty } = await import('./seed.js');
    await seedIfEmpty();
  }
  const host = process.env.HOST || '0.0.0.0';
  const server = app.listen(PORT, host, () => {
    console.log(`Twiggy Genie listening on ${host}:${PORT}  build=${BUILD_ID}  agent=${llmConfigured() ? 'llm' : 'planner'}`);
  });
  const timer = setInterval(() => {
    try { tickSimulator(); } catch (err) { console.error('simulator', err.message); }
  }, 5000);
  timer.unref?.();

  const shutdown = () => { flush(); server.close(() => process.exit(0)); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  start().catch((err) => {
    console.error('failed to start:', err);
    process.exit(1);
  });
}

export { app };
