const $ = (id) => document.getElementById(id);
let me = null;
async function api(url, body) {
  const res = await fetch(url, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const data = await res.json();
  if (!res.ok) throw new Error(data.message);
  return data;
}
const field = (id, label, type = 'password') => `<label class="block text-xs text-slate-300">${label}
  <div class="cyber-input-box px-3.5 py-3 mt-1 flex gap-2"><input id="${id}" type="${type}" autocomplete="off" class="bg-transparent text-white font-semibold w-full outline-none">
  ${type === 'password' ? `<button type="button" aria-label="Show or hide password" onclick="toggleEye(this, '${id}')">👁️</button>` : ''}</div></label>`;
function toggleEye(btn, id) {
  const show = $(id).type === 'password';
  $(id).type = show ? 'text' : 'password';
  btn.textContent = show ? '🙈' : '👁️';
}
const button = (text, click) => `<button onclick="${click}" class="btn-neon-green w-full py-3.5 rounded-full font-extrabold text-sm">${text}</button>`;
let box;

function switchAuthTab(mode) {
  authMode = mode;
  const on = 'auth-tab-active py-3.5 px-3 flex items-center justify-center gap-2 text-sm font-bold';
  const off = 'py-3.5 px-3 flex items-center justify-center gap-2 text-sm font-semibold text-slate-300';
  $('tab-create').className = mode === 'create' ? on : off;
  $('tab-login').className = mode === 'create' ? off : on;
  if (mode === 'create') box.innerHTML = field('pw1', 'Password (12-50, letters and numbers)') + field('pw2', 'Confirm password') + button('Create Account', 'handleAuthSubmit()');
  else if (mode === 'login') box.innerHTML = field('uid', 'User ID', 'text') + field('pw1', 'Password') + button('Login', 'handleAuthSubmit()')
    + `<button onclick="switchAuthTab('recover')" class="w-full text-xs text-sky-300 underline">Forgot password?</button>`;
  else box.innerHTML = field('uid', 'User ID', 'text') + field('phrase', 'Recovery phrase (12 words)', 'text')
    + field('pw1', 'New password (12-50, letters and numbers)') + field('pw2', 'Confirm new password') + button('Reset Password', 'handleAuthSubmit()');
}

async function handleAuthSubmit() {
  try {
    if (authMode !== 'login' && $('pw1').value !== $('pw2').value) throw new Error('Passwords do not match');
    const password = $('pw1').value;
    if (authMode === 'create') return showSecrets(await api('/api/signup', { password }));
    if (authMode === 'recover') {
      await api('/api/recover', { userId: $('uid').value, phrase: $('phrase').value, password });
      switchAuthTab('login');
      return showToast('Password reset. Please log in.');
    }
    await api('/api/login', { userId: $('uid').value, password });
    await enterApp();
  } catch (e) { showToast(e.message, true); }
}

function showSecrets({ userId, phrase }) {
  const text = `QBTC Exchange\nUser ID: ${userId}\nRecovery phrase: ${phrase}\n`;
  box.innerHTML = `<p class="text-xs text-rose-300 font-bold">Shown only once. Your User ID can NOT be recovered. Save both now.</p>
    <div class="cyber-input-box p-3.5 text-sm text-white space-y-2 break-words">
      <div>User ID: <b class="text-neonGreen">${userId}</b></div><div>Recovery phrase: <b>${phrase}</b></div></div>
    <a id="dl" download="qbtc-${userId}.txt" class="btn-neon-blue block text-center w-full py-3 rounded-full font-bold text-sm">Download as text file</a>
    <label class="flex gap-2 text-xs text-white"><input id="saved" type="checkbox"> I have saved both</label>`
    + button('Continue', "$('saved').checked ? enterApp() : showToast('Save them and tick the box first', true)");
  $('dl').href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
}

async function enterApp() {
  me = await api('/api/me');
  box.innerHTML = '';
  $('screen-auth').classList.remove('active');
  $('main-app-container').classList.remove('hidden');
  $('bottom-nav').classList.remove('hidden');
  refresh();
  navigateTo('home');
}

async function logoutToAuth() {
  await api('/api/logout', {});
  location.reload();
}

function refresh() {
  const { balances: b, price } = me;
  APP_DATA.user.id = me.userId;
  APP_DATA.balances = {
    totalUsd: b.USDT + b.QBTC * (price || 0),
    assets: [
      { symbol: 'QBTC', name: 'Quantum Bitcoin', amount: b.QBTC, usdValue: b.QBTC * (price || 0) },
      { symbol: 'USDT', name: 'Tether USD', amount: b.USDT, usdValue: b.USDT },
    ],
  };
  renderHome();
  renderDeposit();
  renderWithdraw();
  renderHistory();
}

function renderDeposit() {
  if (!me) return;
  const coin = APP_DATA.deposit.selectedCoin;
  const c = me.config[coin];
  const address = me.addresses[c.chain] || '';
  for (const s of ['QBTC', 'USDT']) {
    $(`dep-coin-${s.toLowerCase()}`).className = 'py-3 px-4 rounded-full flex items-center justify-center gap-2.5 font-extrabold text-sm '
      + (s === coin ? 'btn-neon-green' : 'bg-[#061638]/85 border border-blue-500/45 text-white');
  }
  $('deposit-network-select').innerHTML = `<option class="bg-[#041029]">Network: ${c.network}</option>`;
  $('deposit-address-short').textContent = address ? `${address.slice(0, 14)}...${address.slice(-6)}` : 'Address not ready yet';
  $('dep-warning').innerHTML = `<div class="font-extrabold text-amber-300 text-sm">⚠️ Read before you deposit</div>
    <div>Send only <b>${coin}</b> on <b>${c.network}</b>. Other coins or networks will be lost.</div>
    <div>Minimum deposit: <b>${c.minDeposit} ${coin}</b>. Smaller amounts are not credited.</div>
    <div>Confirmations required: <b>${c.confirmations}</b></div>`;
  const qr = qrcode(0, 'M');
  qr.addData(address || '-');
  qr.make();
  const n = qr.getModuleCount();
  let d = '';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.isDark(y, x)) d += `M${x + 2} ${y + 2}h1v1h-1z`;
  $('deposit-qr-svg').setAttribute('viewBox', `0 0 ${n + 4} ${n + 4}`);
  $('deposit-qr-svg').innerHTML = `<path d="${d}" fill="#000"/>`;
}

function copyDepositAddress() {
  const address = me.addresses[me.config[APP_DATA.deposit.selectedCoin].chain];
  if (address) copyText(address, 'Address copied!');
}

async function renderHistory() {
  if (!me) return;
  const trades = market.history.map((t) => ({ ...t, type: 'trade' }));
  const items = [...await api('/api/history'), ...trades].sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .filter((i) => historyFilter === 'all' || i.type === historyFilter);
  const label = { credited: 'Completed', confirmed: 'Completed', pending: 'Pending', sending: 'Processing', broadcast: 'Sent', failed: 'Failed' };
  shownItems = items;
  $('history-list').innerHTML = items.map((i) => i.type === 'trade' ? `<div class="glass-card p-4 text-sm text-white"><b>${i.side.toUpperCase()} ${i.qty} QBTC @ ${i.price} USDT</b><div class="text-xs text-slate-400">Fee ${i.fee} ${i.fee_asset} · ${new Date(i.created_at).toLocaleString('en-IN')}</div></div>` : `<div onclick="showTx(${items.indexOf(i)})" class="glass-card p-4 flex justify-between gap-3 cursor-pointer">
    <div class="min-w-0"><div class="text-sm font-bold text-white">${i.asset} ${i.type === 'deposit' ? 'Deposit' : 'Withdrawal'}</div>
      <div class="text-xs text-slate-400">${new Date(i.created_at).toLocaleString('en-IN')}</div>
      <div class="text-xs text-slate-500 truncate">${i.txid || i.to_address}</div></div>
    <div class="text-right shrink-0"><div class="text-sm font-extrabold text-neonGreen">${i.type === 'deposit' ? '+' : '-'}${i.amount} ${i.asset}</div>
      <div class="text-xs ${['credited', 'confirmed'].includes(i.status) ? 'text-neonGreen' : 'text-amber-400'}">${i.manual ? 'Waiting for manual approval' : i.type === 'deposit' && i.status === 'failed' ? 'Below minimum' : i.status === 'refunded' ? 'Refunded' : label[i.status]}${i.type === 'deposit' && i.status === 'pending' ? ` (${i.confirmations}/${me.config[i.asset].confirmations})` : ''}</div></div></div>`).join('')
    || '<div class="glass-card p-6 text-center text-sm text-slate-400">No transactions yet.</div>';
}

window.addEventListener('DOMContentLoaded', () => {
  box = $('auth-submit-btn').parentElement;
  switchAuthTab('create');
  const warn = document.createElement('div');
  warn.id = 'dep-warning';
  warn.className = 'rounded-2xl border-2 border-amber-400 bg-amber-500/15 p-4 text-xs text-white space-y-1';
  $('screen-deposit').children[0].after(warn);
  $('screen-deposit').querySelector('p.leading-relaxed').parentElement.remove();
  const out = $('user-dropdown').querySelector('[onclick="logoutToAuth()"]');
  out.lastChild.textContent = ' Log out';
  out.insertAdjacentHTML('beforebegin', '<button onclick="openChangePassword()" class="w-full text-left px-3 py-2.5 rounded-xl text-xs font-semibold text-white">🔑 Change Password</button>');
  enterApp().catch(() => {});
  setInterval(async () => { if (me) { me = await api('/api/me'); refresh(); } }, 15000);
});

function openChangePassword() {
  toggleUserDropdown(false);
  document.body.insertAdjacentHTML('beforeend', `<div id="pw-modal" class="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-5">
    <div class="glass-card p-5 w-full max-w-sm space-y-3">${field('cur', 'Current password')}${field('new1', 'New password (12-50, letters and numbers)')}${field('new2', 'Confirm new password')}
    <p id="pw-error" class="text-xs font-bold text-rose-400"></p>${button('Change Password', 'changePassword()')}<button onclick="$('pw-modal').remove()" class="w-full text-xs text-slate-300">Cancel</button></div></div>`);
}
async function changePassword() {
  try {
    if ($('new1').value !== $('new2').value) throw new Error('Passwords do not match');
    await api('/api/change-password', { current: $('cur').value, password: $('new1').value });
    $('pw-modal').remove();
    showToast('Password changed');
  } catch (e) { $('pw-error').textContent = e.message; }
}

let market = { asks: [], bids: [], trades: [], orders: [], history: [] };
const fix = (n) => n.toLocaleString('en-US', { maximumFractionDigits: 8 });
const empty = (t) => `<div class="text-center text-xs text-slate-400 py-2">${t}</div>`;

const toUnits = (v, d) => {
  if (!/^\d*\.?\d*$/.test(v) || !/\d/.test(v)) return 0n;
  const [whole, part = ''] = v.split('.');
  return BigInt((whole || '0') + part.padEnd(d, '0').slice(0, d));
};
const fromUnits = (n, d) => {
  const t = n.toString().padStart(d + 1, '0');
  return `${t.slice(0, -d)}.${t.slice(-d)}`.replace(/\.?0+$/, '');
};
let lastEdit = 'qty';

// Any two of Price, Amount and Total fill the third
let recent = ['price', 'qty'];
function syncTrade(source) {
  if (source) recent = [source, ...recent.filter((x) => x !== source)];
  if (source === 'qty' || source === 'total') lastEdit = source;
  const buy = tradeSide === 'buy';
  const limit = tradeType === 'limit';
  const box = { price: $('trade-price-input'), qty: $('trade-amount-input'), total: $('trade-total-input') };
  box.price.disabled = !limit;
  let price = limit ? toUnits(box.price.value, 8) : 0n;
  let qty = toUnits(box.qty.value, 8);
  let total = toUnits(box.total.value, 6);
  let note = '';
  if (limit) {
    const target = ['price', 'qty', 'total'].find((x) => !recent.slice(0, 2).includes(x));
    if (target === 'total' && price && qty) box.total.value = fromUnits((total = qty * price / 10n ** 10n), 6);
    if (target === 'qty' && price && total) box.qty.value = fromUnits((qty = total * 10n ** 10n / price), 8);
    if (target === 'price' && qty && total) box.price.value = fromUnits((price = total * 10n ** 10n / qty), 8);
  } else {
    // Market order: walk the book from the best price, like a real exchange
    const levels = buy ? market.asks : market.bids;
    const byTotal = lastEdit === 'total';
    let need = Number(fromUnits(byTotal ? total : qty, byTotal ? 6 : 8));
    let gotQty = 0;
    let gotTotal = 0;
    for (const level of levels) {
      const take = Math.min(level.qty, byTotal ? need / level.price : need);
      gotQty += take;
      gotTotal += take * level.price;
      need -= byTotal ? take * level.price : take;
      if (need <= 1e-9) break;
    }
    qty = toUnits(gotQty.toFixed(8), 8);
    total = toUnits(gotTotal.toFixed(6), 6);
    (byTotal ? box.qty : box.total).value = gotQty ? fromUnits(byTotal ? qty : total, byTotal ? 8 : 6) : '';
    if (gotQty) {
      const average = gotTotal / gotQty;
      note = `Average price ≈ ${fix(+average.toFixed(8))} USDT`;
      if (Math.abs(average / levels[0].price - 1) > 0.02) note += '<br><b class="text-amber-300">⚠️ Price moves more than 2% for this size</b>';
      if (need > 1e-6) note += '<br><b class="text-amber-300">Not enough orders: the rest will be cancelled</b>';
    }
  }
  const pay = Number(fromUnits(total, 6));
  const amount = Number(fromUnits(qty, 8));
  const approx = limit ? '' : '≈ ';
  const empty = !limit && !(buy ? market.asks : market.bids).length;
  $('trade-summary').innerHTML = empty ? 'No orders in the book. Use a limit order.' : !amount ? (limit ? 'Fill any two boxes' : 'Enter an amount or a total') : (buy
    ? `Fee 0.1%: ${fix(pay / 1000)} USDT<br>You pay: <b>${approx}${fix(pay * 1.001)} USDT</b><br>You receive: <b class="text-neonGreen">${approx}${fix(amount)} QBTC</b>`
    : `Fee 0.1%: ${fix(amount / 1000)} QBTC<br>You pay: <b>${approx}${fix(amount * 1.001)} QBTC</b><br>You receive: <b class="text-neonGreen">${approx}${fix(pay)} USDT</b>`) + (note ? '<br>' + note : '');
}
function setPercent(percent) {
  if (tradeSide === 'buy') {
    $('trade-total-input').value = fromUnits(toUnits(me.balances.USDT.toFixed(6), 6) * BigInt(percent) * 10n / 1001n, 6);
    syncTrade('total');
  } else {
    $('trade-amount-input').value = fromUnits(toUnits(me.balances.QBTC.toFixed(8), 8) * BigInt(percent) * 10n / 1001n, 8);
    syncTrade('qty');
  }
}
function fillTradePrice(price) {
  if (tradeType !== 'limit') return;
  $('trade-price-input').value = price.toFixed(8).replace(/\.?0+$/, '');
  syncTrade();
}
let bookView = 'both';
function setBookView(view) { bookView = view; renderOrderBook(); }
function renderOrderBook() {
  if (!$('book')) return;
  const row = (o, buy) => `<div onclick="fillTradePrice(${o.price})" class="grid grid-cols-3 py-1 cursor-pointer"><b class="${buy ? 'text-neonGreen' : 'text-[#ff4d6d]'}">${fix(o.price)}</b><span class="text-right text-white">${fix(o.qty)}</span><span class="text-right text-slate-300">${fix(o.total)}</span></div>`;
  const size = bookView === 'both' ? 3 : 6;
  const asks = bookView === 'buy' ? '' : market.asks.slice(0, size).reverse().map((o) => row(o, false)).join('') || empty('No sell orders');
  const bids = bookView === 'sell' ? '' : market.bids.slice(0, size).map((o) => row(o, true)).join('') || empty('No buy orders');
  const tab = (view, label, color) => `<button onclick="setBookView('${view}')" class="px-4 py-1.5 rounded-full border text-xs font-bold ${color} ${bookView === view ? 'bg-blue-500/30 border-sky-300' : 'border-blue-500/30'}">${label}</button>`;
  $('book').innerHTML = `<div class="flex gap-2 mb-2">${tab('both', 'All', 'text-white')}${tab('buy', 'Buy', 'text-neonGreen')}${tab('sell', 'Sell', 'text-[#ff4d6d]')}</div>
    <div class="grid grid-cols-3 text-xs text-slate-400 pb-1"><span>Price (USDT)</span><span class="text-right">QBTC</span><span class="text-right">Total (USDT)</span></div>
    <div class="text-sm tabular-nums">${asks}${bookView === 'both' ? '<div class="border-t border-blue-500/40 my-1"></div>' : ''}${bids}</div>`;
}
async function loadMarket() {
  if (!me) return;
  market = await api('/api/market');
  const last = market.trades[0]?.price;
  APP_DATA.market.price = last || APP_DATA.market.price;
  $('trade-live-price').textContent = last ? `$${fix(last)}` : '—';
  $('trade-avail-usdt').textContent = `${fix(me.balances.USDT)} USDT`;
  $('trade-avail-qbtc').textContent = `${fix(me.balances.QBTC)} QBTC`;
  $('trade-locked').textContent = `In open orders: ${fix(me.locked.USDT || 0)} USDT, ${fix(me.locked.QBTC || 0)} QBTC`;
  renderOrderBook();
  syncTrade();
  $('recent-trades').innerHTML = market.trades.map((t) => `<div class="grid grid-cols-3 text-xs py-1 tabular-nums">
    <span class="${t.side === 'buy' ? 'text-neonGreen' : 'text-[#ff4d6d]'} font-bold">${fix(t.price)}</span><span class="text-center text-white">${fix(t.qty)}</span>
    <span class="text-right text-slate-400">${new Date(t.created_at).toLocaleTimeString('en-IN')}</span></div>`).join('') || empty('No trades yet');
  $('my-orders').innerHTML = market.orders.map((o) => `<div class="flex justify-between items-center text-xs py-1.5 text-white">
    <span><b class="${o.side === 'buy' ? 'text-neonGreen' : 'text-[#ff4d6d]'}">${o.side.toUpperCase()}</b> ${fix(o.qty - o.filled)} QBTC @ ${fix(o.price)}</span>
    <span class="flex gap-3"><button onclick="editOrder(${o.id})" class="text-sky-300 underline">Edit</button><button onclick="cancelOrder(${o.id})" class="text-rose-300 underline">Cancel</button></span></div>`).join('') || empty('No open orders');
}
async function refreshAll() {
  me = await api('/api/me');
  refresh();
  await loadMarket();
}
async function submitTradeOrder() {
  const btn = $('trade-submit-btn');
  btn.disabled = true;
  try {
    const byTotal = tradeType === 'market' && lastEdit === 'total';
    const r = await api('/api/orders', { side: tradeSide, type: tradeType, price: $('trade-price-input').value,
      ...(byTotal ? { total: $('trade-total-input').value } : { quantity: $('trade-amount-input').value }) });
    $('trade-amount-input').value = $('trade-total-input').value = '';
    showToast(r.status === 'open' ? `Order placed, filled ${r.filled} QBTC` : `Order ${r.status}, filled ${r.filled} QBTC`);
    await refreshAll();
  } catch (e) { showToast(e.message, true); }
  btn.disabled = false;
}
async function cancelOrder(id) {
  try { await api('/api/orders/cancel', { id }); await refreshAll(); } catch (e) { showToast(e.message, true); }
}
const card = (title, id) => `<div class="glass-card p-4"><div class="text-sm font-extrabold text-white mb-1">${title}</div><div id="${id}"></div></div>`;

window.addEventListener('DOMContentLoaded', () => {
  document.head.insertAdjacentHTML('beforeend', '<style>#toast-container{z-index:100}</style>');
  $('home-assets-list').parentElement.insertAdjacentHTML('afterend', card('Recent Trades (Price · QBTC · Time)', 'recent-trades'));
  $('screen-trade').insertAdjacentHTML('beforeend', card('My Open Orders', 'my-orders'));
  $('trade-live-price').nextElementSibling?.remove(); // fake 24h change badge
  setInterval(() => loadMarket().catch(() => {}), 4000);
  setTimeout(() => loadMarket().catch(() => {}), 1000);
});

function editOrder(id) {
  const o = market.orders.find((x) => String(x.id) === String(id));
  document.body.insertAdjacentHTML('beforeend', `<div id="edit-modal" class="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-5">
    <div class="glass-card p-5 w-full max-w-sm space-y-3">${field('ed-price', 'New price (USDT)', 'number')}${field('ed-qty', 'New quantity (QBTC)', 'number')}
    ${button('Update Order', `saveOrder(${id})`)}<button onclick="$('edit-modal').remove()" class="w-full text-xs text-slate-300">Close</button></div></div>`);
  $('ed-price').value = o.price;
  $('ed-qty').value = +(o.qty - o.filled).toFixed(8);
}
async function saveOrder(id) {
  try {
    await api('/api/orders/edit', { id, price: $('ed-price').value, quantity: $('ed-qty').value });
    $('edit-modal').remove();
    showToast('Order updated');
    await refreshAll();
  } catch (e) { showToast(e.message, true); }
}

let wdCoin = 'USDT';
function selectWithdrawCoin(coin) {
  wdCoin = coin;
  $('wd-address-input').value = $('wd-amount-input').value = '';
  renderWithdraw();
}
function selectWithdrawNetwork() {}
function renderWithdraw() {
  if (!me) return;
  const c = me.config[wdCoin];
  for (const s of ['QBTC', 'USDT']) {
    $(`wd-coin-${s.toLowerCase()}`).className = 'py-3 px-4 rounded-full flex items-center justify-center gap-2.5 font-extrabold text-sm '
      + (s === wdCoin ? 'btn-neon-green' : 'bg-[#061638]/85 border border-blue-500/45 text-white');
  }
  $('wd-net-bep20').style.display = 'none';
  $('wd-net-polygon').textContent = c.network;
  $('wd-available-text').textContent = `${me.balances[wdCoin]} ${wdCoin}`;
  updateWithdrawSummary();
}
function updateWithdrawSummary() {
  if (!me) return;
  const fee = me.config[wdCoin].withdrawFee;
  const amount = Number($('wd-amount-input').value) || 0;
  $('wd-fee-text').textContent = `${fee} ${wdCoin}`;
  if (!$('wd-fee-help')) $('wd-fee-text').parentElement.insertAdjacentHTML('afterend', '<p id="wd-fee-help" class="text-[11px] text-slate-300 leading-relaxed py-1"></p>');
  $('wd-fee-help').textContent = `Withdrawals above ${me.config[wdCoin].reviewLimit} ${wdCoin} in 24 hours need manual approval. A fixed fee of ${fee} ${wdCoin} is taken from the amount you enter. Example: withdraw 10 ${wdCoin} and ${+(10 - fee).toFixed(8)} ${wdCoin} reaches your wallet. There is no minimum limit; the amount only has to be more than the fee.`;
  $('wd-receive-text').textContent = `${+Math.max(0, amount - fee).toFixed(8)} ${wdCoin}`;
}
function setWithdrawMax() {
  $('wd-amount-input').value = me.balances[wdCoin];
  updateWithdrawSummary();
}
function submitWithdrawal() {
  const address = $('wd-address-input').value.trim();
  const amount = $('wd-amount-input').value.trim();
  const fee = me.config[wdCoin].withdrawFee;
  if (!address) { $('wd-address-input').focus(); return showToast('Please enter a wallet address', true); }
  if (!(Number(amount) > 0)) return showToast('Please enter an amount', true);
  if (Number(amount) > me.balances[wdCoin]) return showToast(`Insufficient balance. Available: ${me.balances[wdCoin]} ${wdCoin}`, true);
  if (Number(amount) <= fee) return showToast(`Amount must be more than the ${fee} ${wdCoin} network fee`, true);
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  const line = (label, id) => `<div class="flex justify-between gap-3"><span class="text-slate-400">${label}</span><b id="${id}" class="text-right break-all"></b></div>`;
  document.body.insertAdjacentHTML('beforeend', `<div id="wd-modal" class="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-5">
    <div class="glass-card p-5 w-full max-w-sm space-y-3 text-xs text-white">
    <div class="text-base font-extrabold">Confirm Withdrawal</div>
    ${line('Network', 'm-net')}${line('To', 'm-to')}${line('Amount', 'm-amt')}${line('Network fee', 'm-fee')}${line('You receive', 'm-get')}
    <p class="text-amber-300">Check the address carefully. A sent withdrawal cannot be reversed.</p>
    ${field('m-pass', 'Enter your password to confirm')}<p id="m-error" class="font-bold text-rose-400"></p>
    ${button('Confirm Withdrawal', 'confirmWithdrawal(this)')}<button onclick="$('wd-modal').remove()" class="w-full text-slate-300">Cancel</button></div></div>`);
  const values = { 'm-net': me.config[wdCoin].network, 'm-to': address, 'm-amt': `${amount} ${wdCoin}`, 'm-fee': `${fee} ${wdCoin}`, 'm-get': `${+(amount - fee).toFixed(8)} ${wdCoin}` };
  for (const [id, text] of Object.entries(values)) $(id).textContent = text;
  $('wd-modal').dataset.body = JSON.stringify({ asset: wdCoin, address, amount, requestId });
}
async function confirmWithdrawal(btn) {
  if (!$('m-pass').value) return ($('m-error').textContent = 'Please enter your password');
  btn.disabled = true;
  try {
    await api('/api/withdraw', { ...JSON.parse($('wd-modal').dataset.body), password: $('m-pass').value });
    $('wd-modal').remove();
    $('wd-amount-input').value = $('wd-address-input').value = '';
    showToast('Withdrawal requested. Track it in History');
    await refreshAll();
  } catch (e) {
    if ($('m-error')) $('m-error').textContent = e.message;
    btn.disabled = false;
  }
}

const originalTradeType = setTradeType;
setTradeType = (type) => {
  originalTradeType(type);
  $('trade-price-input').value = '';
  $('trade-price-input').placeholder = type === 'limit' ? 'Enter price' : 'Market price';
};
window.addEventListener('DOMContentLoaded', () => {
  for (const id of ['trade-price-input', 'trade-amount-input', 'wd-amount-input']) $(id).value = '';
  $('trade-price-input').placeholder = 'Enter price';
  $('trade-amount-input').placeholder = 'Quantity (QBTC)';
  $('screen-withdraw').querySelector('[onclick="simulateQrScan()"]')?.remove();
  $('screen-trade').children[0].insertAdjacentHTML('afterend', `<div class="rounded-2xl border border-sky-400 bg-blue-500/15 p-3 text-xs text-white">
    <b class="text-sm">Trading fee: 0.1% for buyer and 0.1% for seller</b><br>Buyer pays the fee in USDT on top of the order. Seller pays it in QBTC on top of the order.</div>`);
});

const originalTradeSide = setTradeSide;
setTradeSide = (side) => { originalTradeSide(side); syncTrade(); };
const clearedTradeType = setTradeType;
setTradeType = (type) => { clearedTradeType(type); syncTrade(); };
window.addEventListener('DOMContentLoaded', () => {
  $('order-book-rows').parentElement.innerHTML = '<div id="book"></div>';
  for (const id of ['trade-price-input', 'trade-amount-input']) {
    $(id).step = 'any';
    $(id).parentElement.querySelectorAll('[onclick^="stepTradeInput"]').forEach((b) => b.remove());
  }
  $('trade-amount-input').parentElement.insertAdjacentHTML('afterend', `
    <label class="block text-xs text-slate-300 mt-2">Total (USDT)<div class="cyber-input-box px-3.5 py-3 mt-1">
      <input id="trade-total-input" type="number" step="any" inputmode="decimal" placeholder="Spend or receive in USDT" class="bg-transparent text-white font-bold w-full outline-none"></div></label>
    <div class="grid grid-cols-4 gap-2 mt-2">${[25, 50, 75, 100].map((p) => `<button type="button" onclick="setPercent(${p})" class="py-1.5 rounded-full border border-blue-500/45 text-xs font-bold text-white">${p === 100 ? 'Max' : p + '%'}</button>`).join('')}</div>
    <div id="trade-summary" class="text-xs text-slate-300 mt-2 leading-relaxed"></div><div id="trade-locked" class="text-[11px] text-slate-400"></div>`);
  $('trade-price-input').addEventListener('input', () => syncTrade('price'));
  $('trade-amount-input').addEventListener('input', () => syncTrade('qty'));
  $('trade-total-input').addEventListener('input', () => syncTrade('total'));
});

let shownItems = [];
function showTx(n) {
  const i = shownItems[n];
  document.body.insertAdjacentHTML('beforeend', `<div id="tx-modal" class="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-5">
    <div class="glass-card p-5 w-full max-w-sm space-y-3 text-xs text-white"><div class="text-base font-extrabold">Transaction Details</div><div id="tx-rows" class="space-y-2"></div>
    ${i.explorer ? `<a href="${encodeURI(i.explorer)}" target="_blank" rel="noopener noreferrer" class="btn-neon-blue block text-center py-3 rounded-full font-bold">View on Blockchain</a>` : ''}
    <button onclick="$('tx-modal').remove()" class="w-full text-slate-300">Close</button></div></div>`);
  const rows = { Type: i.type === 'deposit' ? 'Deposit' : 'Withdrawal', Amount: `${i.amount} ${i.asset}`,
    Fee: i.type === 'withdraw' ? `${i.fee} ${i.asset}` : '', To: i.to_address, 'Transaction ID': i.txid || 'Not sent yet',
    Status: i.manual ? 'Waiting for manual approval' : i.status, Date: new Date(i.created_at).toLocaleString('en-IN') };
  for (const [name, value] of Object.entries(rows)) {
    if (!value) continue;
    const row = document.createElement('div');
    row.innerHTML = `<div class="text-slate-400">${name}</div><b class="break-all"></b>`;
    row.lastChild.textContent = value;
    $('tx-rows').append(row);
  }
  if (i.asset === 'QBTC' && i.txid) {
    api(`/api/tx?txid=${encodeURIComponent(i.txid)}`).then((t) => {
      const info = document.createElement('div');
      info.className = 'rounded-xl border border-blue-500/45 p-3 space-y-1 break-all';
      info.textContent = `Verified by QBTC node · Confirmations: ${t.confirmations} · Block: ${t.block ?? 'waiting'} ${t.blockHash ?? ''}`;
      $('tx-rows')?.append(info);
    }).catch((e) => showToast(e.message, true));
  }
}

// Deposit: show the rules first, then the address
let depositAgreed = false;
function renderGate() {
  if (!me || !$('dep-gate')) return;
  $('screen-deposit').classList.toggle('gated', !depositAgreed);
  const line = (coin) => `<div class="grid grid-cols-2 py-4 border-t border-blue-500/30 text-2xl font-extrabold"><span>${coin}</span><span class="text-right text-neonGreen">${me.config[coin].minDeposit}</span></div>`;
  $('dep-gate').innerHTML = depositAgreed ? '' : `<div class="rounded-2xl border-2 border-amber-400 bg-amber-500/15 p-4 text-sm font-bold text-white">⚠️ Send only QBTC on its native chain and only USDT on ${me.config.USDT.network}. Anything else is lost.</div>
    <div class="glass-card p-5 text-white"><div class="text-xl font-extrabold text-center pb-3">Minimum Deposit</div>
    <div class="grid grid-cols-2 pb-2 text-xs text-slate-400"><span>Coin</span><span class="text-right">Amount</span></div>${line('QBTC')}${line('USDT')}
    <p class="text-xs text-amber-300 pt-3">Smaller deposits are NOT credited.</p></div>
    ${button('I Agree — Show Address', 'agreeDeposit()')}`;
}
function agreeDeposit() { depositAgreed = true; renderGate(); renderDeposit(); }
const plainDeposit = renderDeposit;
renderDeposit = () => { plainDeposit(); renderGate(); };
const plainNavigate = navigateTo;
navigateTo = (screen) => { if (screen === 'deposit') depositAgreed = false; plainNavigate(screen); renderGate(); };
window.addEventListener('DOMContentLoaded', () => {
  document.head.insertAdjacentHTML('beforeend', '<style>.gated>*:not(#dep-gate):not(:first-child){display:none!important}#dep-gate{display:flex;flex-direction:column;gap:12px}</style>');
  const screen = $('screen-deposit');
  screen.children[0].insertAdjacentHTML('afterend', '<div id="dep-gate"></div>');
});
