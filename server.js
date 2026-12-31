const path = require('path');
const crypto = require('crypto');
const argon2 = require('argon2');
const { Pool } = require('pg');
const { Wallet, HDNodeWallet } = require('ethers');
const app = require('fastify')({ logger: true, trustProxy: 1 });
const env = process.env;
const db = new Pool({ connectionString: env.DATABASE_URL });
const CONFIG = {
  QBTC: { network: 'QBTC Native Chain', chain: 'qbtc', decimals: 8, confirmations: 30, minDeposit: 20, withdrawFee: 0.5 },
  USDT: { network: 'Polygon (Amoy testnet)', chain: 'polygon', decimals: 6, confirmations: 30, minDeposit: 2, withdrawFee: 0.1 },
};
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const fail = (code, message) => Object.assign(new Error(message), { statusCode: code });
const clean = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
const newCode = () => {
  const c = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  const g = () => Array.from({ length: 4 }, () => c[crypto.randomInt(c.length)]).join('');
  return `QB-${g()}-${g()}`;
};
const checkPassword = (p) => {
  if (typeof p !== 'string' || !/^(?=.*[A-Za-z])(?=.*\d).{12,50}$/.test(p)) throw fail(400, 'Password must be 12-50 characters with letters and numbers');
};
const attempts = new Map(); // wrong passwords per User ID
async function guard(userId, verify) {
  const a = attempts.get(userId);
  if (a && a.count >= 5 && Date.now() < a.until) throw fail(429, 'Too many wrong attempts. Try again in 15 minutes');
  if (await verify()) return attempts.delete(userId);
  attempts.set(userId, { count: a && Date.now() < a.until ? a.count + 1 : 1, until: Date.now() + 900000 });
  throw fail(401, 'Wrong User ID or password / recovery phrase');
}
async function startSession(req, reply, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await db.query("INSERT INTO sessions VALUES ($1,$2,now()+interval '1 day')", [sha(token), userId]);
  reply.setCookie('sid', token, { path: '/', httpOnly: true, sameSite: 'strict', secure: 'auto', maxAge: 86400 });
}
async function currentUser(req) {
  const r = await db.query(
    'SELECT u.id, u.user_code FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now() AND NOT u.blocked',
    [sha(req.cookies.sid || '')]);
  if (!r.rows[0]) throw fail(401, 'Please log in');
  return r.rows[0];
}
async function qbtc(method, params = []) {
  const auth = Buffer.from(`${env.QBTC_RPC_USER}:${env.QBTC_RPC_PASSWORD}`).toString('base64');
  const res = await fetch(env.QBTC_RPC_URL, {
    method: 'POST', headers: { authorization: `Basic ${auth}` },
    body: JSON.stringify({ id: 1, method, params }), signal: AbortSignal.timeout(10000),
  });
  const data = await res.json();
  if (data.error) throw Object.assign(new Error(data.error.message), { rpc: true });
  return data.result;
}
async function lockedBalances(userId) {
  const rows = (await db.query("SELECT asset,balance FROM accounts WHERE user_id=$1 AND kind='locked'", [userId])).rows;
  return Object.fromEntries(rows.map((r) => [r.asset, Number(r.balance) / 10 ** CONFIG[r.asset].decimals]));
}
async function addresses(user) {
  const read = async () => Object.fromEntries((await db.query(
    'SELECT chain,address FROM deposit_addresses WHERE user_id=$1', [user.id])).rows.map((r) => [r.chain, r.address]));
  const have = await read();
  const save = (chain, address, index) => db.query(
    'INSERT INTO deposit_addresses(user_id,chain,address,child_index) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
    [user.id, chain, address, index]);
  const make = {
    polygon: async () => save('polygon', HDNodeWallet.fromExtendedKey(env.EVM_XPUB).deriveChild(Number(user.id)).address, user.id),
    qbtc: async () => save('qbtc', await qbtc('getnewaddress', [user.user_code]), null),
  };
  for (const chain of Object.keys(make)) {
    if (!have[chain]) await make[chain]().catch((e) => app.log.error(e, `${chain} address not created`));
  }
  return read();
}

async function main() {
  await app.register(require('@fastify/cookie'));
  await app.register(require('@fastify/rate-limit'), { global: false });
  await app.register(require('@fastify/static'), { root: path.join(__dirname, 'public') });
  const limited = { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } };

  app.post('/api/signup', limited, async (req, reply) => {
    const { password } = req.body || {};
    checkPassword(password);
    const phrase = Wallet.createRandom().mnemonic.phrase;
    const code = newCode();
    const client = await db.connect();
    let id;
    try {
      await client.query('BEGIN');
      id = (await client.query('INSERT INTO users(user_code,password_hash,recovery_hash) VALUES($1,$2,$3) RETURNING id',
        [code, await argon2.hash(password), await argon2.hash(phrase)])).rows[0].id;
      await client.query(`INSERT INTO accounts(user_id,asset,kind)
        SELECT $1,a,k FROM unnest(ARRAY['QBTC','USDT']) a, unnest(ARRAY['available','locked']) k`, [id]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await startSession(req, reply, id);
    return { userId: code, phrase };
  });

  app.post('/api/login', limited, async (req, reply) => {
    const { userId, password } = req.body || {};
    const u = (await db.query('SELECT * FROM users WHERE user_code=$1', [clean(userId).toUpperCase()])).rows[0];
    await guard(clean(userId), async () => u && argon2.verify(u.password_hash, String(password)));
    await startSession(req, reply, u.id);
    return { ok: true };
  });

  // Forgot password: reset with User ID + recovery phrase
  app.post('/api/recover', limited, async (req) => {
    const { userId, phrase, password } = req.body || {};
    checkPassword(password);
    const u = (await db.query('SELECT * FROM users WHERE user_code=$1', [clean(userId).toUpperCase()])).rows[0];
    await guard(clean(userId), async () => u && argon2.verify(u.recovery_hash, clean(phrase)));
    await db.query('UPDATE users SET password_hash=$1 WHERE id=$2', [await argon2.hash(password), u.id]);
    await db.query('DELETE FROM sessions WHERE user_id=$1', [u.id]);
    return { ok: true };
  });

  app.post('/api/change-password', limited, async (req) => {
    const user = await currentUser(req);
    const { current, password } = req.body || {};
    checkPassword(password);
    const u = (await db.query('SELECT password_hash FROM users WHERE id=$1', [user.id])).rows[0];
    if (!(await argon2.verify(u.password_hash, String(current)))) throw fail(400, 'Current password is wrong');
    await db.query('UPDATE users SET password_hash=$1 WHERE id=$2', [await argon2.hash(password), user.id]);
    await db.query('DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2', [user.id, sha(req.cookies.sid)]);
    return { ok: true };
  });

  app.get('/api/history', async (req) => {
    const user = await currentUser(req);
    return (await db.query(`SELECT 'deposit' AS type,asset,txid,NULL AS to_address,amount,0 AS fee,confirmations,status,created_at,false AS manual FROM deposits WHERE user_id=$1 UNION ALL SELECT 'withdraw',asset,txid,to_address,amount,fee,0,status,created_at,status='pending' AND NOT approved AND (review OR (SELECT value FROM settings WHERE key='withdrawals_manual')='true') FROM withdrawals WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50`, [user.id])).rows
      .map((d) => ({ ...d, fee: Number(d.fee) / 10 ** CONFIG[d.asset].decimals, explorer: d.txid && (d.asset === 'USDT' ? env.EXPLORER_POLYGON || 'https://amoy.polygonscan.com/tx/' : d.asset === 'USDT') && (env.EXPLORER_POLYGON || 'https://amoy.polygonscan.com/tx/') + d.txid, amount: Number(d.amount) / 10 ** CONFIG[d.asset].decimals }));
  });

  // QBTC has no working public explorer, so show what our own node knows
  app.get('/api/tx', async (req) => {
    const user = await currentUser(req);
    const txid = String(req.query.txid || '');
    const own = await db.query("SELECT 1 FROM deposits WHERE user_id=$1 AND txid=$2 AND asset='QBTC' UNION SELECT 1 FROM withdrawals WHERE user_id=$1 AND txid=$2 AND asset='QBTC'", [user.id, txid]);
    if (!own.rows[0]) throw fail(404, 'Transaction not found');
    const t = await qbtc('gettransaction', [txid]);
    return { confirmations: t.confirmations, block: t.blockheight ?? null, blockHash: t.blockhash ?? null };
  });

  app.post('/api/logout', async (req, reply) => {
    await db.query('DELETE FROM sessions WHERE token_hash=$1', [sha(req.cookies.sid || '')]);
    reply.clearCookie('sid', { path: '/' });
    return { ok: true };
  });

  app.get('/api/me', async (req) => {
    const user = await currentUser(req);
    const rows = (await db.query("SELECT asset,balance FROM accounts WHERE user_id=$1 AND kind='available'", [user.id])).rows;
    const balances = Object.fromEntries(rows.map((r) => [r.asset, Number(r.balance) / 10 ** CONFIG[r.asset].decimals]));
    const last = (await db.query('SELECT price FROM trades ORDER BY id DESC LIMIT 1')).rows[0];
    return { userId: user.user_code, balances, price: last ? Number(last.price) / 1e8 : null, locked: await lockedBalances(user.id),
      addresses: await addresses(user), config: CONFIG };
  });

  await require('./trade')({ app, db, currentUser });
  await require('./stats')({ db, qbtc, log: app.log });
  const sweepJobs = await require('./sweep')({ db, CONFIG, log: app.log });
  const manualJobs = await require('./manual')({ db, qbtc, log: app.log });
  const jobs = async () => { await sweepJobs(); await manualJobs(); };
  await require('./withdraw')({ app, db, currentUser, CONFIG, qbtc, jobs });
  await app.listen({ port: 3000, host: '0.0.0.0' });
  require('./worker')({ db, CONFIG, qbtc, log: app.log });
}
main().catch((e) => { app.log.error(e); process.exit(1); });
