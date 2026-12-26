const $ = (id) => document.getElementById(id);
let me = null;
async function api(url, body) {
  const res = await fetch(url, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const data = await res.json();
  if (!res.ok) throw new Error(data.message);
  return data;
}
const field = (id, label, type = 'password') => `<label class="block text-xs text-slate-300">${label}
  <div class="cyber-input-box px-3.5 py-3 mt-1"><input id="${id}" type="${type}" autocomplete="off" class="bg-transparent text-white font-semibold w-full outline-none"></div></label>`;
const button = (text, click) => `<button onclick="${click}" class="btn-neon-green w-full py-3.5 rounded-full font-extrabold text-sm">${text}</button>`;
let box;

function switchAuthTab(mode) {
  authMode = mode;
  const on = 'auth-tab-active py-3.5 px-3 flex items-center justify-center gap-2 text-sm font-bold';
  const off = 'py-3.5 px-3 flex items-center justify-center gap-2 text-sm font-semibold text-slate-300';
  $('tab-create').className = mode === 'create' ? on : off;
  $('tab-login').className = mode === 'create' ? off : on;
  if (mode === 'create') box.innerHTML = field('pw1', 'Password (10+ characters)') + field('pw2', 'Password dobara') + button('Create Account', 'handleAuthSubmit()');
  else if (mode === 'login') box.innerHTML = field('uid', 'User ID', 'text') + field('pw1', 'Password') + button('Login', 'handleAuthSubmit()')
    + `<button onclick="switchAuthTab('recover')" class="w-full text-xs text-sky-300 underline">Password bhool gaye?</button>`;
  else box.innerHTML = field('uid', 'User ID', 'text') + field('phrase', 'Recovery phrase (12 words)', 'text')
    + field('pw1', 'Naya password') + field('pw2', 'Naya password dobara') + button('Reset Password', 'handleAuthSubmit()');
}

async function handleAuthSubmit() {
  try {
    if (authMode !== 'login' && $('pw1').value !== $('pw2').value) throw new Error('Dono password same nahi hain');
    const password = $('pw1').value;
    if (authMode === 'create') return showSecrets(await api('/api/signup', { password }));
    if (authMode === 'recover') {
      await api('/api/recover', { userId: $('uid').value, phrase: $('phrase').value, password });
      switchAuthTab('login');
      return showToast('Password badal gaya, ab login karein');
    }
    await api('/api/login', { userId: $('uid').value, password });
    await enterApp();
  } catch (e) { showToast(e.message, true); }
}

function showSecrets({ userId, phrase }) {
  const text = `QBTC Exchange\nUser ID: ${userId}\nRecovery phrase: ${phrase}\n`;
  box.innerHTML = `<p class="text-xs text-rose-300 font-bold">Ye sirf ek baar dikhega. User ID recover NAHI ho sakti. Dono save karke rakhein.</p>
    <div class="cyber-input-box p-3.5 text-sm text-white space-y-2 break-words">
      <div>User ID: <b class="text-neonGreen">${userId}</b></div><div>Recovery phrase: <b>${phrase}</b></div></div>
    <a id="dl" download="qbtc-${userId}.txt" class="btn-neon-blue block text-center w-full py-3 rounded-full font-bold text-sm">Text file download karein</a>
    <label class="flex gap-2 text-xs text-white"><input id="saved" type="checkbox"> Maine dono save kar liye hain</label>`
    + button('Continue', "$('saved').checked ? enterApp() : showToast('Pehle save karke tick karein', true)");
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
  $('deposit-address-short').textContent = address ? `${address.slice(0, 14)}...${address.slice(-6)}` : 'Address abhi nahi bana';
  $('screen-deposit').querySelector('p.leading-relaxed').innerHTML =
    `<b>Minimum deposit: ${c.minDeposit} ${coin}</b><br>${c.confirmations} confirmations zaroori.<br>Sirf ${c.network} se bhejein.`;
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

// Agle part tak nakli data band
function renderOrderBook() {}
function renderWithdraw() {}
function renderHistory() {}

window.addEventListener('DOMContentLoaded', () => {
  box = $('auth-submit-btn').parentElement;
  switchAuthTab('create');
  for (const s of ['trade', 'withdraw', 'history']) {
    $(`screen-${s}`).innerHTML = '<div class="glass-card p-6 text-center text-sm text-slate-200">Ye page agle part mein judega.</div>';
  }
  enterApp().catch(() => {});
  setInterval(async () => { if (me) { me = await api('/api/me'); refresh(); } }, 15000);
});
