// USDT sweeps and below-minimum refunds, plus fee and limit settings
const { JsonRpcProvider, Wallet, HDNodeWallet, Contract, Transaction, parseUnits, parseEther, isAddress, getAddress } = require('ethers');

module.exports = async ({ db, CONFIG, log }) => {
  const env = process.env;
  await db.query(`ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS review BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE deposits DROP CONSTRAINT IF EXISTS deposits_status_check;
    ALTER TABLE deposits ADD CONSTRAINT deposits_status_check CHECK (status IN ('pending','credited','failed','refunded'));
    CREATE TABLE IF NOT EXISTS chain_jobs (id BIGSERIAL PRIMARY KEY, kind TEXT NOT NULL, address TEXT NOT NULL, child INTEGER NOT NULL,
      deposit_id BIGINT, to_address TEXT NOT NULL, amount BIGINT, pol TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
      gas_tx TEXT, gas_raw TEXT, txid TEXT, raw_tx TEXT, error TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await db.query(`INSERT INTO settings VALUES ('fee_QBTC','0.5'),('fee_USDT','0.1'),('limit_QBTC','10000'),('limit_USDT','100'),
    ('sweep_pol','0.01'),('sweep_min','1'),('sweep_now','false'),('sweep_auto','true'),('confirm_QBTC','12'),('backend_beat','0'),('min_QBTC','20'),('min_USDT','2') ON CONFLICT DO NOTHING`);
  if ((await db.query("INSERT INTO settings VALUES('sweep_min_v2','1') ON CONFLICT DO NOTHING")).rowCount) await db.query("UPDATE settings SET value='1' WHERE key='sweep_min'");
  const get = async () => Object.fromEntries((await db.query('SELECT key,value FROM settings')).rows.map((r) => [r.key, r.value]));
  const reload = async () => {
    const s = await get();
    for (const a of ['QBTC', 'USDT']) Object.assign(CONFIG[a], { withdrawFee: Number(s[`fee_${a}`]), reviewLimit: Number(s[`limit_${a}`]), minDeposit: Number(s[`min_${a}`]) });
    CONFIG.QBTC.confirmations = Number(s.confirm_QBTC);
    await db.query("UPDATE settings SET value=$1 WHERE key='backend_beat'", [String(Date.now())]);
  };
  await reload();
  setInterval(() => reload().catch((e) => log.error(e)), 10000);

  const provider = env.POLYGON_RPC_URL && new JsonRpcProvider(env.POLYGON_RPC_URL);
  const hot = provider && env.HOT_WALLET_KEY && new Wallet(env.HOT_WALLET_KEY, provider);
  const token = provider && new Contract(env.USDT_CONTRACT, ['function transfer(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)'], provider);
  const child = (i) => HDNodeWallet.fromPhrase(env.EVM_MNEMONIC, undefined, `m/44'/60'/0'/0/${i}`).connect(provider);
  const fees = async () => {
    const tip = parseUnits('30', 'gwei');
    return { maxPriorityFeePerGas: tip, maxFeePerGas: (await provider.getBlock('latest')).baseFeePerGas * 2n + tip };
  };
  const set = (id, fields) => db.query(`UPDATE chain_jobs SET ${Object.keys(fields).map((k, i) => `${k}=$${i + 2}`).join(',')}, updated_at=now() WHERE id=$1`, [id, ...Object.values(fields)]);

  // The signed transaction is saved BEFORE sending, so a crash can never pay twice
  async function sendSaved(wallet, request, job, idCol, rawCol) {
    const signed = await wallet.signTransaction(await wallet.populateTransaction({ ...request, ...(await fees()) }));
    await set(job.id, { [idCol]: Transaction.from(signed).hash, [rawCol]: signed, error: null });
    await provider.broadcastTransaction(signed);
  }
  // true = mined and ok, false = reverted, null = still waiting
  async function mined(hash, raw) {
    const r = await provider.getTransactionReceipt(hash);
    if (!r) { await provider.broadcastTransaction(raw).catch(() => {}); return null; }
    return r.status === 1;
  }

  async function step(job) {
    if (job.txid) {
      const ok = await mined(job.txid, job.raw_tx);
      if (ok === null) return;
      await set(job.id, { status: ok ? 'done' : 'failed' });
      if (ok && job.deposit_id) await db.query("UPDATE deposits SET status='refunded' WHERE id=$1 AND status='failed'", [job.deposit_id]);
      return;
    }
    if (job.gas_tx) {
      const ok = await mined(job.gas_tx, job.gas_raw);
      if (ok === false) return set(job.id, { status: 'failed', error: 'Gas transfer failed' });
      if (ok === null) return;
    }
    const wallet = child(job.child);
    if (wallet.address !== job.address) throw new Error('EVM_MNEMONIC does not match EVM_XPUB');
    let amount = job.amount && BigInt(job.amount);
    if (!amount) { // sweep everything except below-minimum money waiting for a refund decision
      const held = (await db.query(`SELECT COALESCE(SUM(amount),0) AS v FROM deposits d JOIN deposit_addresses a ON a.user_id=d.user_id AND a.chain=d.chain
        WHERE a.address=$1 AND d.status='failed'`, [job.address])).rows[0].v;
      amount = (await token.balanceOf(job.address)) - BigInt(held);
    }
    if (amount <= 0n) return set(job.id, { status: 'failed', error: 'Nothing to send' });
    const data = token.interface.encodeFunctionData('transfer', [job.to_address, amount]);
    const gas = await provider.estimateGas({ from: job.address, to: env.USDT_CONTRACT, data });
    if ((await provider.getBalance(job.address)) < gas * (await fees()).maxFeePerGas) {
      if (job.gas_tx) return set(job.id, { status: 'failed', error: 'POL amount too small, increase it' });
      return sendSaved(hot, { to: job.address, value: parseEther(job.pol) }, job, 'gas_tx', 'gas_raw');
    }
    return sendSaved(wallet, { to: env.USDT_CONTRACT, data, gasLimit: gas }, job, 'txid', 'raw_tx');
  }

  let lastScan = 0;
  return async function jobs() {
    if (!hot || !env.EVM_MNEMONIC) return;
    let job = (await db.query("SELECT * FROM chain_jobs WHERE status='active' ORDER BY updated_at LIMIT 1")).rows[0];
    const s = await get();
    if (!job && (s.sweep_now === 'true' || (s.sweep_auto === 'true' && Date.now() - lastScan > 60000))) {
      lastScan = Date.now();
      const rows = (await db.query(`SELECT a.address,a.child_index,COALESCE(SUM(d.amount) FILTER (WHERE d.status='failed'),0) AS held FROM deposit_addresses a
        LEFT JOIN deposits d ON d.user_id=a.user_id AND d.chain=a.chain WHERE a.chain='polygon'
        AND NOT EXISTS (SELECT 1 FROM chain_jobs j WHERE j.address=a.address AND j.status='failed' AND j.updated_at>now()-interval '1 hour')
        GROUP BY a.address,a.child_index`)).rows;
      for (const r of rows) {
        const free = (await token.balanceOf(r.address)) - BigInt(r.held);
        if (free > 0n && free >= parseUnits(s.sweep_min, 6)) {
          job = (await db.query("INSERT INTO chain_jobs(kind,address,child,to_address,pol) VALUES('sweep',$1,$2,$3,$4) RETURNING *", [r.address, r.child_index, hot.address, s.sweep_pol])).rows[0];
          break;
        }
      }
      if (!job) await db.query("UPDATE settings SET value='false' WHERE key='sweep_now'");
    }
    if (!job) return;
    if (job.to_address === 'sender') { // refund: find who sent this deposit
      const d = (await db.query('SELECT txid,output_index FROM deposits WHERE id=$1', [job.deposit_id])).rows[0];
      const l = (await provider.getTransactionReceipt(d.txid)).logs.find((x) => x.index === d.output_index);
      job.to_address = getAddress('0x' + l.topics[1].slice(26));
      await set(job.id, { to_address: job.to_address });
    }
    if (!isAddress(job.to_address)) return set(job.id, { status: 'failed', error: 'Bad address' });
    await step(job).catch((e) => set(job.id, { error: String(e.shortMessage || e.message).slice(0, 200) }));
    await db.query('UPDATE chain_jobs SET updated_at=now() WHERE id=$1', [job.id]); // rotate the queue
  };
};
