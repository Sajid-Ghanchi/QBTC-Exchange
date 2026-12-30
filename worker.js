const { JsonRpcProvider, id: topicId, zeroPadValue, getAddress } = require('ethers');

module.exports = ({ db, CONFIG, qbtc, log }) => {
  const env = process.env;
  const provider = env.POLYGON_RPC_URL && new JsonRpcProvider(env.POLYGON_RPC_URL);
  const TRANSFER = topicId('Transfer(address,address,uint256)');

  const userAddresses = async (chain) => new Map((await db.query(
    'SELECT address,user_id FROM deposit_addresses WHERE chain=$1', [chain])).rows.map((r) => [r.address, r.user_id]));

  // Zero-value transfers (address poisoning) are ignored; they would break the scan
  const record = (userId, chain, asset, txid, index, units) => units > 0n && db.query(
    `INSERT INTO deposits(user_id,chain,asset,txid,output_index,amount,status) VALUES($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (chain,txid,output_index) DO NOTHING`,
    [userId, chain, asset, txid, index, units.toString(),
      Number(units) < CONFIG[asset].minDeposit * 10 ** CONFIG[asset].decimals ? 'failed' : 'pending']);

  // Updates confirmations and credits the balance exactly once
  async function confirm(chain, txid, index, confirmations) {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const d = (await client.query(
        `UPDATE deposits SET confirmations=$4 WHERE chain=$1 AND txid=$2 AND output_index=$3 AND status='pending' RETURNING *`,
        [chain, txid, index, confirmations])).rows[0];
      if (d && confirmations >= CONFIG[d.asset].confirmations) {
        await client.query("UPDATE deposits SET status='credited' WHERE id=$1", [d.id]);
        const j = (await client.query("INSERT INTO journal(type,reference) VALUES('deposit',$1) RETURNING id", [`deposit:${d.id}`])).rows[0];
        await client.query(
          `INSERT INTO entries(journal_id,account_id,amount)
           SELECT $1::bigint, id, CASE WHEN kind='wallet' THEN -$2::bigint ELSE $2::bigint END FROM accounts
           WHERE asset=$3 AND ((user_id IS NULL AND kind='wallet') OR (user_id=$4 AND kind='available'))`,
          [j.id, d.amount, d.asset, d.user_id]);
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async function scanQbtc() {
    const tip = await qbtc('getblockchaininfo');
    if (Date.now() / 1000 - tip.time > 7200) return log.warn('QBTC node is stale, deposits paused');
    const users = await userAddresses('qbtc');
    for (const t of (await qbtc('listsinceblock')).transactions) {
      if (t.category !== 'receive' || !users.has(t.address)) continue;
      await record(users.get(t.address), 'qbtc', 'QBTC', t.txid, t.vout, BigInt(Math.round(t.amount * 1e8)));
      await confirm('qbtc', t.txid, t.vout, t.confirmations);
    }
  }

  async function scanPolygon() {
    if (!provider) return;
    const users = await userAddresses('polygon');
    const latest = await provider.getBlockNumber();
    let from = Number((await db.query("SELECT value FROM settings WHERE key='polygon_last_block'")).rows[0].value) || latest - 100;
    // Alchemy free tier allows only 10 blocks per getLogs call
    for (let i = 0; i < 50 && from < latest && users.size; i++) {
      const to = Math.min(from + 10, latest);
      const logs = await provider.getLogs({ address: env.USDT_CONTRACT, fromBlock: from + 1, toBlock: to,
        topics: [TRANSFER, null, [...users.keys()].map((a) => zeroPadValue(a, 32))] });
      for (const l of logs) {
        const address = getAddress('0x' + l.topics[2].slice(26));
        await record(users.get(address), 'polygon', 'USDT', l.transactionHash, l.index, BigInt(l.data));
      }
      from = to;
      await db.query("UPDATE settings SET value=$1 WHERE key='polygon_last_block'", [String(to)]);
    }
    const pending = (await db.query("SELECT txid,output_index FROM deposits WHERE chain='polygon' AND status='pending'")).rows;
    for (const p of pending) {
      const receipt = await provider.getTransactionReceipt(p.txid); // null if removed by a reorg
      if (receipt && receipt.status === 1) await confirm('polygon', p.txid, p.output_index, latest - receipt.blockNumber + 1);
    }
  }

  for (const scan of [scanQbtc, scanPolygon]) {
    const loop = () => scan().catch((e) => log.error(e, scan.name)).finally(() => setTimeout(loop, 20000));
    loop();
  }
};
