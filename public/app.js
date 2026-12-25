const $ = id => document.getElementById(id);
const initialProfile = { city: 'Bengaluru', address: 'Bengaluru city centre', diet: 'veg', budget: 500, allergens: ['peanut'] };
const diets = { veg: 'Vegetarian', jain: 'Jain', eggetarian: 'Eggetarian', nonveg: 'Non-vegetarian' };
const toolLabels = {
  search_restaurants: 'Find matching restaurants',
  get_menu: 'Check the menu',
  add_to_cart: 'Update your cart',
  view_cart: 'Read your cart',
  preview_order: 'Prepare your order preview',
  place_order: 'Run checkout',
  track_order: 'Check order status',
  list_orders: 'Check past orders',
  cancel_order: 'Cancel your order',
};
const stages = [
  ['PLACED', 'Order placed'], ['ACCEPTED', 'Restaurant accepted'], ['PREPARING', 'Preparing your meal'],
  ['OUT_FOR_DELIVERY', 'Out for delivery'], ['DELIVERED', 'Delivered'],
];
const money = value => `₹${Number(value).toLocaleString('en-IN')}`;
let token = sessionStorage.getItem('twiggy-token');
let profile = { ...initialProfile };
let user = null;
let cart = { items: [], revision: 0 };
let orderStream;
let watchedOrder;
let watchedStatus;
let busy = false;
let mode = 'profile';
let coordinates;
let voiceReply = false;
let stopVoiceInput = () => {};

function element(tag, classes, text) {
  const node = document.createElement(tag);
  if (classes) node.className = classes;
  if (text !== undefined) node.textContent = text;
  return node;
}
function button(text, classes, handler) {
  const node = element('button', classes, text);
  node.type = 'button';
  node.addEventListener('click', handler);
  return node;
}
function headers(json) {
  return { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(json ? { 'Content-Type': 'application/json' } : {}) };
}
async function request(path, method = 'GET', data) {
  const response = await fetch(path, { method, headers: headers(data !== undefined), body: data === undefined ? undefined : JSON.stringify(data) });
  if (response.status === 204) return null;
  const result = await response.json();
  if (!response.ok) {
    const firstIssue = result.error?.issues?.[0];
    const error = new Error(firstIssue ? `${firstIssue.path.join(' · ')} — ${firstIssue.message}` : result.error?.message ?? 'Request failed.');
    error.code = result.error?.code;
    throw error;
  }
  return result;
}
async function stream(response, processEvent) {
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.error?.message ?? 'Could not connect.');
  }
  if (!response.body) throw new Error('Streaming is unavailable.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let next;
      while ((next = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, next);
        buffer = buffer.slice(next + 2);
        const type = block.match(/^event: (.+)$/m)?.[1];
        const payload = block.match(/^data: (.+)$/m)?.[1];
        if (type && payload) processEvent(type, JSON.parse(payload));
      }
    }
  } finally {
    reader.releaseLock();
  }
}
function speechSummary(payload) {
  if (!payload.menu?.length) return payload.speech_text ?? payload.message;
  const restaurants = [...new Set(payload.menu.map(dish => dish.restaurant_name).filter(Boolean))];
  const first = payload.menu[0];
  const options = restaurants.length > 1 ? `across ${restaurants.length} restaurants` : `from ${restaurants[0] ?? 'the menu'}`;
  return `I found ${payload.menu.length} matching options ${options}. One option is ${first.name} for ${money(first.price)}, arriving in about ${first.eta_minutes} minutes. The full list is on screen. Which one would you like?`;
}
function stopSpeaking() {
  if (window.speechSynthesis) window.speechSynthesis.cancel();
  $('stop-speaking').hidden = true;
}
function speakReply(payload) {
  if (!window.speechSynthesis) return;
  stopSpeaking();
  const speech = new SpeechSynthesisUtterance(speechSummary(payload));
  const voices = window.speechSynthesis.getVoices();
  speech.voice = voices.find(voice => /^en-IN$/i.test(voice.lang))
    ?? voices.find(voice => /^en-/i.test(voice.lang));
  speech.lang = speech.voice?.lang ?? 'en-IN';
  speech.rate = 0.96;
  speech.onstart = () => { $('stop-speaking').hidden = false; };
  $('stop-speaking').hidden = false;
  speech.onend = () => { $('stop-speaking').hidden = true; };
  speech.onerror = () => { $('stop-speaking').hidden = true; };
  window.speechSynthesis.speak(speech);
}
function scrollLatest() {
  $('scroll').scrollTop = $('scroll').scrollHeight;
}
function setBusy(value) {
  busy = value;
  for (const node of [$('send'), $('review'), $('browse-menu'), $('listen'), $('account'), $('edit-profile'), $('location')]) node.disabled = value;
  document.querySelectorAll('.cart-line button, .preview-actions button, .menu-option').forEach(node => {
    node.disabled = value || (node.dataset.revision !== undefined && Number(node.dataset.revision) !== cart.revision);
  });
}
function setIdentity(identity, newToken) {
  if (newToken) {
    token = newToken;
    sessionStorage.setItem('twiggy-token', token);
  }
  user = identity;
  profile = identity?.profile ?? { ...initialProfile };
  $('city-label').textContent = profile.city;
  $('account').textContent = user?.kind === 'account' ? 'My account' : 'Sign in';
  $('preferences').replaceChildren(
    element('span', '', diets[profile.diet]),
    element('span', '', profile.allergens.length ? `Avoid ${profile.allergens.join(', ').replaceAll('_', ' ')}` : 'No saved allergens'),
    element('span', '', `${money(profile.budget)} budget`),
  );
}
async function ensureSession() {
  if (token) return;
  const result = await request('/api/demo/token', 'POST', { city: profile.city });
  setIdentity(result.user, result.token);
}
function invalidatePreviews() {
  document.querySelectorAll('.preview-actions').forEach(node => node.remove());
}
async function editCart(item, quantity) {
  if (busy) return;
  setBusy(true);
  invalidatePreviews();
  try {
    renderCart(await request('/api/cart/items', 'POST', {
      action: 'set', dish_id: item.id, quantity, expected_revision: cart.revision,
    }));
  } catch (error) {
    const bubble = message('', false).bubble;
    bubble.textContent = error.message;
  } finally {
    setBusy(false);
  }
}
function renderCart(snapshot) {
  cart = snapshot;
  const list = $('cart-content');
  const count = cart.items.reduce((total, item) => total + item.quantity, 0);
  $('cart-count').textContent = `${count} ${count === 1 ? 'item' : 'items'}`;
  $('mobile-count').textContent = count;
  $('cart-summary').hidden = !count;
  list.replaceChildren();
  if (!count) {
    list.className = 'empty-cart';
    const icon = element('span', 'cart-icon', '▱');
    icon.setAttribute('aria-hidden', 'true');
    list.append(icon, element('strong', '', 'Your cart is empty'), element('p', '', 'Ask Genie for a dish to get started.'));
    return;
  }
  list.className = 'cart-content';
  list.append(element('p', 'cart-restaurant', cart.restaurant.name));
  for (const item of cart.items) {
    const line = element('div', 'cart-line');
    const labels = element('div');
    labels.append(element('strong', '', item.name), element('small', '', `${diets[item.veg_type] ?? 'Egg'} · ${money(item.price)} each`));
    const quantity = element('div', 'quantity');
    const less = button('−', '', () => editCart(item, item.quantity - 1));
    const more = button('+', '', () => editCart(item, item.quantity + 1));
    less.setAttribute('aria-label', `Decrease quantity of ${item.name}`);
    more.setAttribute('aria-label', `Increase quantity of ${item.name}`);
    less.disabled = more.disabled = busy;
    quantity.append(less, element('span', '', String(item.quantity)), more);
    line.append(labels, element('span', '', money(item.line_total)), quantity);
    list.append(line);
  }
  $('eta').textContent = `${cart.eta_minutes} min`;
  $('total').textContent = money(cart.total);
}
function message(text, fromUser) {
  const wrapper = element('article', `message ${fromUser ? 'user' : 'assistant'}`);
  wrapper.setAttribute('aria-label', fromUser ? 'You' : 'Genie');
  if (fromUser) wrapper.append(element('p', '', text));
  const body = element('div', 'message-body');
  const bubble = element('p', 'bubble', text);
  const trace = element('details', 'trace');
  trace.hidden = true;
  const heading = element('summary', '', 'Tool activity');
  const traceList = element('ol');
  trace.append(heading, traceList);
  const rows = new Map();
  if (!fromUser) {
    const avatar = element('span', 'genie-avatar', '✦');
    avatar.setAttribute('aria-hidden', 'true');
    body.append(bubble, trace);
    wrapper.append(avatar, body);
  }
  $('messages').append(wrapper);
  scrollLatest();
  return { body, bubble, trace, traceList, heading, rows };
}
function showTrace(target, event) {
  let row = target.rows.get(event.id);
  if (!row) {
    row = element('li');
    target.rows.set(event.id, row);
    target.traceList.append(row);
  }
  row.dataset.state = event.phase;
  const action = toolLabels[event.name] ?? 'Run tool';
  const status = { started: 'running', done: 'done', blocked: 'blocked' }[event.phase];
  row.textContent = `${action} · ${event.detail ?? status}`;
  row.title = event.name;
  target.trace.hidden = false;
  target.heading.textContent = `Tool activity · ${target.rows.size}`;
}
function showPreview(target, { cart: snapshot, stage }) {
  const box = element('div', 'preview-card');
  const actions = element('div', 'preview-actions');
  const yes = button(stage === 2 ? 'Confirm high total' : 'Confirm order', 'primary', () => send('Yes'));
  const no = button('Keep in cart', 'secondary', () => send('Not yet'));
  yes.disabled = no.disabled = busy;
  actions.append(yes, no);
  box.append(element('strong', '', stage === 2 ? 'Second confirmation required' : 'Ready for your approval'));
  box.append(element('span', '', `${snapshot.items.map(item => `${item.quantity} × ${item.name}`).join(', ')} · ${money(snapshot.total)} · ${snapshot.eta_minutes} min`), actions);
  target.body.append(box);
}
function renderTracking(order) {
  watchedStatus = order.status;
  $('track-badge').textContent = stages.find(([status]) => status === order.status)?.[1] ?? '';
  if (['CANCELLED', 'DELIVERED'].includes(order.status)) {
    $('tracking').hidden = true;
    return;
  }
  $('tracking').hidden = false;
  const index = stages.findIndex(([status]) => status === order.status);
  const list = $('progress');
  list.replaceChildren();
  for (const [step, [, label]] of stages.entries()) {
    const row = element('li', step <= index ? 'done' : '', label);
    if (step === index) row.setAttribute('aria-current', 'step');
    list.append(row);
  }
  $('cancel-order').hidden = !order.can_cancel;
}
function watchOrder(order) {
  renderTracking(order);
  if (watchedOrder === order.order_id) return;
  orderStream?.abort();
  watchedOrder = order.order_id;
  if (['CANCELLED', 'DELIVERED'].includes(order.status)) return;
  const controller = new AbortController();
  orderStream = controller;
  let status = order.status;
  fetch(`/api/orders/${order.order_id}/events`, { headers: headers(false), signal: controller.signal })
    .then(response => stream(response, (kind, live) => {
      if (kind !== 'order') return;
      renderTracking(live);
      if (status !== live.status) {
        status = live.status;
        message(`Order update · ${$('track-badge').textContent}`, false);
      }
    }))
    .catch(error => {
      if (error.name !== 'AbortError') watchedOrder = undefined;
    });
}
async function send(text, displayText = text) {
  const content = text.trim();
  if (!content || busy) return;
  stopVoiceInput();
  setBusy(true);
  $('welcome').hidden = true;
  $('prompt').value = '';
  message(displayText.trim(), true);
  const target = message('Checking…', false);
  let sawText = false;
  let completed = false;
  let showedPreview = false;
  try {
    await ensureSession();
    const response = await fetch('/api/chat', { method: 'POST', headers: headers(true), body: JSON.stringify({ message: content }) });
    await stream(response, (kind, payload) => {
      if (kind === 'tool') showTrace(target, payload);
      if (kind === 'cart') {
        if (payload.items.length && ['DELIVERED', 'CANCELLED'].includes(watchedStatus)) {
          orderStream?.abort();
          orderStream = undefined;
          watchedOrder = undefined;
          watchedStatus = undefined;
          $('tracking').hidden = true;
        }
        renderCart(payload);
      }
      if (kind === 'preview') {
        invalidatePreviews();
        showPreview(target, payload);
        showedPreview = true;
      }
      if (kind === 'order') watchOrder(payload);
      if (kind === 'thinking') target.bubble.textContent = payload.message + '…';
      if (kind === 'delta') {
        if (!sawText) target.bubble.textContent = '';
        sawText = true;
        target.bubble.textContent += payload.text;
      }
      if (kind === 'turn_error') {
        target.bubble.textContent = payload.message;
        completed = true;
      }
      if (kind === 'done') {
        completed = true;
        if (!showedPreview && !payload.preserves_preview) invalidatePreviews();
        if (payload.menu?.length) {
          const menu = element('div', 'menu-options');
          for (const dish of payload.menu) {
            const label = `Add ${dish.name} · ${money(dish.price)}${dish.restaurant_name ? ` · ${dish.restaurant_name}` : ''}`;
            const add = button(label, 'secondary menu-option', () =>
              send(`Add menu item ${dish.id} at revision ${payload.menu_revision}`, `Add ${dish.name}`));
            add.dataset.revision = payload.menu_revision;
            add.disabled = true;
            menu.append(add);
          }
          target.body.append(menu);
        }
        if (payload.outcome === 'suggestion' && payload.suggestion?.can_add) {
          const actions = element('div', 'preview-actions');
          const add = button('Add this dish', 'secondary', () => send('Add it'));
          add.disabled = busy;
          actions.append(add);
          target.body.append(actions);
        }
        if (voiceReply && window.speechSynthesis) {
          speakReply(payload);
          voiceReply = false;
        }
      }
      scrollLatest();
    });
    if (!completed) throw new Error('The connection ended before Genie finished. Review your cart and try again.');
  } catch (error) {
    target.bubble.textContent = error.message;
  } finally {
    setBusy(false);
    $('prompt').focus();
  }
}

const form = $('settings-form');
function settings(selectedMode) {
  mode = selectedMode;
  const editing = mode === 'profile';
  const signingUp = mode === 'signup';
  $('settings-title').textContent = editing ? 'Food and delivery preferences' : signingUp ? 'Create your account' : 'Sign in to Twiggy';
  $('account-tabs').hidden = editing;
  $('account-fields').hidden = editing;
  $('account-fields').disabled = editing;
  $('name-field').hidden = !signingUp;
  $('profile-fields').hidden = !editing && !signingUp;
  $('profile-fields').disabled = !editing && !signingUp;
  $('logout').hidden = !editing || user?.kind !== 'account';
  $('settings-error').hidden = true;
  $('save-settings').textContent = editing ? 'Save preferences' : signingUp ? 'Create account' : 'Sign in';
  for (const node of $('account-tabs').querySelectorAll('[data-mode]')) node.setAttribute('aria-pressed', String(mode === node.dataset.mode));
  form.elements.name.required = signingUp;
  form.elements.email.required = !editing;
  form.elements.password.required = !editing;
  form.elements.password.minLength = signingUp ? 10 : 1;
  form.elements.password.autocomplete = signingUp ? 'new-password' : 'current-password';
  form.elements.password.value = '';
  form.elements.address.required = editing || signingUp;
  form.elements.city.value = profile.city;
  form.elements.diet.value = profile.diet;
  form.elements.budget.value = profile.budget;
  form.elements.address.value = profile.address ?? '';
  form.elements.allergens.value = profile.allergens.join(', ');
  coordinates = profile.location;
  $('location-status').hidden = !coordinates;
  $('location-status').textContent = coordinates ? 'A location is saved for ETA.' : '';
  if (!$('settings').open) $('settings').showModal();
}
form.addEventListener('submit', async event => {
  event.preventDefault();
  $('save-settings').disabled = true;
  $('settings-error').hidden = true;
  const values = Object.fromEntries(new FormData(form));
  const next = {
    city: values.city, diet: values.diet, budget: Number(values.budget), address: values.address,
    allergens: values.allergens?.split(',').map(value => value.trim()).filter(Boolean) ?? [], location: coordinates,
  };
  try {
    if (mode === 'profile') {
      await ensureSession();
      let result;
      try {
        result = await request('/api/me', 'PUT', next);
      } catch (error) {
        if (error.code !== 'CART_CLEAR_CONFIRMATION_REQUIRED') throw error;
        if (!window.confirm(`${error.message}\n\nDo you want to save these preferences and empty the cart?`)) return;
        result = await request('/api/me', 'PUT', { ...next, confirm_cart_clear: true });
      }
      setIdentity(result.user);
      invalidatePreviews();
      renderCart(result.cart);
    } else {
      const result = await request(`/api/auth/${mode}`, 'POST', mode === 'signup'
        ? { name: values.name, email: values.email, password: values.password, profile: next }
        : { email: values.email, password: values.password });
      resetConversation();
      setIdentity(result.user, result.token);
      renderCart(await request('/api/cart'));
      request('/api/orders/latest').then(watchOrder).catch(() => {});
    }
    $('settings').close();
  } catch (error) {
    $('settings-error').textContent = error.message;
    $('settings-error').hidden = false;
  } finally {
    $('save-settings').disabled = false;
  }
});
function resetConversation() {
  orderStream?.abort();
  watchedOrder = undefined;
  watchedStatus = undefined;
  $('messages').replaceChildren();
  $('welcome').hidden = false;
  $('tracking').hidden = true;
}
$('logout').addEventListener('click', async () => {
  try {
    await request('/api/auth/logout', 'POST');
  } finally {
    token = null;
    sessionStorage.removeItem('twiggy-token');
    resetConversation();
    setIdentity(null);
    renderCart({ items: [], revision: 0 });
    $('settings').close();
  }
});
$('use-location').addEventListener('click', () => {
  const status = $('location-status');
  status.hidden = false;
  if (!navigator.geolocation) {
    status.textContent = 'Location is unavailable. ETA will use the city centre.';
    return;
  }
  status.textContent = 'Getting your location…';
  navigator.geolocation.getCurrentPosition(position => {
    coordinates = { lat: position.coords.latitude, lng: position.coords.longitude };
    status.textContent = 'Location is ready to save.';
  }, () => { status.textContent = 'Could not access your location. ETA can use the city centre.'; }, { timeout: 8000 });
});
form.elements.city.addEventListener('change', () => {
  coordinates = undefined;
  $('location-status').hidden = true;
});
$('settings').addEventListener('cancel', () => { $('settings-error').hidden = true; });
$('close-settings').addEventListener('click', () => $('settings').close());
$('account-tabs').addEventListener('click', event => { if (event.target.dataset.mode) settings(event.target.dataset.mode); });
$('account').addEventListener('click', () => settings(user?.kind === 'account' ? 'profile' : 'login'));
$('location').addEventListener('click', () => settings('profile'));
$('edit-profile').addEventListener('click', () => settings('profile'));
$('chat-form').addEventListener('submit', event => { event.preventDefault(); void send($('prompt').value); });
$('prompt').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void send($('prompt').value);
  }
});
document.querySelectorAll('[data-prompt]').forEach(node => node.addEventListener('click', () => send(node.dataset.prompt)));
$('review').addEventListener('click', () => send('Review cart'));
$('browse-menu').addEventListener('click', () => send('Show menu'));
$('cancel-order').addEventListener('click', () => send('Cancel order'));
$('mobile-cart').addEventListener('click', () => $('sidebar').scrollIntoView({ behavior: 'smooth' }));
$('stop-speaking').addEventListener('click', stopSpeaking);
const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
if (Recognition) {
  const mic = $('listen');
  mic.textContent = '●';
  mic.hidden = false;
  const recognition = new Recognition();
  recognition.lang = 'en-IN';
  recognition.continuous = true;
  recognition.interimResults = true;
  let listening = false;
  let acceptingResults = false;
  let restartAvailable = false;
  let earlierWords = '';
  let currentWords = '';
  const note = $('composer-note');
  stopVoiceInput = () => {
    acceptingResults = false;
    restartAvailable = false;
    if (listening) recognition.abort();
  };
  recognition.onstart = () => {
    mic.setAttribute('aria-pressed', 'true');
    note.textContent = 'Listening… Click the voice button again when you finish.';
  };
  recognition.onend = () => {
    listening = false;
    mic.setAttribute('aria-pressed', 'false');
    if (acceptingResults && restartAvailable && currentWords) {
      restartAvailable = false;
      earlierWords = $('prompt').value.trim();
      currentWords = '';
      if (startListening()) return;
    }
    if (acceptingResults && voiceReply) note.textContent = 'Review the transcript, then send it to Genie.';
    acceptingResults = false;
  };
  recognition.onerror = event => {
    if (!acceptingResults) return;
    acceptingResults = false;
    console.warn('Genie voice error:', event.error);
    note.textContent = 'Voice input stopped. You can retry or edit your request.';
  };
  recognition.onresult = event => {
    if (!acceptingResults) return;
    const transcript = Array.from(event.results, result => result[0].transcript.trim()).join(' ').trim();
    if (!transcript) return;
    currentWords = transcript;
    $('prompt').value = [earlierWords, currentWords].filter(Boolean).join(' ');
    voiceReply = true;
  };
  function startListening() {
    try {
      recognition.start();
      listening = true;
      acceptingResults = true;
      return true;
    } catch (error) {
      acceptingResults = false;
      console.warn('Genie could not start voice input:', error.name);
      note.textContent = 'Voice input could not start. Try again or type your request.';
      return false;
    }
  }
  mic.addEventListener('click', () => {
    if (listening) {
      restartAvailable = false;
      recognition.stop();
      return;
    }
    earlierWords = voiceReply ? $('prompt').value.trim() : '';
    currentWords = '';
    restartAvailable = true;
    startListening();
  });
}

setIdentity(null);
if (token) {
  request('/api/me').then(result => {
    setIdentity(result.user);
    request('/api/cart').then(loadedCart => {
      renderCart(loadedCart);
      if (!loadedCart.items.length) request('/api/chat/reset', 'POST').catch(() => {});
    }).catch(() => {});
    request('/api/orders/latest').then(watchOrder).catch(() => {});
  }).catch(() => {
    token = null;
    sessionStorage.removeItem('twiggy-token');
  });
}
