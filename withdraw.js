const argon2 = require('argon2');
const { ZeroAddress, JsonRpcProvider, Wallet, Contract, Transaction, isAddress, parseUnits } = require('ethers');

module.exports = async ({ app, db, currentUser, CONFIG, qbtc, jobs }) => {
  const env = process.env;
  const fail = (message) => Object.assign(new Error(message), { statusCode: 400 });
  const provider = env.POLYGON_RPC_URL && new JsonRpcProvider(env.POLYGON_RPC_URL);
  const hot = provider && env.HOT_WALLET_KEY && new Wallet(env.HOT_WALLET_KEY, provider);
  const token = hot && new Contract(env.USDT_CONTRACT, ['function transfer(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)'], hot);
  const enabled = async () => (await db.query("SELECT value FROM settings WHERE key='withdrawals_enabled'")).rows[0].value === 'true';

  await db.query('ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS request_id TEXT UNIQUE, ADD COLUMN IF NOT EXISTS raw_tx TEXT');
  const wrong = new Map(); // wrong password attempts per user
  async function checkPassword(userId, password) {
    const a = wrong.get(userId);
    if (a && a.count >= 5 && Date.now() < a.until) throw fail('Too many wrong passwords. Try again in 15 minutes');
    const u = (await db.query('SELECT password_hash FROM users WHERE id=$1', [userId])).rows[0];
    if (await argon2.verify(u.password_hash, String(password || ''))) return wrong.delete(userId);
    wrong.set(userId, { count: a && Date.now() < a.until ? a.count + 1 : 1, until: Date.now() + 900000 });
    throw fail('Wrong password');
  }

  // Runs work and ledger lines in one DB transaction
  async function tx(work) {
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      const post = async (type, w, lines) => {
        const j = (await c.query('INSERT INTO journal(type,reference) VALUES($1,$2) RETURNING id', [type, `withdrawal:${w.id}`])).rows[0].id;
        for (const [user, kind, amount] of lines) {
          if (amount === 0n) continue;
          await c.query(`INSERT INTO entries(journal_id,account_id,amount) SELECT $1::bigint,id,$2::bigint FROM accounts
            WHERE user_id IS NOT DISTINCT FROM $3::bigint AND asset=$4 AND kind=$5`, [j, String(amount), user, w.asset, kind]);
        }
      };
      const result = await work(c, post);
      await c.query('COMMIT');
      return result;
    } catch (e) {
      await c.query('ROLLBACK');
      if (e.code === '23505') throw fail('This request was already submitted. Check History');
      throw e.code === '23514' ? fail('Insufficient balance') : e;
    } finally {
      c.release();
    }
  }

  app.post('/api/withdraw', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req) => {
    const user = await currentUser(req);
    const { asset, address, amount, password, requestId } = req.body || {};
    const cfg = Object.hasOwn(CONFIG, asset) && CONFIG[asset];
    if (!cfg) throw fail('Invalid coin');
    if (!(await enabled())) throw fail('Withdrawals are paused right now');
    if (!new RegExp(`^\\d{1,9}(\\.\\d{1,${cfg.decimals}})?$`).test(String(amount))) throw fail('Enter a valid amount');
    const units = parseUnits(String(amount), cfg.decimals);
    const fee = parseUnits(String(cfg.withdrawFee), cfg.decimals);
    const smallest = asset === 'QBTC' ? 546n : 1n; // QBTC network dust limit
    if (units - fee < smallest) throw fail(`Amount must be more than the ${cfg.withdrawFee} ${asset} network fee`);
    if (!/^[\w-]{16,64}$/.test(String(requestId))) throw fail('Please refresh the page and try again');
    const to = String(address || '').trim();
    if (!to) throw fail('Please enter a wallet address');
    const valid = asset === 'USDT'
      ? isAddress(to) && to !== ZeroAddress && to.toLowerCase() !== String(env.USDT_CONTRACT).toLowerCase()
      : (await qbtc('validateaddress', [to])).isvalid && !(await qbtc('getaddressinfo', [to])).ismine;
    if (!valid) throw fail(`Invalid ${asset} address`);
    const own = await db.query('SELECT 1 FROM deposit_addresses WHERE lower(address)=lower($1)', [to]);
    if (own.rows[0] || (hot && to.toLowerCase() === hot.address.toLowerCase())) throw fail('You cannot withdraw to an exchange address');
    await checkPassword(user.id, password);
    return tx(async (c, post) => {
      const free = (await c.query("SELECT balance FROM accounts WHERE user_id=$1 AND asset=$2 AND kind='available' FOR UPDATE", [user.id, asset])).rows[0];
      if (BigInt(free.balance) < units) throw fail('Insufficient balance');
      // Manual review when the last 24 hours plus this request go above the limit
      const limit = (await c.query('SELECT value FROM settings WHERE key=$1', [`limit_${asset}`])).rows[0].value;
      const day = (await c.query("SELECT COALESCE(SUM(amount),0) AS v FROM withdrawals WHERE user_id=$1 AND asset=$2 AND status<>'failed' AND created_at>now()-interval '24 hours'", [user.id, asset])).rows[0].v;
      const review = BigInt(day) + units > parseUnits(limit, cfg.decimals);
      const w = (await c.query('INSERT INTO withdrawals(user_id,chain,asset,to_address,amount,fee,request_id,review) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
        [user.id, cfg.chain, asset, to, String(units), String(fee), requestId, review])).rows[0];
      await post('lock', w, [[user.id, 'available', -units], [user.id, 'locked', units]]);
      return { id: w.id };
    });
  });

  const set = (id, from, status, txid, error) => db.query(
    'UPDATE withdrawals SET status=$3, txid=COALESCE($4,txid), error=$5, updated_at=now() WHERE id=$1 AND status=$2 RETURNING *',
    [id, from, status, txid, error]);

  async function send() {
    if (!(await enabled())) return;
    for (const chain of ['qbtc', 'polygon']) {
      // One at a time per chain; anything stuck in "sending" needs the admin
      const busy = await db.query("SELECT 1 FROM withdrawals WHERE chain=$1 AND status IN ('sending','broadcast')", [chain]);
      if (busy.rows[0] || (chain === 'polygon' && !token)) continue;
      const next = (await db.query("SELECT id FROM withdrawals WHERE chain=$1 AND status='pending' AND (approved OR (NOT review AND (SELECT value FROM settings WHERE key='withdrawals_manual')='false')) ORDER BY updated_at LIMIT 1", [chain])).rows[0];
      const w = next && (await set(next.id, 'pending', 'sending', null, null)).rows[0];
      if (!w) continue;
      const net = BigInt(w.amount) - BigInt(w.fee);
      let maybeSent = false;
      try {
        if (chain === 'qbtc') {
          await qbtc('walletpassphrase', [env.QBTC_WALLET_PASSPHRASE, 60]);
          maybeSent = true;
          const txid = await qbtc('sendtoaddress', [w.to_address, Number(net) / 1e8]);
          await set(w.id, 'sending', 'broadcast', txid, null);
        } else {
          const request = await token.transfer.populateTransaction(w.to_address, net);
          const tip = parseUnits('30', 'gwei');
          const base = (await provider.getBlock('latest')).baseFeePerGas;
          if ((await token.balanceOf(hot.address)) < net) throw new Error('Hot wallet has not enough USDT');
          const full = await hot.populateTransaction({ ...request, maxPriorityFeePerGas: tip, maxFeePerGas: base * 2n + tip });
          if ((await provider.getBalance(hot.address)) < BigInt(full.gasLimit) * (base * 2n + tip)) throw new Error('Hot wallet needs more POL for gas');
          const signed = await hot.signTransaction(full);
          const txid = Transaction.from(signed).hash;
          await db.query('UPDATE withdrawals SET txid=$2, raw_tx=$3 WHERE id=$1', [w.id, txid, signed]); // saved BEFORE sending
          maybeSent = true;
          await provider.broadcastTransaction(signed);
          await set(w.id, 'sending', 'broadcast', txid, null);
        }
      } catch (e) {
        // Retry only when we know nothing was sent
        const safe = !maybeSent || (chain === 'qbtc' && e.rpc);
        await set(w.id, 'sending', safe ? 'pending' : 'sending', null, String(e.shortMessage || e.message).slice(0, 200));
      }
    }
  }

  async function confirm() {
    const rows = (await db.query("SELECT * FROM withdrawals WHERE status IN ('sending','broadcast') AND txid IS NOT NULL")).rows;
    for (const w of rows) try {
      let ok;
      if (w.chain === 'qbtc') {
        ok = (await qbtc('gettransaction', [w.txid])).confirmations >= 1 || null;
      } else {
        const r = await provider.getTransactionReceipt(w.txid);
        // Sending the same signed transaction again can never pay twice
        if (!r && w.raw_tx) await provider.broadcastTransaction(w.raw_tx).catch(() => {});
        ok = r && (await provider.getBlockNumber()) - r.blockNumber >= 5 ? r.status === 1 : null;
      }
      if (ok === null) continue;
      await tx(async (c, post) => {
        const done = await c.query("UPDATE withdrawals SET status=$2, updated_at=now() WHERE id=$1 AND status IN ('sending','broadcast')",
          [w.id, ok ? 'confirmed' : 'failed']);
        if (!done.rowCount) return;
        const amount = BigInt(w.amount);
        const fee = BigInt(w.fee);
        if (ok) await post('withdrawal', w, [[w.user_id, 'locked', -amount], [null, 'wallet', amount - fee], [null, 'fees', fee]]);
        else await post('unlock', w, [[w.user_id, 'locked', -amount], [w.user_id, 'available', amount]]);
      });
    } catch (e) {
      app.log.error(e, `withdrawal ${w.id}`);
    }
  }

  // Only one server copy may send at a time (old and new run together during redeploy)
  async function cycle() {
    const c = await db.connect();
    try {
      if (!(await c.query('SELECT pg_try_advisory_lock(2) AS ok')).rows[0].ok) return;
      try {
        await send();
        await confirm();
        await jobs(); // same lock, so the hot wallet never sends two things at once
      } finally {
        await c.query('SELECT pg_advisory_unlock(2)');
      }
    } finally {
      c.release();
    }
  }

  const loop = () => cycle().catch((e) => app.log.error(e, 'withdrawals')).finally(() => setTimeout(loop, 20000));
  loop();
};
