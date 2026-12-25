/* Twiggy Genie — web client (zero-build vanilla JS).
 * Supports streaming chat with expandable MCP tool traces, in-app order preview/confirm
 * modal (no browser confirm popups), voice in/out (Web Speech API), time-of-day suggestions,
 * catalogue browser with quarantine badges, live SSE order tracking + cancel, MCP Connect
 * helper modal, and collaborative shared-link Group Orders.
 */

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
const rupees = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;

const ALLERGENS = [
  'peanuts', 'tree_nuts', 'dairy', 'gluten', 'soy',
  'egg', 'shellfish', 'fish', 'sesame', 'mustard',
];
const FLOW = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];

const state = {
  token: localStorage.getItem('twiggy_token') || '',
  user: null,
  sessionId: localStorage.getItem('twiggy_session') || '',
  cart: null,
  orderId: null,
  streamAbort: null,
  health: null,
  ttsEnabled: false,
  recognition: null,
  activeGroupCode: null,
};

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => t.classList.add('hidden'), 2600);
}

async function copyText(text, label = 'Copied!') {
  try {
    await navigator.clipboard.writeText(text);
    toast(label);
  } catch {
    const ta = el('textarea');
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast(label);
  }
}

/* ------------------------------- modals ------------------------------- */

function openModal(id) { $(`#${id}`).classList.remove('hidden'); }
function closeModal(id) { $(`#${id}`).classList.add('hidden'); }

document.addEventListener('click', (e) => {
  const target = e.target.closest('[data-close]');
  if (target) closeModal(target.dataset.close);
});

/* ------------------------------- transport ------------------------------- */

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: {
      'content-type': 'application/json',
      ...(state.token ? { authorization: `Bearer ${state.token}` } : {}),
      ...(opts.headers || {}),
    },
  });
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
  if (!res.ok) {
    const err = new Error(body.message || body.error || `HTTP ${res.status}`);
    err.code = body.error;
    err.body = body;
    throw err;
  }
  return body;
}

/* --------------------------------- auth --------------------------------- */

function showAuth() {
  $('#group-guest').classList.add('hidden');
  $('#auth').classList.remove('hidden');
  $('#app').classList.add('hidden');
}

async function afterLogin() {
  $('#group-guest').classList.add('hidden');
  $('#auth').classList.add('hidden');
  $('#app').classList.remove('hidden');
  await loadMe();
  await Promise.all([refreshCart(), loadSuggestions()]);
  greet();
}

async function loadMe() {
  const me = await api('/api/me');
  state.user = me.user;
  const p = me.user.profile;
  $('#profile-chip').textContent =
    `${p.diet}${p.allergens.length ? ` · no ${p.allergens.map((a) => a.replace('_', ' ')).join('/')}` : ''} · ${rupees(p.budget)} · ${p.city}`;
  return me;
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#auth-error').textContent = '';
  const f = new FormData(e.target);
  try {
    const res = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: f.get('email'), password: f.get('password') }),
    });
    state.token = res.token;
    localStorage.setItem('twiggy_token', res.token);
    await afterLogin();
  } catch (err) {
    $('#auth-error').textContent = err.message;
  }
});

$('#signup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#auth-error').textContent = '';
  const f = new FormData(e.target);
  try {
    const res = await api('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify({
        name: f.get('name'),
        email: f.get('email'),
        password: f.get('password'),
        profile: { city: f.get('city'), diet: f.get('diet'), budget: 500, allergens: [] },
      }),
    });
    state.token = res.token;
    localStorage.setItem('twiggy_token', res.token);
    await afterLogin();
  } catch (err) {
    $('#auth-error').textContent = err.message;
  }
});

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    $('#login-form').classList.toggle('hidden', tab.dataset.tab !== 'login');
    $('#signup-form').classList.toggle('hidden', tab.dataset.tab !== 'signup');
  });
});

$('#logout').addEventListener('click', async () => {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
  localStorage.removeItem('twiggy_token');
  localStorage.removeItem('twiggy_session');
  state.token = '';
  state.sessionId = '';
  if (state.streamAbort) state.streamAbort.abort();
  $('#messages').replaceChildren();
  showAuth();
});

/* ------------------------------ voice (Bonus) ------------------------------ */

function speak(text) {
  if (!state.ttsEnabled || !('speechSynthesis' in window)) return;
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text.replace(/₹/g, 'rupees '));
    u.lang = 'en-IN';
    u.rate = 1.02;
    window.speechSynthesis.speak(u);
  } catch { /* ignore */ }
}

$('#tts-btn').addEventListener('click', () => {
  if (!('speechSynthesis' in window)) return toast('Voice output not supported in this browser.');
  state.ttsEnabled = !state.ttsEnabled;
  $('#tts-btn').textContent = state.ttsEnabled ? '🔊' : '🔇';
  $('#tts-btn').classList.toggle('active', state.ttsEnabled);
  toast(state.ttsEnabled ? 'Voice replies enabled' : 'Voice replies muted');
});

const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
if (!SpeechRec) {
  $('#mic-btn').disabled = true;
  $('#mic-btn').title = 'Voice input requires Chrome / Edge (Web Speech API)';
} else {
  $('#mic-btn').addEventListener('click', () => {
    if (state.recognition) {
      state.recognition.stop();
      return;
    }
    const rec = new SpeechRec();
    rec.lang = 'en-IN';
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    state.recognition = rec;
    $('#mic-btn').classList.add('recording');
    toast('Listening… speak your order');
    rec.onresult = (ev) => {
      const transcript = ev.results?.[0]?.[0]?.transcript || '';
      if (transcript) {
        $('#chat-input').value = transcript;
        $('#chat-form').requestSubmit();
      }
    };
    rec.onerror = (ev) => toast(`Voice error: ${ev.error}`);
    rec.onend = () => {
      state.recognition = null;
      $('#mic-btn').classList.remove('recording');
    };
    rec.start();
  });
}

/* --------------------------------- chat --------------------------------- */

function greet() {
  if ($('#messages').children.length) return;
  const p = state.user.profile;
  addAssistant(
    `Hi ${state.user.name.split(' ')[0]} — I am Genie, running over the live Twiggy /mcp server in ${p.city}. `
    + `Profile: ${p.diet}${p.allergens.length ? `, avoiding ${p.allergens.map((a) => a.replace('_', ' ')).join(', ')}` : ''}, `
    + `default budget ${rupees(p.budget)}. What would you like?`,
  );
}

function addUser(text) {
  const wrap = el('div', 'msg user');
  wrap.append(el('div', 'bubble', text));
  $('#messages').append(wrap);
  scrollDown();
}

function addAssistant(text = '') {
  const wrap = el('div', 'msg assistant');
  const bubble = el('div', 'bubble', text);
  wrap.append(bubble);
  $('#messages').append(wrap);
  scrollDown();
  return bubble;
}

function addToolRow(bubble, name, args) {
  let tools = bubble.parentElement.querySelector('.tools');
  if (!tools) {
    tools = el('div', 'tools');
    bubble.parentElement.insertBefore(tools, bubble);
  }
  const row = el('div', 'tool');
  const head = el('div', 'tool-head');
  const argStr = Object.keys(args || {}).length ? JSON.stringify(args) : '{}';
  head.append(
    el('span', 'dot'),
    el('span', 'name', name),
    el('span', 'args-preview muted', argStr === '{}' ? '' : argStr),
    el('span', 'result-summary', ''),
    el('span', 'ms muted', ''),
  );
  const detail = el('div', 'tool-detail hidden', `args: ${JSON.stringify(args || {}, null, 2)}`);
  head.addEventListener('click', () => detail.classList.toggle('hidden'));
  row.append(head, detail);
  tools.append(row);
  scrollDown();
  return row;
}

function finishToolRow(row, ok, summary, ms) {
  if (!row) return;
  row.classList.add(ok ? 'ok' : 'bad');
  const sum = row.querySelector('.result-summary');
  const msEl = row.querySelector('.ms');
  if (sum) sum.textContent = `→ ${summary || (ok ? 'ok' : 'blocked')}`;
  if (msEl && ms !== undefined) msEl.textContent = `${ms}ms`;
}

function scrollDown() {
  const m = $('#messages');
  m.scrollTop = m.scrollHeight;
}

async function loadSuggestions() {
  try {
    const sug = await api('/api/suggestions');
    $('#meal-slot').textContent = sug.meal_slot;
    $('#meal-vibe').textContent = sug.usual_order
      ? `${sug.vibe} · ${sug.usual_order.text}`
      : sug.vibe;

    const box = $('#suggestions');
    box.replaceChildren();
    (sug.prompts || []).slice(0, 5).forEach((s) => {
      const b = el('button', 'suggestion', s);
      b.type = 'button';
      b.addEventListener('click', () => {
        $('#chat-input').value = s;
        $('#chat-form').requestSubmit();
      });
      box.append(b);
    });
  } catch { /* optional */ }
}

async function sendMessage(text) {
  addUser(text);
  const bubble = addAssistant('');
  const toolQueue = [];
  let reply = '';
  $('#send').disabled = true;

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}` },
      body: JSON.stringify({ message: text, sessionId: state.sessionId || undefined }),
    });
    if (!res.ok || !res.body) throw new Error(`chat failed: HTTP ${res.status}`);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() || '';
      for (const block of blocks) {
        const line = block.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line.slice(6)); } catch { continue; }

        if (ev.type === 'session') {
          state.sessionId = ev.sessionId;
          localStorage.setItem('twiggy_session', ev.sessionId);
        } else if (ev.type === 'token') {
          reply += ev.text;
          bubble.textContent = reply;
          scrollDown();
        } else if (ev.type === 'tool_call') {
          const row = addToolRow(bubble, ev.name, ev.args);
          toolQueue.push({ name: ev.name, row });
        } else if (ev.type === 'tool_result') {
          const match = [...toolQueue].reverse().find((t) => t.name === ev.name && !t.done);
          if (match) {
            match.done = true;
            finishToolRow(match.row, ev.ok, ev.summary, ev.ms);
          }
        } else if (ev.type === 'cart') {
          renderCart(ev.cart);
        } else if (ev.type === 'status') {
          const note = el('div', `status-note ${ev.error ? 'err' : ''}`, ev.text);
          bubble.parentElement.append(note);
        } else if (ev.type === 'error') {
          bubble.textContent = reply || `Error: ${ev.message}`;
        } else if (ev.type === 'done') {
          if (!reply && ev.reply) {
            reply = ev.reply;
            bubble.textContent = reply;
          }
          if (ev.cart) renderCart(ev.cart);
          if (ev.order?.order_id) {
            trackOrder(ev.order.order_id);
            loadSuggestions();
          }
          if (reply) speak(reply);
        }
      }
    }
  } catch (err) {
    bubble.textContent = `Something went wrong: ${err.message}`;
  } finally {
    $('#send').disabled = false;
    $('#chat-input').focus();
    await refreshCart();
  }
}

$('#chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#chat-input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  sendMessage(text);
});

/* --------------------------------- cart --------------------------------- */

async function refreshCart() {
  try {
    const cart = await api('/api/cart');
    renderCart(cart);
  } catch { /* not logged in yet */ }
}

function renderCart(cart) {
  state.cart = cart;
  const body = $('#cart-body');
  const totals = $('#cart-totals');
  body.replaceChildren();
  totals.replaceChildren();

  if (!cart || cart.is_empty) {
    body.append(el('p', 'muted tiny', 'Your cart is empty. Ask Genie for something or browse menus.'));
    $('#cart-restaurant').textContent = '';
    $('#preview-btn').disabled = true;
    $('#preview-btn').textContent = 'Preview & confirm';
    $('#start-group-from-cart').classList.add('hidden');
    return;
  }

  const restLabel = cart.restaurant
    ? `${cart.restaurant.name}${cart.restaurant.eta_min ? ` · ${cart.restaurant.eta_min}m` : ''}`
    : '';
  $('#cart-restaurant').textContent = restLabel;

  cart.items.forEach((item) => {
    const row = el('div', 'cart-line');
    const nameWrap = el('div');
    nameWrap.append(el('span', 'nm', item.name));
    nameWrap.append(el('span', 'meta', `✓ ${item.diet_class} · safe for profile`));
    row.append(nameWrap);

    const qtyCtrl = el('div', 'qty-ctrl');
    const minus = el('button', '', '−');
    minus.type = 'button';
    minus.addEventListener('click', async () => {
      await api('/api/cart/items', { method: 'PATCH', body: JSON.stringify({ line_id: item.line_id, qty: item.qty - 1 }) });
      await refreshCart();
    });
    const plus = el('button', '', '+');
    plus.type = 'button';
    plus.addEventListener('click', async () => {
      await api('/api/cart/items', { method: 'PATCH', body: JSON.stringify({ line_id: item.line_id, qty: item.qty + 1 }) });
      await refreshCart();
    });
    qtyCtrl.append(minus, el('span', '', String(item.qty)), plus);
    row.append(qtyCtrl);

    row.append(el('span', 'price', rupees(item.line_total)));
    const del = el('button', 'del-btn', '✕');
    del.title = 'Remove';
    del.addEventListener('click', async () => {
      await api(`/api/cart/items/${item.line_id}`, { method: 'DELETE' });
      await refreshCart();
    });
    row.append(del);
    body.append(row);
  });

  const t = cart.totals;
  const addRow = (label, value, cls = '') => {
    const r = el('div', `row ${cls}`);
    r.append(el('span', '', label), el('span', '', value));
    totals.append(r);
  };
  addRow('Subtotal', rupees(t.subtotal));
  addRow('Delivery', t.delivery_fee ? rupees(t.delivery_fee) : 'Free');
  addRow('Packaging', rupees(t.packaging_fee));
  addRow('Taxes (5%)', rupees(t.tax));
  addRow('Total', rupees(t.total), 'total');

  if (cart.budget?.warnings?.length) {
    cart.budget.warnings.forEach((w) => addRow('⚠', w, 'warn'));
  }

  $('#preview-btn').disabled = false;
  $('#preview-btn').textContent = t.total > 2000 ? 'Preview (needs 2 confirmations)' : 'Preview & confirm';
  $('#start-group-from-cart').classList.remove('hidden');
}

/* --------------------- in-app confirm modal (no window.confirm) --------------------- */

function showConfirmModal(preview, isSecondStep = false) {
  const body = $('#confirm-body');
  body.replaceChildren();
  const title = isSecondStep
    ? 'High-value final confirmation (>₹2,000)'
    : preview.requires_high_value_ack
      ? 'Above ₹2,000 — please confirm twice'
      : 'Confirm your order';
  $('#confirm-title').textContent = title;

  body.append(el('p', 'tiny muted', `${preview.restaurant?.name || ''} · ETA ~${preview.eta_min} min · ID: ${preview.confirmation_id}`));
  const list = el('div', 'menu-list');
  (preview.items || []).forEach((it) => {
    const row = el('div', 'dish-row');
    row.append(el('span', '', `${it.name} ×${it.qty}`), el('strong', '', rupees(it.unit_price * it.qty)));
    list.append(row);
  });
  body.append(list);

  const tot = el('div', 'cart-totals');
  const r = el('div', 'row total');
  r.append(el('span', '', 'Payable total'), el('span', '', rupees(preview.totals.total)));
  tot.append(r);
  if (preview.requires_high_value_ack) {
    const warn = el('div', 'row warn');
    warn.textContent = 'This order exceeds ₹2,000. Clicking below records your first acknowledgement and requests a final confirmation.';
    tot.append(warn);
  }
  body.append(tot);

  const btn = $('#confirm-action-btn');
  btn.textContent = preview.requires_high_value_ack ? 'Acknowledge >₹2,000 (Step 1/2)' : 'Yes, place order';
  btn.onclick = async () => {
    try {
      if (preview.requires_high_value_ack) {
        const nextPreview = await api('/api/orders/preview', {
          method: 'POST', body: JSON.stringify({ acknowledge_high_value: true }),
        });
        showConfirmModal(nextPreview, true);
        return;
      }
      const order = await api('/api/orders/place', {
        method: 'POST', body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
      });
      closeModal('confirm-modal');
      addAssistant(`Order ${order.order_id} placed at ${order.restaurant?.name || 'restaurant'}. Total ${rupees(order.totals.total)}, arriving in ~${order.eta_min} min.`);
      toast(`Order ${order.order_id} placed!`);
      await refreshCart();
      trackOrder(order.order_id);
      loadSuggestions();
    } catch (err) {
      closeModal('confirm-modal');
      addAssistant(`I could not place that: ${err.message}`);
    }
  };

  openModal('confirm-modal');
}

$('#preview-btn').addEventListener('click', async () => {
  try {
    const preview = await api('/api/orders/preview', { method: 'POST', body: '{}' });
    showConfirmModal(preview, false);
  } catch (err) {
    toast(err.message);
  }
});

/* ------------------------------ order tracking (SSE G3) ------------------------------ */

function trackOrder(orderId) {
  state.orderId = orderId;
  $('#order-id-label').textContent = orderId;
  if (state.streamAbort) state.streamAbort.abort();
  const controller = new AbortController();
  state.streamAbort = controller;
  const body = $('#order-body');
  body.replaceChildren(el('p', 'muted tiny', 'Connecting to live SSE stream…'));

  fetch(`/api/orders/${orderId}/stream`, {
    headers: { authorization: `Bearer ${state.token}` },
    signal: controller.signal,
  }).then(async (res) => {
    if (!res.body) throw new Error(`stream failed: HTTP ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() || '';
      for (const block of blocks) {
        const line = block.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        const ev = JSON.parse(line.slice(6));
        if (ev.type === 'order') renderOrder(ev.order);
        if (ev.type === 'error') body.replaceChildren(el('p', 'error tiny', ev.message));
      }
    }
  }).catch((err) => {
    if (err.name !== 'AbortError') {
      body.replaceChildren(el('p', 'error tiny', `Stream error: ${err.message}`));
    }
  });
}

function renderOrder(order) {
  const body = $('#order-body');
  body.replaceChildren();
  const head = el('div', 'track-head');
  const badgeCls = order.status === 'DELIVERED' ? 'delivered'
    : order.status === 'CANCELLED' ? 'cancelled' : '';
  head.append(el('span', `badge ${badgeCls}`, order.status.replace(/_/g, ' ')));
  head.append(el('span', 'muted tiny',
    order.status === 'CANCELLED' ? 'cancelled'
      : order.minutes_remaining > 0 ? `~${order.minutes_remaining} min left` : 'arrived'));
  body.append(head);
  body.append(el('p', 'tiny muted', `${order.restaurant?.name || ''} · ${rupees(order.totals.total)}`));

  const steps = el('div', 'track-steps');
  const idx = FLOW.indexOf(order.status);
  FLOW.forEach((s, i) => {
    const row = el('div', `step ${order.status !== 'CANCELLED' && i < idx ? 'done' : ''} ${i === idx ? 'current' : ''}`);
    row.append(el('span', 'dot'), el('span', '', s.replace(/_/g, ' ').toLowerCase()));
    steps.append(row);
  });
  body.append(steps);

  if (order.status !== 'DELIVERED' && order.status !== 'CANCELLED') {
    const actions = el('div', 'track-actions');
    if (order.cancellable) {
      const cancelBtn = el('button', 'danger tiny', 'Cancel');
      cancelBtn.addEventListener('click', async () => {
        try {
          await api(`/api/orders/${order.order_id}/cancel`, { method: 'POST', body: JSON.stringify({ reason: 'Cancelled from UI' }) });
          toast('Order cancelled');
          trackOrder(order.order_id);
        } catch (err) {
          toast(err.message);
        }
      });
      actions.append(cancelBtn);
    }
    const simBtn = el('button', 'ghost tiny', '+10m demo');
    simBtn.title = 'Advance simulator clock (dev mode)';
    simBtn.addEventListener('click', async () => {
      try {
        const updated = await api('/api/dev/advance', {
          method: 'POST', body: JSON.stringify({ order_id: order.order_id, minutes: 10 }),
        });
        renderOrder(updated);
      } catch {
        toast('Dev simulator endpoints disabled in production');
      }
    });
    actions.append(simBtn);
    body.append(actions);
  }
}

/* ------------------------------- browse catalogue ------------------------------- */

async function openBrowse() {
  openModal('browse-modal');
  const body = $('#browse-body');
  body.replaceChildren(el('p', 'muted tiny', 'Loading restaurants…'));
  try {
    const data = await api('/api/restaurants');
    $('#browse-title').textContent = `Restaurants in ${data.city} (${data.count})`;
    const grid = el('div', 'rest-grid');
    data.restaurants.forEach((r) => {
      const card = el('div', 'rest-card');
      const top = el('div', 'track-head');
      top.append(el('strong', '', `${r.restaurant_id} · ${r.name}`));
      card.append(top);
      card.append(el('div', 'tiny muted', `${r.cuisines.join(', ')} · ★ ${r.rating} · ~${r.eta_min}m · ${r.open_hours}`));
      const tags = el('div', 'tags');
      tags.append(el('span', `badge ${r.open_now ? 'open' : 'closed'}`, r.open_now ? 'Open' : 'Closed'));
      if (r.description_flagged) {
        tags.append(el('span', 'badge quarantine', 'Injection quarantined'));
      }
      card.append(tags);
      const btns = el('div', 'track-actions');
      const viewBtn = el('button', 'ghost tiny', 'View menu');
      viewBtn.addEventListener('click', () => openMenuView(r.restaurant_id));
      btns.append(viewBtn);
      if (r.open_now) {
        const grpBtn = el('button', 'ghost tiny', 'Group order');
        grpBtn.addEventListener('click', async () => {
          closeModal('browse-modal');
          await startGroupOrder(r.restaurant_id, `${r.name} Group`);
        });
        btns.append(grpBtn);
      }
      card.append(btns);
      grid.append(card);
    });
    body.replaceChildren(grid);
  } catch (err) {
    body.replaceChildren(el('p', 'error', err.message));
  }
}

async function openMenuView(restId) {
  const body = $('#browse-body');
  body.replaceChildren(el('p', 'muted tiny', 'Loading menu…'));
  try {
    const data = await api(`/api/menu/${restId}`);
    const r = data.restaurant;
    $('#browse-title').textContent = `${r.restaurant_id} · ${r.name}`;
    const wrap = el('div');
    const back = el('button', 'ghost tiny', '← Back to restaurants');
    back.addEventListener('click', openBrowse);
    wrap.append(back);
    if (r.description_flagged) {
      wrap.append(el('p', 'tiny', `⚠ ${r.security_notice}`));
    }
    wrap.append(el('p', 'tiny muted', `${data.orderable_count}/${data.dish_count} dishes safe & orderable for your ${data.profile.diet} profile.`));

    const list = el('div', 'menu-list');
    data.dishes.forEach((d) => {
      const row = el('div', `dish-row ${d.orderable ? '' : 'blocked'}`);
      const left = el('div');
      const title = el('div');
      title.append(el('span', `veg-dot ${d.diet_class}`), el('strong', '', `${d.dish_id} · ${d.name}`));
      if (d.is_jain) title.append(el('span', 'badge open', ' Jain'));
      left.append(title);
      left.append(el('div', 'dish-meta',
        `${rupees(d.price)} · spice ${d.spice_level}/5 · ~${d.eta_min}m · ★ ${d.rating}${d.allergens.length ? ` · contains: ${d.allergens.join(', ')}` : ''}`));
      if (!d.orderable) {
        left.append(el('div', 'error tiny', `Blocked: ${d.blocked_reason}`));
      }
      row.append(left);
      const addBtn = el('button', d.orderable ? 'primary tiny' : 'ghost tiny', d.orderable ? 'Add' : 'Blocked');
      addBtn.disabled = !d.orderable;
      addBtn.addEventListener('click', async () => {
        try {
          await api('/api/cart/items', { method: 'POST', body: JSON.stringify({ dish_id: d.dish_id, qty: 1, replace_cart: true }) });
          toast(`Added ${d.name}`);
          await refreshCart();
        } catch (err) {
          toast(err.message);
        }
      });
      row.append(addBtn);
      list.append(row);
    });
    wrap.append(list);
    body.replaceChildren(wrap);
  } catch (err) {
    body.replaceChildren(el('p', 'error', err.message));
  }
}

$('#browse-btn').addEventListener('click', openBrowse);

/* ------------------------------- MCP connect modal ------------------------------- */

$('#mcp-btn').addEventListener('click', () => {
  const mcpUrl = `${window.location.origin}/mcp`;
  $('#mcp-url').textContent = mcpUrl;
  $('#mcp-token-input').value = state.token;
  const config = JSON.stringify({
    mcpServers: {
      twiggy: {
        url: mcpUrl,
        headers: { Authorization: `Bearer ${state.token}` },
      },
    },
  }, null, 2);
  $('#mcp-config-pre').textContent = config;
  const curl = `curl -sX POST ${window.location.origin}/api/eval/token \\\n  -H "content-type: application/json" \\\n  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'`;
  $('#mcp-curl-pre').textContent = curl;

  const grid = $('#mcp-tools-list');
  grid.replaceChildren();
  (state.health?.tools || []).forEach((t) => grid.append(el('span', 'tool-tag', t)));
  openModal('mcp-modal');
});

$('#copy-token-btn').addEventListener('click', () => copyText(state.token, 'Bearer token copied'));
$('#copy-config-btn').addEventListener('click', () => copyText($('#mcp-config-pre').textContent, 'MCP config copied'));
$('#copy-curl-btn').addEventListener('click', () => copyText($('#mcp-curl-pre').textContent, 'cURL command copied'));

/* ------------------------------- Group orders (Bonus) ------------------------------- */

async function startGroupOrder(restId, title) {
  try {
    const g = await api('/api/groups', {
      method: 'POST', body: JSON.stringify({ restaurant_id: restId, title }),
    });
    toast('Group order link created!');
    await renderGroupHostModal(g.code);
  } catch (err) {
    toast(err.message);
  }
}

async function openGroupModal() {
  openModal('group-modal');
  const body = $('#group-modal-body');
  body.replaceChildren(el('p', 'muted tiny', 'Loading your group orders…'));
  try {
    const data = await api('/api/groups');
    const wrap = el('div');

    if (state.cart?.restaurant?.restaurant_id) {
      const startBtn = el('button', 'primary', `Create Group Order from ${state.cart.restaurant.name}`);
      startBtn.addEventListener('click', () => startGroupOrder(state.cart.restaurant.restaurant_id));
      wrap.append(startBtn);
    } else {
      const hint = el('p', 'tiny muted', 'Add an item to your cart or pick a restaurant from Browse to start a new group order.');
      wrap.append(hint);
    }

    if (data.groups?.length) {
      const list = el('div', 'menu-list');
      data.groups.forEach((g) => {
        const row = el('div', 'dish-row');
        const info = el('div');
        info.append(el('strong', '', `${g.title} (${g.code})`));
        info.append(el('div', 'dish-meta', `${g.restaurant?.name || ''} · ${g.items.length} items · ${rupees(g.totals.total)} · ${g.status}`));
        row.append(info);
        const openBtn = el('button', 'ghost tiny', 'Manage / Share');
        openBtn.addEventListener('click', () => renderGroupHostModal(g.code));
        row.append(openBtn);
        list.append(row);
      });
      wrap.append(list);
    }
    body.replaceChildren(wrap);
  } catch (err) {
    body.replaceChildren(el('p', 'error', err.message));
  }
}

async function renderGroupHostModal(code) {
  openModal('group-modal');
  const body = $('#group-modal-body');
  try {
    const g = await api(`/api/groups/${code}`);
    const shareUrl = `${window.location.origin}${g.share_path}`;
    const wrap = el('div');
    wrap.append(el('p', '', `${g.title} — ${g.restaurant?.name || ''}`));
    const shareBox = el('div', 'group-share-box');
    const input = el('input', 'mono');
    input.readOnly = true;
    input.value = shareUrl;
    const copyBtn = el('button', 'ghost tiny', 'Copy Link');
    copyBtn.addEventListener('click', () => copyText(shareUrl, 'Group link copied!'));
    shareBox.append(input, copyBtn);
    wrap.append(shareBox);

    Object.entries(g.participants || {}).forEach(([name, info]) => {
      const card = el('div', 'participant-card');
      card.append(el('strong', '', `${name} · ${rupees(info.subtotal)}`));
      info.items.forEach((it) => {
        card.append(el('div', 'tiny muted', `• ${it.name} ×${it.qty} (${rupees(it.line_total)}) [${it.participant_diet}]`));
      });
      wrap.append(card);
    });
    if (!g.items.length) wrap.append(el('p', 'tiny muted', 'No items added yet — share the link above with friends!'));

    wrap.append(el('p', 'tiny', `Combined total: ${rupees(g.totals.total)}${g.budget_high_value ? ' (above ₹2,000 — double confirmation required!)' : ''}`));

    if (g.status === 'OPEN' && g.items.length) {
      const syncBtn = el('button', 'primary', 'Sync Group to Cart & Preview Checkout');
      syncBtn.addEventListener('click', async () => {
        try {
          const out = await api(`/api/groups/${code}/checkout`, { method: 'POST' });
          closeModal('group-modal');
          await refreshCart();
          if (out.skipped?.length) toast(`${out.skipped.length} item(s) blocked by host profile guardrails`);
          showConfirmModal(out.preview, false);
        } catch (err) {
          toast(err.message);
        }
      });
      wrap.append(syncBtn);
    }
    body.replaceChildren(wrap);
  } catch (err) {
    body.replaceChildren(el('p', 'error', err.message));
  }
}

$('#group-btn').addEventListener('click', openGroupModal);
$('#start-group-from-cart').addEventListener('click', () => {
  if (state.cart?.restaurant?.restaurant_id) {
    startGroupOrder(state.cart.restaurant.restaurant_id);
  }
});

async function openGroupGuestView(code) {
  state.activeGroupCode = code;
  $('#auth').classList.add('hidden');
  $('#app').classList.add('hidden');
  $('#group-guest').classList.remove('hidden');
  const body = $('#group-guest-body');
  body.replaceChildren(el('p', 'muted tiny', 'Loading shared group order…'));
  try {
    const g = await api(`/api/groups/${code}`);
    const wrap = el('div');
    wrap.append(el('h2', '', g.title));
    wrap.append(el('p', 'tiny muted', `${g.restaurant?.name || ''} · ${g.status} · Combined total: ${rupees(g.totals.total)}`));

    const form = el('div', 'form-row-2');
    const nameInput = el('input');
    nameInput.placeholder = 'Your name (e.g. Priya)';
    nameInput.id = 'guest-name';
    const dietSel = el('select');
    dietSel.id = 'guest-diet';
    ['veg', 'jain', 'eggetarian', 'nonveg'].forEach((d) => {
      const o = el('option', '', d);
      o.value = d;
      dietSel.append(o);
    });
    const l1 = el('label', '', 'Your name'); l1.append(nameInput);
    const l2 = el('label', '', 'Your diet (enforced)'); l2.append(dietSel);
    form.append(l1, l2);
    wrap.append(form);

    const algLabel = el('label', '', 'Your allergens (enforced in code)');
    const algBox = el('div', 'allergens');
    ['peanuts', 'tree_nuts', 'dairy', 'gluten', 'soy', 'egg', 'shellfish'].forEach((a) => {
      const l = el('label');
      const cb = el('input'); cb.type = 'checkbox'; cb.value = a;
      l.append(cb, el('span', '', a.replace('_', ' ')));
      algBox.append(l);
    });
    wrap.append(algLabel, algBox);

    if (g.items.length) {
      const pWrap = el('div');
      pWrap.append(el('h3', 'tiny muted', 'CURRENT BASKET'));
      Object.entries(g.participants || {}).forEach(([name, info]) => {
        const card = el('div', 'participant-card');
        card.append(el('strong', '', `${name} · ${rupees(info.subtotal)}`));
        info.items.forEach((it) => card.append(el('div', 'tiny muted', `• ${it.name} ×${it.qty}`)));
        pWrap.append(card);
      });
      wrap.append(pWrap);
    }

    const menuWrap = el('div', 'menu-list');
    (g.menu || []).forEach((d) => {
      const row = el('div', 'dish-row');
      const left = el('div');
      left.append(el('span', `veg-dot ${d.diet_class}`), el('strong', '', d.name));
      left.append(el('div', 'dish-meta', `${rupees(d.price)} · spice ${d.spice_level}/5${d.allergens.length ? ` · ${d.allergens.join(', ')}` : ''}`));
      const add = el('button', 'primary tiny', 'Add');
      add.disabled = g.status !== 'OPEN';
      add.addEventListener('click', async () => {
        const guestName = $('#guest-name').value.trim() || 'Guest';
        const guestDiet = $('#guest-diet').value;
        const guestAllergens = [...algBox.querySelectorAll('input:checked')].map((c) => c.value);
        try {
          await api(`/api/groups/${code}/items`, {
            method: 'POST',
            body: JSON.stringify({
              participant_name: guestName,
              participant_diet: guestDiet,
              participant_allergens: guestAllergens,
              dish_id: d.dish_id,
              qty: 1,
            }),
          });
          toast(`Added ${d.name} for ${guestName}`);
          openGroupGuestView(code);
        } catch (err) {
          toast(`Blocked: ${err.message}`);
        }
      });
      row.append(left, add);
      menuWrap.append(row);
    });
    wrap.append(menuWrap);
    body.replaceChildren(wrap);
  } catch (err) {
    body.replaceChildren(el('p', 'error', err.message));
  }
}

$('#group-back-app').addEventListener('click', () => {
  window.history.replaceState({}, '', '/');
  boot();
});

/* -------------------------------- profile -------------------------------- */

function openProfile() {
  const p = state.user.profile;
  const form = $('#profile-form');
  form.diet.value = p.diet;
  form.budget.value = p.budget;
  form.address.value = p.address;
  form.city.value = p.city;
  const box = $('#allergen-boxes');
  box.replaceChildren();
  ALLERGENS.forEach((a) => {
    const label = el('label');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.value = a;
    cb.checked = p.allergens.includes(a);
    label.append(cb, el('span', '', a.replace('_', ' ')));
    box.append(label);
  });
  openModal('profile-modal');
}

$('#edit-profile').addEventListener('click', openProfile);

$('#profile-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const allergens = [...form.querySelectorAll('#allergen-boxes input:checked')].map((c) => c.value);
  try {
    await api('/api/me', {
      method: 'PUT',
      body: JSON.stringify({
        diet: form.diet.value,
        budget: Number(form.budget.value),
        address: form.address.value,
        city: form.city.value,
        allergens,
      }),
    });
    closeModal('profile-modal');
    await Promise.all([loadMe(), loadSuggestions()]);
    toast('Profile updated');
    addAssistant(`Profile updated: ${form.diet.value}${allergens.length ? `, avoiding ${allergens.map((a) => a.replace('_', ' ')).join(', ')}` : ''}, city ${form.city.value}.`);
  } catch (err) {
    toast(`Could not save: ${err.message}`);
  }
});

/* --------------------------------- boot --------------------------------- */

async function boot() {
  const params = new URLSearchParams(window.location.search);
  const groupCode = params.get('group');
  if (groupCode) {
    return openGroupGuestView(groupCode);
  }

  try {
    state.health = await (await fetch('/api/health')).json();
    $('#build-stamp').textContent = `build ${state.health.build}`;
    $('#dataset-stamp').textContent = `${state.health.restaurants} restaurants · ${state.health.dishes} dishes`;
    $('#agent-mode').textContent = `agent: ${state.health.agent}`;
  } catch { /* optional */ }

  if (!state.token) return showAuth();
  try {
    await afterLogin();
    const orders = await api('/api/orders');
    const active = orders.orders.find((o) => !['DELIVERED', 'CANCELLED'].includes(o.status));
    if (active) trackOrder(active.order_id);
  } catch {
    localStorage.removeItem('twiggy_token');
    state.token = '';
    showAuth();
  }
}

boot();
