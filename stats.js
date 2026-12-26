// Saves wallet balances to the database so the admin panel needs no keys
const { JsonRpcProvider, Wallet, Contract, formatEther, formatUnits } = require('ethers');

module.exports = async ({ db, qbtc, log }) => {
  const env = process.env;
  await db.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS blocked BOOLEAN NOT NULL DEFAULT false');
  await db.query('ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS approved BOOLEAN NOT NULL DEFAULT false');
  await db.query("INSERT INTO settings VALUES('withdrawals_manual','false'),('trading_enabled','true') ON CONFLICT DO NOTHING");
  const provider = env.POLYGON_RPC_URL && new JsonRpcProvider(env.POLYGON_RPC_URL);
  const token = provider && new Contract(env.USDT_CONTRACT, ['function balanceOf(address) view returns (uint256)'], provider);
  const usdt = async (a) => Number(formatUnits(await token.balanceOf(a), 6));
  const safe = async (work) => { try { return await work(); } catch (e) { log.warn(e.shortMessage || e.message); return null; } };

  async function update() {
    const hot = env.HOT_WALLET_KEY && new Wallet(env.HOT_WALLET_KEY).address;
    const node = await safe(() => qbtc('getblockchaininfo'));
    const stats = {
      at: Date.now(), hot,
      qbtc: await safe(() => qbtc('getbalance')),
      block: node?.blocks, blockTime: node?.time,
      pol: await safe(async () => Number(formatEther(await provider.getBalance(hot)))),
      hotUsdt: await safe(() => usdt(hot)),
      userUsdt: await safe(async () => {
        let sum = 0;
        for (const r of (await db.query("SELECT address FROM deposit_addresses WHERE chain='polygon'")).rows) sum += await usdt(r.address);
        return sum;
      }),
    };
    await db.query("INSERT INTO settings VALUES('stats',$1) ON CONFLICT(key) DO UPDATE SET value=$1", [JSON.stringify(stats)]);
  }
  const loop = () => update().catch((e) => log.error(e, 'stats')).finally(() => setTimeout(loop, 60000));
  loop();
};
