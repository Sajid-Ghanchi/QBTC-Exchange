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
  if (mode === 'create') box.innerHTML = field('pw1', 'Password (10+ characters)') + field('pw2', 'Confirm password') + button('Create Account', 'handleAuthSubmit()');
  else if (mode === 'login') box.innerHTML = field('uid', 'User ID', 'text') + field('pw1', 'Password') + button('Login', 'handleAuthSubmit()')
    + `<button onclick="switchAuthTab('recover')" class="w-full text-xs text-sky-300 underline">Forgot password?</button>`;
  else box.innerHTML = field('uid', 'User ID', 'text') + field('phrase', 'Recovery phrase (12 words)', 'text')
    + field('pw1', 'New password') + field('pw2', 'Confirm new password') + button('Reset Password', 'handleAuthSubmit()');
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

// Trade and withdraw come in the next parts
function renderOrderBook() {}
function renderWithdraw() {}
async function renderHistory() {
  if (!me) return;
  const items = (await api('/api/history')).filter((i) => historyFilter === 'all' || i.type === historyFilter);
  const label = { credited: 'Completed', pending: 'Pending', failed: 'Below minimum' };
  $('history-list').innerHTML = items.map((i) => `<div class="glass-card p-4 flex justify-between gap-3">
    <div class="min-w-0"><div class="text-sm font-bold text-white">${i.asset} Deposit</div>
      <div class="text-xs text-slate-400">${new Date(i.created_at).toLocaleString('en-IN')}</div>
      <div class="text-xs text-slate-500 truncate">${i.txid}</div></div>
    <div class="text-right shrink-0"><div class="text-sm font-extrabold text-neonGreen">+${i.amount} ${i.asset}</div>
      <div class="text-xs ${i.status === 'credited' ? 'text-neonGreen' : 'text-amber-400'}">${label[i.status]}${i.status === 'pending' ? ` (${i.confirmations}/${me.config[i.asset].confirmations})` : ''}</div></div></div>`).join('')
    || '<div class="glass-card p-6 text-center text-sm text-slate-400">No transactions yet.</div>';
}

window.addEventListener('DOMContentLoaded', () => {
  box = $('auth-submit-btn').parentElement;
  switchAuthTab('create');
  for (const s of ['trade', 'withdraw']) {
    $(`screen-${s}`).innerHTML = '<div class="glass-card p-6 text-center text-sm text-slate-200">Coming soon.</div>';
  }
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
    <div class="glass-card p-5 w-full max-w-sm space-y-3">${field('cur', 'Current password')}${field('new1', 'New password')}${field('new2', 'Confirm new password')}
    ${button('Change Password', 'changePassword()')}<button onclick="$('pw-modal').remove()" class="w-full text-xs text-slate-300">Cancel</button></div></div>`);
}
async function changePassword() {
  try {
    if ($('new1').value !== $('new2').value) throw new Error('Passwords do not match');
    await api('/api/change-password', { current: $('cur').value, password: $('new1').value });
    $('pw-modal').remove();
    showToast('Password changed');
  } catch (e) { showToast(e.message, true); }
}
