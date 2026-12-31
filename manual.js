// Admin's manual sends, QBTC returns, and profit from returned deposits
const { JsonRpcProvider, Wallet, Contract, Transaction, parseUnits } = require('ethers');

module.exports = async ({ db, qbtc, log }) => {
  const env = process.env;
  await db.query(`CREATE TABLE IF NOT EXISTS admin_tx (id BIGSERIAL PRIMARY KEY, kind TEXT NOT NULL, asset TEXT NOT NULL, to_address TEXT, amount BIGINT NOT NULL,
    deposit_id BIGINT, request_id TEXT UNIQUE, status TEXT NOT NULL DEFAULT 'queued', txid TEXT, raw_tx TEXT, error TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  const provider = env.POLYGON_RPC_URL && new JsonRpcProvider(env.POLYGON_RPC_URL);
  const hot = provider && env.HOT_WALLET_KEY && new Wallet(env.HOT_WALLET_KEY, provider);
  const token = hot && new Contract(env.USDT_CONTRACT, ['function transfer(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)'], hot);
  const set = (id, status, error = null, txid = null, raw = null) => db.query('UPDATE admin_tx SET status=$2, error=$3, txid=COALESCE($4,txid), raw_tx=COALESCE($5,raw_tx) WHERE id=$1', [id, status, error, txid, raw]);
  const one = async (sql, args) => (await db.query(sql, args)).rows[0];

  // Money the exchange holds beyond what it owes. Manual sends may only use this
  async function surplus(asset) {
    const owed = BigInt((await one(`SELECT (SELECT COALESCE(SUM(balance),0) FROM accounts WHERE asset=$1 AND user_id IS NOT NULL)
      + (SELECT COALESCE(SUM(amount),0) FROM deposits WHERE asset=$1 AND status IN ('pending','failed')) AS v`, [asset])).v);
    if (asset === 'QBTC') return parseUnits(Number(await qbtc('getbalance')).toFixed(8), 8) - owed;
    const stats = JSON.parse((await one("SELECT value FROM settings WHERE key='stats'"))?.value || '{}');
    return (await token.balanceOf(hot.address)) + parseUnits(String(stats.userUsdt || 0), 6) - owed;
  }

  async function send(t) {
    let to = t.to_address;
    let maybeSent = false;
    try {
      if (t.kind === 'refund') { // verify the deposit on our own node, and find the sender
        const d = await one('SELECT d.*, a.address FROM deposits d JOIN deposit_addresses a ON a.user_id=d.user_id AND a.chain=d.chain WHERE d.id=$1', [t.deposit_id]);
        if (!d || d.status !== 'failed' || d.asset !== 'QBTC' || BigInt(t.amount) > BigInt(d.amount)) throw new Error('This return is not allowed');
        const raw = await qbtc('getrawtransaction', [d.txid, true]);
        const out = raw.vout[d.output_index];
        if (!raw.confirmations || out?.scriptPubKey.address !== d.address || BigInt(Math.round(out.value * 1e8)) !== BigInt(d.amount)) throw new Error('Node could not verify this deposit');
        if (!to) to = (await qbtc('getrawtransaction', [raw.vin[0].txid, true])).vout[raw.vin[0].vout].scriptPubKey.address;
        await db.query('UPDATE admin_tx SET to_address=$2 WHERE id=$1', [t.id, to]);
      } else if (BigInt(t.amount) > (await surplus(t.asset))) {
        throw new Error('Refused: this is more than the exchange surplus (user money is protected)');
      }
      if ((await db.query('SELECT 1 FROM deposit_addresses WHERE lower(address)=lower($1)', [to])).rows[0]) throw new Error('This is a user deposit address');
      if (t.asset === 'QBTC') {
        if (!(await qbtc('validateaddress', [to])).isvalid) throw new Error('Invalid QBTC address');
        await qbtc('walletpassphrase', [env.QBTC_WALLET_PASSPHRASE, 60]);
        maybeSent = true;
        // for returns, the receiver pays the miner fee, so the profit stays exact
        await set(t.id, 'broadcast', null, await qbtc('sendtoaddress', [to, Number(t.amount) / 1e8, '', '', t.kind === 'refund']));
      } else {
        const tip = parseUnits('30', 'gwei');
        const request = await token.transfer.populateTransaction(to, BigInt(t.amount));
        const signed = await hot.signTransaction(await hot.populateTransaction({ ...request, maxPriorityFeePerGas: tip, maxFeePerGas: (await provider.getBlock('latest')).baseFeePerGas * 2n + tip }));
        await set(t.id, 'broadcast', null, Transaction.from(signed).hash, signed); // saved before sending
        maybeSent = true;
        await provider.broadcastTransaction(signed);
      }
    } catch (e) {
      const message = String(e.shortMessage || e.message).slice(0, 200);
      // never retried automatically: "failed" only when nothing was sent
      await db.query('UPDATE admin_tx SET error=$2, status=CASE WHEN txid IS NOT NULL THEN status ELSE $3 END WHERE id=$1', [t.id, message, maybeSent && !e.rpc ? 'sending' : 'failed']);
    }
  }

  async function confirm(t) {
    let ok = null;
    if (t.asset === 'QBTC') ok = (await qbtc('gettransaction', [t.txid])).confirmations >= 1 || null;
    else {
      const r = await provider.getTransactionReceipt(t.txid);
      if (r) ok = r.status === 1;
      else await provider.broadcastTransaction(t.raw_tx).catch(() => {});
    }
    if (ok === null) return;
    await set(t.id, ok ? 'done' : 'failed');
    if (ok && t.deposit_id) await db.query("UPDATE deposits SET status='refunded' WHERE id=$1 AND status='failed'", [t.deposit_id]);
  }

  // Whatever was not returned becomes exchange profit, recorded exactly once
  async function bookProfit() {
    const rows = (await db.query(`SELECT d.id, d.asset, d.amount - COALESCE((SELECT amount FROM chain_jobs WHERE deposit_id=d.id AND kind='refund' AND status='done' LIMIT 1),
      (SELECT amount FROM admin_tx WHERE deposit_id=d.id AND status='done' LIMIT 1), d.amount) AS rest FROM deposits d
      WHERE d.status='refunded' AND NOT EXISTS (SELECT 1 FROM journal WHERE type='refund_profit' AND reference='deposit:'||d.id)`)).rows;
    for (const d of rows) {
      await db.query(`WITH j AS (INSERT INTO journal(type,reference) VALUES('refund_profit','deposit:'||$1::text) RETURNING id)
        INSERT INTO entries(journal_id,account_id,amount) SELECT j.id, a.id, CASE WHEN a.kind='wallet' THEN -$2::bigint ELSE $2::bigint END
        FROM j, accounts a WHERE a.user_id IS NULL AND a.asset=$3 AND $2::bigint>0`, [d.id, d.rest, d.asset]);
    }
  }

  return async function step() {
    for (const t of (await db.query("SELECT * FROM admin_tx WHERE status='broadcast'")).rows) await confirm(t).catch((e) => log.warn(e.message));
    await bookProfit();
    const busy = await one("SELECT 1 FROM withdrawals WHERE status IN ('sending','broadcast') UNION ALL SELECT 1 FROM admin_tx WHERE status IN ('sending','broadcast') LIMIT 1");
    if (busy) return;
    const next = await one("UPDATE admin_tx SET status='sending' WHERE id=(SELECT id FROM admin_tx WHERE status='queued' ORDER BY id LIMIT 1) RETURNING *");
    if (next) await send(next);
  };
};
