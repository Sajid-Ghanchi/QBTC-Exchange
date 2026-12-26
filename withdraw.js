const { JsonRpcProvider, Wallet, Contract, Transaction, isAddress, parseUnits } = require('ethers');

module.exports = async ({ app, db, currentUser, CONFIG, qbtc }) => {
  const env = process.env;
  const fail = (message) => Object.assign(new Error(message), { statusCode: 400 });
  const provider = env.POLYGON_RPC_URL && new JsonRpcProvider(env.POLYGON_RPC_URL);
  const hot = provider && env.HOT_WALLET_KEY && new Wallet(env.HOT_WALLET_KEY, provider);
  const token = hot && new Contract(env.USDT_CONTRACT, ['function transfer(address,uint256) returns (bool)'], hot);
  const enabled = async () => (await db.query("SELECT value FROM settings WHERE key='withdrawals_enabled'")).rows[0].value === 'true';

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
      throw e.code === '23514' ? fail('Insufficient balance') : e;
    } finally {
      c.release();
    }
  }

  app.post('/api/withdraw', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req) => {
    const user = await currentUser(req);
    const { asset, address, amount } = req.body || {};
    const cfg = Object.hasOwn(CONFIG, asset) && CONFIG[asset];
    if (!cfg) throw fail('Invalid coin');
    if (!(await enabled())) throw fail('Withdrawals are paused right now');
    if (!new RegExp(`^\\d{1,9}(\\.\\d{1,${cfg.decimals}})?$`).test(String(amount))) throw fail('Enter a valid amount');
    const units = parseUnits(String(amount), cfg.decimals);
    if (Number(amount) < cfg.minWithdraw) throw fail(`Minimum withdrawal is ${cfg.minWithdraw} ${asset}`);
    const to = String(address || '').trim();
    const valid = asset === 'USDT' ? isAddress(to) : (await qbtc('validateaddress', [to])).isvalid;
    if (!valid) throw fail(`Invalid ${asset} address`);
    const own = await db.query('SELECT 1 FROM deposit_addresses WHERE lower(address)=lower($1)', [to]);
    if (own.rows[0] || (hot && to.toLowerCase() === hot.address.toLowerCase())) throw fail('You cannot withdraw to an exchange address');
    return tx(async (c, post) => {
      const w = (await c.query('INSERT INTO withdrawals(user_id,chain,asset,to_address,amount,fee) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
        [user.id, cfg.chain, asset, to, String(units), String(parseUnits(String(cfg.withdrawFee), cfg.decimals))])).rows[0];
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
      const next = (await db.query("SELECT id FROM withdrawals WHERE chain=$1 AND status='pending' ORDER BY updated_at LIMIT 1", [chain])).rows[0];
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
          const signed = await hot.signTransaction(await hot.populateTransaction({ ...request, maxPriorityFeePerGas: tip, maxFeePerGas: base * 2n + tip }));
          const txid = Transaction.from(signed).hash;
          await set(w.id, 'sending', 'sending', txid, null); // saved BEFORE sending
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
    for (const w of rows) {
      let ok;
      if (w.chain === 'qbtc') {
        ok = (await qbtc('gettransaction', [w.txid])).confirmations >= 1 || null;
      } else {
        const r = await provider.getTransactionReceipt(w.txid);
        ok = r ? r.status === 1 : null;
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
    }
  }

  const loop = () => send().then(confirm).catch((e) => app.log.error(e, 'withdrawals')).finally(() => setTimeout(loop, 20000));
  loop();
};
