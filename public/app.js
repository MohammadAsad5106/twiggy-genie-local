import { orderCard, updateOrderCard } from './order.js';
import { renderReply, speechText } from './reply.js';
import { createVoice } from './voice.js';

const $ = selector => document.querySelector(selector);
const messages = $('#messages');
const review = $('#review');
const input = $('#message');
const voice = createVoice(() => token);
let token = sessionStorage.getItem('twiggy-token') || '';
let registering = false;
let currentProfile;
let busy = false;
let itemCount = 0;
let sharedRole = null;
let hasPendingParticipantApproval = false;
let activeSharedOrder = null;
const idleMs = 15 * 60 * 1000;
const STATUS_LABELS = {
  PLACED: 'Order placed',
  ACCEPTED: 'Accepted by restaurant',
  PREPARING: 'Preparing',
  OUT_FOR_DELIVERY: 'On the way',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};
const EXPIRED_GROUP_MESSAGE = 'This group ended or your link expired. You are viewing your personal cart.';
let pageId = crypto.randomUUID();
let deadline = 0;
let idleTimer;
let lastCartSignature = '';
const groupToken = new URLSearchParams(location.hash.slice(1)).get('group');
let groupJoinState = null;
let groupJoinError = '';
let orderStreamAbort = null;
let orderStreamTimer = null;
const seenOrderStatuses = new Set();

function resetView(notice) {
  clearTimeout(idleTimer);
  deadline = 0;
  pageId = crypto.randomUUID();
  voice.discard();
  voice.stopPlayback();
  input.value = '';
  const welcome = $('#welcome');
  messages.replaceChildren(welcome);
  welcome.hidden = false;
  $('#session-notice').textContent = notice;
  $('#session-notice').hidden = false;
  review.replaceChildren();
  $('#cart-error').textContent = '';
  updateControls();
}

function checkIdle() {
  if (!deadline || busy) return;
  if (Date.now() < deadline) return;
  const draft = input.value;
  resetView('Chat cleared after 15 minutes of inactivity. Your cart is still available.');
  input.value = draft;
}

function noteActivity() {
  clearTimeout(idleTimer);
  deadline = Date.now() + idleMs;
  idleTimer = setTimeout(checkIdle, idleMs);
}
document.addEventListener('visibilitychange', checkIdle);
window.addEventListener('focus', checkIdle);

$('#new-chat').onclick = async () => {
  if (busy) return;
  busy = true;
  updateControls();
  try {
    await api('/api/chat/reset','POST',{});
    resetView('New chat started. Your cart and preferences are unchanged.');
    await refresh();
    input.focus();
  } catch (error) {
    $('#cart-error').textContent = error.message;
  } finally {
    busy = false;
    updateControls();
    checkIdle();
  }
};

function node(tag, text, cls) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (cls) element.className = cls;
  return element;
}

function headers() {
  return {'Content-Type':'application/json', 'X-Chat-Id':pageId, ...(token ? {Authorization:'Bearer ' + token} : {})};
}

async function api(path, method = 'GET', payload) {
  const response = await fetch(path, {method, headers: headers(), body: JSON.stringify(payload)});
  const data = await response.json();
  if (!response.ok) throw Error(data.error || 'Request failed');
  return data;
}
const tool = (name, data) => api('/api/tools/' + name, 'POST', data);

function installFields(target, prefix) {
  const fields = $('#fields').content.cloneNode(true);
  for (const field of fields.querySelectorAll('[id]')) field.id = prefix + field.id;
  $(target).append(fields);
}
installFields('#signup-fields', '');
installFields('#profile-form fieldset', 'p-');

function profile(prefix = '') {
  const field = name => $('#' + prefix + name).value.trim();
  return {
    city: field('city'),
    address: field('address') || null,
    diet: field('diet'),
    allergens: field('allergens').split(',').map(x => x.trim().toLowerCase()).filter(Boolean),
    budget: field('budget') ? Number(field('budget')) : null
  };
}

function setProfile(data) {
  currentProfile = data;
  $('#place').textContent = data.city;
  const city = $('#p-city');
  city.querySelector('[data-previous-city]')?.remove();
  const knownCity = Array.from(city.options).find(option => option.value.toLowerCase() === data.city.trim().toLowerCase());
  if (!knownCity) {
    const previous = new Option(`${data.city} (not in dataset)`, data.city);
    previous.dataset.previousCity = '';
    city.add(previous);
  }
  city.value = knownCity?.value ?? data.city;
  for (const key of ['address','diet','allergens','budget']) {
    $('#p-' + key).value = key === 'allergens' ? data.allergens.join(', ') : data[key] ?? '';
  }
  const summary = [$('#p-diet').selectedOptions[0].textContent];
  if (data.budget) summary.push('Up to ₹' + data.budget);
  if (data.allergens.length) summary.push('Avoid ' + data.allergens.join(', '));
  $('#summary').textContent = summary.join(' · ');
}

async function loadUsualChip() {
  const chip = $('#usual-chip');
  if (!chip) return;
  try {
    const prefs = await api('/api/preferences');
    const usual = prefs?.usual_orders?.find(entry => entry.available_now);
    if (!usual) {
      chip.hidden = true;
      return;
    }
    chip.dataset.prompt = `Order my usual from ${usual.restaurant_name}.`;
    const label = chip.querySelector('span');
    if (label) label.textContent = `Usual from ${usual.restaurant_name}`;
    chip.hidden = false;
  } catch {
    chip.hidden = true;
  }
}

function renderSplitBill(split) {
  const box = $('#group-split');
  if (!box) return;
  box.replaceChildren();
  if (!Array.isArray(split) || split.length === 0) {
    box.hidden = true;
    return;
  }
  box.append(node('strong', 'Split bill'));
  for (const entry of split) {
    const line = node('div', undefined, 'group-split-row');
    line.append(
      node('span', `${entry.label} (${entry.items.map(i => `${i.qty}x ${i.name}`).join(', ')})`),
      node('strong', `₹${entry.total}`),
    );
    box.append(line);
  }
  box.hidden = false;
}

function renderDishCards(results) {
  if (!Array.isArray(results) || !results.length) return;
  const wrap = node('div', undefined, 'dish-cards');
  let count = 0;
  for (const restaurant of results) {
    for (const dish of (restaurant.matching_dishes || []).slice(0, 2)) {
      if (count >= 3) break;
      count++;
      const card = node('div', undefined, 'dish-card');
      const info = node('div', undefined, 'dish-card-info');
      const meta = node('small', `${restaurant.name} · ₹${dish.price} · ${dish.eta_minutes}m · Spice ${dish.spice_level}/5`);
      const badge = node('span', dish.veg_type === 'veg' ? 'VEG' : dish.veg_type === 'egg' ? 'EGG' : 'NON-VEG', `veg-badge veg-${dish.veg_type}`);
      const title = node('strong');
      title.append(badge, document.createTextNode(' ' + dish.name));
      info.append(title, meta);
      const addBtn = node('button', '+ Add', 'dish-card-add');
      addBtn.type = 'button';
      addBtn.onclick = () => cartAction(async () => {
        await tool('add_to_cart', { dish_id: dish.id, quantity: 1 });
        addBtn.textContent = 'Added ✓';
        addBtn.disabled = true;
      });
      card.append(info, addBtn);
      wrap.append(card);
    }
    if (count >= 3) break;
  }
  if (count > 0) {
    messages.append(wrap);
    messages.scrollTop = messages.scrollHeight;
  }
}

async function openWorkspace() {
  const data = await api('/api/profile');
  if(groupToken){try{groupJoinState=(await api('/api/group/join','POST',{token:groupToken})).role;}catch(error){groupJoinError=error.message;}}
  await refresh();
  setProfile(data);
  void loadUsualChip();
  $('#auth').hidden = true;
  $('#workspace').hidden = false;
  $('#password').value = '';
  void refreshPreferences();
  connectOrderStream();
  if(groupToken){$('#group-open').hidden=false;if(!(activeSharedOrder&&!groupJoinError))await openGroup();}
}

$('#register').onclick = () => {
  registering = !registering;
  $('#auth-title').textContent = registering ? 'Create account' : 'Welcome back';
  $('#auth-copy').textContent = registering ? 'Set your food preferences. You can edit them later.' : 'Sign in to start ordering with Genie.';
  $('#signup-fields').disabled = $('#signup-fields').hidden = !registering;
  $('#password').autocomplete = registering ? 'new-password' : 'current-password';
  $('#password').placeholder = registering ? 'At least 8 characters' : 'Enter your password';
  $('#auth-submit span').textContent = registering ? 'Create account' : 'Sign in';
  $('.switch span').textContent = registering ? 'Already have an account?' : 'New to Twiggy?';
  $('#register').textContent = registering ? 'Sign in' : 'Create account';
  $('#auth-error').textContent = '';
};

$('#reveal').onclick = () => {
  const reveal = $('#password').type === 'password';
  $('#password').type = reveal ? 'text' : 'password';
  $('#reveal').setAttribute('aria-label', reveal ? 'Hide password' : 'Show password');
  $('#reveal').setAttribute('aria-pressed', String(reveal));
};

$('#auth-form').onsubmit = async event => {
  event.preventDefault();
  $('#register').disabled = $('#auth-submit').disabled = true;
  $('#auth-error').textContent = '';
  try {
    const credentials = {email:$('#email').value, password:$('#password').value};
    if (registering) credentials.profile = profile();
    const result = await api(registering ? '/api/register' : '/api/login', 'POST', credentials);
    token = result.token;
    sessionStorage.setItem('twiggy-token', token);
    await openWorkspace();
  } catch (error) {
    $('#auth-error').textContent = error.message.includes('UNIQUE constraint')
      ? 'That email already has an account. Sign in instead.' : error.message;
  } finally {
    $('#register').disabled = $('#auth-submit').disabled = false;
  }
};

$('#logout').onclick = () => {
  disconnectOrderStream();
  voice.discard();
  voice.stopPlayback();
  sessionStorage.removeItem('twiggy-token');
  location.reload();
};
for (const button of document.querySelectorAll('.close')) {
  button.onclick = () => button.closest('dialog').close();
}
for (const button of document.querySelectorAll('[data-profile]')) {
  button.onclick = () => {
    setProfile(currentProfile);
    $('#profile-form .error').textContent = '';
    $('#profile-dialog').showModal();
  };
}
$('#profile-form').onsubmit = async event => {
  event.preventDefault();
  const save = $('#profile-form button');
  save.disabled = true;
  try {
    const previousCity = currentProfile.city;
    const data = await api('/api/profile', 'PUT', {...currentProfile, ...profile('p-')});
    setProfile(data);
  void loadUsualChip();
    review.replaceChildren();
    if (itemCount && previousCity.trim().toLowerCase() !== data.city.trim().toLowerCase()) {
      $('#cart-error').textContent = 'Your cart is from the previous city. Remove its items before ordering in the new city.';
    }
    $('#profile-dialog').close();
    updateControls();
    void refreshPreferences();
  } catch (error) {
    $('#profile-form .error').textContent = error.message;
  } finally {
    save.disabled = false;
  }
};

function updateControls() {
  $('#new-chat').disabled = busy;
  $('#preview').hidden = sharedRole==='participant' || !!review.querySelector('button');
  $('#preview').disabled = busy || !itemCount || hasPendingParticipantApproval;
  $('#send').disabled = busy;
  for (const button of document.querySelectorAll('#review button, [data-profile], .stepper button, #budget-approval button')) {
    const blockedByParticipantApproval = hasPendingParticipantApproval && button.closest('#review') && button.classList.contains('primary');
    button.disabled = busy || button.hasAttribute('data-limit') || blockedByParticipantApproval;
  }
}
async function cartAction(action) {
  if (busy) return;
  checkIdle();
  busy = true;
  updateControls();
  $('#cart-error').textContent = '';
  try {
    await action();
    noteActivity();
  } catch (error) {
    $('#cart-error').textContent = error.message;
    review.replaceChildren();
    await refresh().catch(() => {});
  } finally {
    busy = false;
    updateControls();
    checkIdle();
  }
}

function stepButton(item, delta) {
  const button = node('button', delta > 0 ? '+' : '−');
  const action = delta > 0 ? 'Increase quantity of ' : item.qty === 1 ? 'Remove ' : 'Decrease quantity of ';
  button.setAttribute('aria-label', action + item.name);
  button.title = action + item.name;
  if (item.qty >= 20 && delta > 0) button.dataset.limit = '';
  button.onclick = () => cartAction(async () => {
    const cart = await tool('add_to_cart', {dish_id:item.dish_id, quantity:item.qty + delta});
    review.replaceChildren();
    await refresh();
    if (sharedRole !== 'participant' && currentProfile.budget != null && cart.total > currentProfile.budget) {
      showReview(await tool('preview_order', {}));
    }
  });
  return button;
}

function formatSharedStatusMessage(order) {
  const place = order.restaurant_name || 'the restaurant';
  switch (order.status) {
    case 'PLACED': return `Shared order placed at ${place}.`;
    case 'ACCEPTED': return `${place} accepted the shared order.`;
    case 'PREPARING': return `${place} is preparing the shared order.`;
    case 'OUT_FOR_DELIVERY': return `The shared order from ${place} is out for delivery.`;
    case 'DELIVERED': return `The shared order from ${place} has been delivered.`;
    case 'CANCELLED': return `The shared order from ${place} was cancelled.`;
    default: return `Shared order status: ${order.status}.`;
  }
}

function renderSharedOrderStatus(order) {
  const panel = $('#group-order-status');
  if (!order || sharedRole === 'participant') {
    panel.hidden = true;
    panel.replaceChildren();
    panel.className = 'group-order-status';
    return;
  }
  const active = order.status !== 'DELIVERED' && order.status !== 'CANCELLED';
  const label = STATUS_LABELS[order.status] || order.status;
  const heading = node('strong', `${order.group_code ? `Group ${order.group_code} · ` : 'Shared order · '}${label}`);
  const metaParts = [];
  if (order.restaurant_name) metaParts.push(order.restaurant_name);
  if (typeof order.total === 'number') metaParts.push(`₹${order.total}`);
  if (active && typeof order.eta_minutes === 'number') metaParts.push(`Est. ${order.eta_minutes} min`);
  const meta = node('p', metaParts.join(' · ') || 'Order update');
  const note = node(
    'p',
    order.status === 'DELIVERED'
      ? 'The host’s shared order has arrived.'
      : order.status === 'CANCELLED'
        ? 'The host cancelled this shared order.'
        : 'The host placed this shared order. Live updates appear in the chat.',
    'group-order-status-note',
  );
  panel.className =
    'group-order-status' +
    (order.status === 'DELIVERED' ? ' is-delivered' : order.status === 'CANCELLED' ? ' is-cancelled' : '');
  panel.replaceChildren(heading, meta, note);
  panel.hidden = false;
}

function ensureSharedOrderCard(order) {
  if (!order || !order.order_id) return;
  const message = order.message || formatSharedStatusMessage(order);
  const existing = messages.querySelector(`.order-card[data-order-id="${CSS.escape(order.order_id)}"]`);
  if (existing) {
    updateOrderCard(existing, { status: order.status, message });
    return;
  }
  $('#welcome').hidden = true;
  seenOrderStatuses.add(`${order.order_id}:${order.status}`);
  messages.append(orderCard({ ...order, shared: true, message }));
  messages.scrollTop = messages.scrollHeight;
}

function budgetLimitLabel(source, limit) {
  if (source === 'participant') return `your ₹${limit} budget`;
  if (source === 'host') return `the host’s ₹${limit} budget`;
  return `the ₹${limit} budget`;
}

function renderBudgetApproval(cart) {
  const panel = $('#budget-approval');
  const participantApproval = cart.budget_approval || null;
  const pendingApprovals = Array.isArray(cart.pending_budget_approvals) ? cart.pending_budget_approvals : [];
  hasPendingParticipantApproval = sharedRole === 'host' && pendingApprovals.length > 0;

  if (sharedRole === 'participant' && participantApproval && participantApproval.required) {
    panel.className = 'budget-approval' + (participantApproval.approved ? ' is-approved' : '');
    const limitText = budgetLimitLabel(participantApproval.budget_source, participantApproval.budget_limit);
    if (participantApproval.approved) {
      panel.replaceChildren(
        node('strong', 'Over budget approved'),
        node('p', `You approved ₹${participantApproval.cart_total} (₹${participantApproval.over_amount} over ${limitText}). The host can now place this order.`),
      );
    } else {
      const button = node('button', 'Approve over budget', 'primary');
      button.type = 'button';
      button.onclick = () => cartAction(async () => {
        await api('/api/group/approve-budget', 'POST', {});
        await refresh();
      });
      panel.replaceChildren(
        node('strong', 'Over budget — approval needed'),
        node('p', `This shared cart totals ₹${participantApproval.cart_total} (₹${participantApproval.over_amount} over ${limitText}). The host cannot place this order until you approve.`),
        button,
      );
    }
    panel.hidden = false;
    return;
  }

  if (hasPendingParticipantApproval) {
    const worst = pendingApprovals.reduce((a, b) => (b.over_amount > a.over_amount ? b : a));
    panel.className = 'budget-approval';
    panel.replaceChildren(
      node('strong', 'Waiting for participant approval'),
      node('p', `A participant added items over budget (₹${worst.over_amount} over ₹${worst.budget_limit}). Ordering is locked until they approve from their side.`),
    );
    panel.hidden = false;
    return;
  }

  panel.hidden = true;
  panel.replaceChildren();
  panel.className = 'budget-approval';
}

function renderCart(cart) {
  const previousRole=sharedRole;
  sharedRole=cart.shared_role||null;
  $('#group-indicator').hidden=!sharedRole;
  const groupLabel=cart.group_code?`Group ${cart.group_code} · `:'';
  $('#group-indicator').textContent=sharedRole==='participant'?`${groupLabel}Shared cart · Participant`:sharedRole==='host'?`${groupLabel}Shared cart · You are the host`:'';
  if(sharedRole==='participant'){
    activeSharedOrder=null;
  }else if(cart.shared_order){
    activeSharedOrder=cart.shared_order;
    if(groupJoinError===EXPIRED_GROUP_MESSAGE||groupJoinError==='Invalid or expired group link'){
      groupJoinError='';
      $('#group-join-error').textContent='';
      $('#group-join-error').hidden=true;
    }
    groupJoinState=null;
    ensureSharedOrderCard(activeSharedOrder);
  }
  if(previousRole==='participant'&&sharedRole!=='participant'){
    groupJoinState=null;
    if(cart.shared_order){
      groupJoinError='';
      $('#group-join-error').textContent='';
      $('#group-join-error').hidden=true;
    }else{
      groupJoinError=EXPIRED_GROUP_MESSAGE;
      $('#group-join-error').textContent=groupJoinError;$('#group-join-error').hidden=false;
    }
  }
  renderSharedOrderStatus(activeSharedOrder);
  renderBudgetApproval(cart);
  renderSplitBill(cart.split_bill);
  $('#group-share').hidden=sharedRole==='participant';
  $('#group-leave').hidden=sharedRole!=='participant';
  const signature=JSON.stringify(cart.items);
  if(lastCartSignature && signature!==lastCartSignature && review.querySelector('button'))review.replaceChildren();
  lastCartSignature=signature;
  const target = $('#cart');
  target.replaceChildren();
  itemCount = cart.items.reduce((total, item) => total + item.qty, 0);
  $('#count').textContent = itemCount;
  if (!itemCount) {
    const empty = node('div', undefined, 'empty');
    const bag = node('img');
    bag.alt = '';
    bag.src = '/bag.svg';
    empty.append(bag, node('strong', 'Your cart is empty'), node('p', 'Ask Genie to add something tasty.'));
    target.append(empty);
  } else {
    for (const item of cart.items) {
      const row = node('div', undefined, 'item');
      const details = node('div');
      const stepper = node('div', undefined, 'stepper');
      stepper.append(stepButton(item, -1), node('span', item.qty), stepButton(item, 1));
      details.append(node('strong', item.name), stepper);
      row.append(details, node('strong', '₹' + item.qty * item.price));
      target.append(row);
    }
    const total = node('div', undefined, 'total');
    total.append(node('span', 'Total'), node('span', '₹' + cart.total));
    target.append(total);
  }
  updateControls();
}
async function refresh() {
  renderCart(await api('/api/cart'));
}
// Refresh shared additions while the host is looking at the cart.
setInterval(()=>{if(token&&!busy&&!$('#workspace').hidden&&!document.hidden)void refresh().catch(()=>{});},5000);
function refreshOnReturn(){if(token&&!busy&&!$('#workspace').hidden&&!document.hidden)void refresh().catch(()=>{});}
window.addEventListener('focus',refreshOnReturn);
document.addEventListener('visibilitychange',refreshOnReturn);

async function openGroup(){
  $('#group-host').hidden=true;$('#group-guest').hidden=groupJoinState!=='participant';$('#group-switch').hidden=groupJoinState!=='switch_required';$('#group-status').textContent='';
  $('#group-retry').hidden=!groupJoinError;
  const problem=$('#group-join-error');
  problem.hidden=groupJoinState==='participant'||groupJoinState==='host';
  problem.textContent=groupJoinState==='switch_required'?'Not connected to this invite. Open shared order to switch groups.':groupJoinError?`Not connected to the shared cart: ${groupJoinError}`:'';
  if(!problem.textContent)problem.hidden=true;
  if(groupJoinState==='host')$('#group-status').textContent='This is your own invite. To join as a friend, open it in another tab and sign in to a different account.';
  else if(groupJoinError)$('#group-status').textContent=`Not connected: ${groupJoinError}`;
  if(!$('#group-dialog').open)$('#group-dialog').showModal();
}
$('#group-open').onclick=openGroup;
$('#group-retry').onclick=async()=>{const button=$('#group-retry');button.disabled=true;try{const result=await api('/api/group/join','POST',{token:groupToken});groupJoinState=result.role;groupJoinError='';await refresh();await openGroup();}catch(error){groupJoinError=error.message;await openGroup();}finally{button.disabled=false;}};
$('#group-switch-confirm').onclick=async()=>{const button=$('#group-switch-confirm');button.disabled=true;try{const result=await api('/api/group/join','POST',{token:groupToken,switch_host:true});groupJoinState=result.role;groupJoinError='';await refresh();await openGroup();}catch(error){$('#group-status').textContent=error.message;}finally{button.disabled=false;}};
$('#group-leave').onclick=async()=>{try{await api('/api/group/leave','POST',{});location.assign('/');}catch(error){$('#cart-error').textContent=error.message;}};
$('#group-share').onclick=async()=>{
  $('#group-guest').hidden=true;$('#group-switch').hidden=true;$('#group-retry').hidden=true;$('#group-host').hidden=false;$('#group-status').textContent='';
  try{const result=await api('/api/group/create','POST',{});$('#group-link').value=`${location.origin}/#group=${result.token}`;await refresh();}catch(error){$('#group-status').textContent=error.message;}
  $('#group-dialog').showModal();
};
$('#group-copy').onclick=async()=>{try{await navigator.clipboard.writeText($('#group-link').value);$('#group-status').textContent='Link copied.';}catch{$('#group-link').select();$('#group-status').textContent='Select and copy the link above.';}};
$('#group-revoke').onclick=async()=>{try{await api('/api/group/revoke','POST',{});$('#group-link').value='';$('#group-status').textContent='Link disabled.';await refresh();}catch(error){$('#group-status').textContent=error.message;}};
$('#group-start').onclick=()=>{ $('#group-dialog').close(); input.focus(); };

function showReview(preview, second = false, budgetApproved = false) {
  const budgetStep = preview.over_budget && !budgetApproved && !second;
  const heading = node('strong', budgetStep ? 'Go over your budget?' : second ? 'Confirm once more' : 'Review your order');
  const expiration = new Date(preview.expires).toLocaleTimeString([], {hour:'numeric',minute:'2-digit'});
  const details = node('p', '₹' + preview.total + ' · ' + preview.eta_minutes + ' min · Expires ' + expiration + (budgetStep ? ` · ₹${preview.total - preview.budget} over your ₹${preview.budget} budget. You will confirm the order separately.` : ''));
  const approve = node('button', budgetStep ? 'Allow over budget' : second ? 'Confirm again' : 'Approve order', 'primary');
  approve.onclick = () => cartAction(async () => {
    const result = await tool('place_order', {
      preview_id:preview.preview_id, approval:second ? 'approve again' : 'approve'
    });
    if (result.budget_approved) showReview(preview, false, true);
    else if (result.second_confirmation_required) showReview(preview, true, true);
    else {
      showOrder(result);
      await refresh();
    }
  });
  const reject = node('button', 'Cancel review', 'secondary');
  reject.onclick = () => cartAction(async () => {
    await api('/api/reject-preview', 'POST', {preview_id:preview.preview_id});
    review.replaceChildren();
  });
  review.replaceChildren(heading, details, approve, reject);
  updateControls();
  review.scrollIntoView({block:'nearest'});
}
$('#preview').onclick = () => cartAction(async () => showReview(await tool('preview_order', {})));

function showOrder(order) {
  $('#welcome').hidden = true;
  review.replaceChildren();
  if (order.order_id) seenOrderStatuses.add(`${order.order_id}:PLACED`);
  messages.append(orderCard(order));
  messages.scrollTop = messages.scrollHeight;
  void refreshPreferences();
}
function addLiveOrderUpdate(event) {
  $('#welcome').hidden = true;
  const atEnd = messages.scrollHeight - messages.clientHeight - messages.scrollTop < 64;
  const element = node('div', undefined, 'message order-update' + (event.status === 'CANCELLED' ? ' is-cancelled' : event.status === 'DELIVERED' ? ' is-delivered' : ''));
  element.setAttribute('role', 'status');
  const label = node('span', 'Live order update', 'order-update-label');
  const text = node('span', event.message);
  element.append(label, text);
  messages.append(element);
  if (atEnd) messages.scrollTop = messages.scrollHeight;
}
function handleOrderStatusEvent(event) {
  if (!event || !event.order_id || !event.status) return;
  if (event.shared) {
    activeSharedOrder = {
      ...(activeSharedOrder && activeSharedOrder.order_id === event.order_id ? activeSharedOrder : {}),
      ...event,
    };
    if (sharedRole === 'participant') {
      void refresh().catch(() => {});
    } else {
      if (groupJoinError === EXPIRED_GROUP_MESSAGE || groupJoinError === 'Invalid or expired group link') {
        groupJoinError = '';
        $('#group-join-error').textContent = '';
        $('#group-join-error').hidden = true;
      }
      renderSharedOrderStatus(activeSharedOrder);
    }
  }
  let card = messages.querySelector(`.order-card[data-order-id="${CSS.escape(event.order_id)}"]`);
  if (!card && event.shared && (Array.isArray(event.items) || event.restaurant_name)) {
    ensureSharedOrderCard(event);
    card = messages.querySelector(`.order-card[data-order-id="${CSS.escape(event.order_id)}"]`);
  }
  if (card) updateOrderCard(card, event);
  const key = `${event.order_id}:${event.status}`;
  if (seenOrderStatuses.has(key)) return;
  seenOrderStatuses.add(key);
  if (event.status === 'PLACED' && card) return;
  if (event.initial && card) return;
  addLiveOrderUpdate(event);
}
function disconnectOrderStream() {
  clearTimeout(orderStreamTimer);
  orderStreamTimer = null;
  orderStreamAbort?.abort();
  orderStreamAbort = null;
}
function connectOrderStream(backoffMs = 2000) {
  disconnectOrderStream();
  if (!token) return;
  const controller = new AbortController();
  orderStreamAbort = controller;
  (async () => {
    try {
      const res = await fetch('/api/orders/stream', {
        headers: { Authorization: 'Bearer ' + token },
        signal: controller.signal,
      });
      if (!res.ok) {
        if (res.status === 401) return;
        throw new Error(`Order stream failed (${res.status})`);
      }
      backoffMs = 2000;
      for await (const { type, value } of streamEvents(res)) {
        if (type === 'order_status') handleOrderStatusEvent(value);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
    }
    if (!controller.signal.aborted && token) {
      orderStreamTimer = setTimeout(() => connectOrderStream(Math.min(backoffMs * 2, 10000)), backoffMs);
    }
  })();
}
async function refreshPreferences() {
  if (!token) return;
  try {
    const prefs = await api('/api/preferences');
    const existing = $('#usual-prompt');
    const usual = prefs.usual_orders?.find(entry => entry.available_now);
    if (!usual) {
      existing?.remove();
      return;
    }
    const prompts = $('#welcome .prompts');
    if (!prompts) return;
    const button = existing || document.createElement('button');
    button.id = 'usual-prompt';
    button.type = 'button';
    button.textContent = usual.suggestion_prompt;
    button.onclick = () => {
      voice.discard();
      input.value = `Order my usual from ${usual.restaurant_name}`;
      input.focus();
    };
    if (!existing) prompts.prepend(button);
  } catch {
    // Non-critical welcome enhancement; ignore transient fetch failures.
  }
}
function addMessage(text, cls) {
  $('#welcome').hidden = true;
  const element = node('div', text, 'message ' + cls);
  messages.append(element);
  messages.scrollTop = messages.scrollHeight;
  return element;
}
for (const button of document.querySelectorAll('[data-prompt]')) {
  button.onclick = () => {
    voice.discard();
    input.value = button.dataset.prompt;
    input.focus();
  };
}
const activity = {
  cancel_current_order:'Cancelling your order\u2026',
  get_usual_orders:'Checking your usual orders\u2026',
  get_current_order:'Checking your order…',
  suggest_by_weather:'Checking the weather…', suggest_by_time:'Finding ideas for right now…', search_restaurants:'Finding restaurants…', get_menu:'Checking the menu…',
  view_cart:'Checking your cart…', add_to_cart:'Updating your cart…',
  preview_order:'Preparing your review…', place_order:'Placing your order…',
  track_order:'Checking delivery status…', cancel_order:'Cancelling your order…'
};
const completed = {
  cancel_current_order:'Order cancelled',
  get_current_order:'Checked your order',
  get_usual_orders:'Checked your usual orders',
  suggest_by_weather:'Checked the weather', suggest_by_time:'Found ideas for right now', search_restaurants:'Checked nearby restaurants', get_menu:'Checked the menu',
  view_cart:'Checked your cart', add_to_cart:'Cart updated',
  preview_order:'Order preview prepared', place_order:'Checkout processed',
  track_order:'Delivery status checked', cancel_order:'Order cancelled'
};

async function* streamEvents(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const {value, done} = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, {stream:true});
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop();
    for (const block of blocks) {
      const type = block.match(/^event: (.*)$/m)?.[1];
      const data = block.match(/^data: (.*)$/m)?.[1];
      if (data) yield {type, value:JSON.parse(data)};
    }
  }
}

let chatAbort=null,voiceSubmission=false,voiceTurn=0;
voice.setHooks({
 interrupt(){voiceTurn++;chatAbort?.abort();},
 async transcript(text){const turn=voiceTurn;while(busy&&turn===voiceTurn)await new Promise(resolve=>setTimeout(resolve,30));if(turn!==voiceTurn||!voice.isActive())return;input.value=text;voiceSubmission=true;$('#chat-form').requestSubmit($('#send'));}
});
$('#chat-form').onsubmit = async event => {
  event.preventDefault();
  const message = input.value.trim();
  if (!message || busy) return;
  checkIdle();
  const isVoice=voiceSubmission;voiceSubmission=false;
  if(!isVoice)voice.discard();
  voice.stopPlayback();
  chatAbort=new AbortController();
  input.value = '';
  addMessage(message, 'user');
  busy = true;
  updateControls();
  $('#cart-error').textContent = '';
  const thinking = $('#thinking');
  thinking.hidden = false;
  let assistant, reply = '', speech = '', failed = false;
  const pending = new Map();
  try {
    let res = await fetch('/api/chat', {method:'POST', headers:headers(), body:JSON.stringify({message}), signal:chatAbort.signal});
    for(let retry=0;isVoice && res.status===409 && retry<20;retry++){await new Promise(resolve=>setTimeout(resolve,100));res=await fetch('/api/chat',{method:'POST',headers:headers(),body:JSON.stringify({message}),signal:chatAbort.signal});}
    if (!res.ok) throw Error((await res.json()).error);
    for await (const {type,value} of streamEvents(res)) {
      switch (type) {
        case 'text': {
          thinking.hidden = true;
          if (!assistant) assistant = addMessage('', 'assistant');
          const atEnd = messages.scrollHeight - messages.clientHeight - messages.scrollTop < 64;
          reply += value;
          speech += value;
          if(isVoice)voice.push(value);
          renderReply(assistant, reply);
          if (atEnd) messages.scrollTop = messages.scrollHeight;
          break;
        }
        case 'tool': {
          thinking.hidden = true;
          const status = addMessage(activity[value.name] || 'Working…', 'activity');
          status.title = value.name;
          pending.set(value.name, status);
          assistant = null;
          reply = '';
          break;
        }
        case 'tool_result': {
          thinking.hidden = false;
          const status = pending.get(value.name);
          if (status) {
            status.textContent = value.result?.error || completed[value.name] || 'Done';
            if (value.result?.error) status.classList.add('error');
            pending.delete(value.name);
          } else if (value.result?.error) {
            addMessage(value.result.error, 'error');
          }
          if (value.name === 'search_restaurants' && Array.isArray(value.result) && value.result.length) {
            renderDishCards(value.result);
          }
          if (value.name === 'preview_order' && value.result.preview_id) showReview(value.result);
          if (value.name === 'add_to_cart' && !value.result.error) review.replaceChildren();
          await refresh();
          break;
        }
        case 'confirmation': showReview(value.preview, !!value.second, !!(value.budget_approved ?? value.budgetApproved)); break;
        case 'order': showOrder(value); break;
        case 'review_cancelled': review.replaceChildren(); break;
        case 'notice': addMessage(value, 'activity'); break;
        case 'done': if (!failed && isVoice) voice.finishReply(); break;
        case 'error':
          failed = true;
          thinking.hidden = true;
          addMessage(value, 'error');
          break;
      }
    }
  } catch (error) {
    if(error.name!=='AbortError')addMessage(error.message, 'error');
  } finally {
    chatAbort=null;
    thinking.hidden = true;
    for (const status of pending.values()) status.textContent = 'No result received';
    await refresh().catch(error => { $('#cart-error').textContent = error.message; });
    noteActivity();
    busy = false;
    updateControls();
  }
};

if (token) openWorkspace().catch(() => {
  sessionStorage.removeItem('twiggy-token');
  token = '';
});
