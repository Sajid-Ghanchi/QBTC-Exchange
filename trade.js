// Order book and matching. Amounts: QBTC 8 decimals, USDT 6, price 8 decimals.
const SCALE = 10n ** 8n;
const COST = 10n ** 10n; // quantity x price -> USDT units
const MAX_PRICE = 10n ** 14n; // 1,000,000 USDT
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const units = (value, d) => {
  const m = new RegExp(`^(\\d{1,9})(?:\\.(\\d{1,${d}}))?$`).exec(String(value));
  if (!m) throw fail(`Enter a valid number (max ${d} decimals)`);
  return BigInt(m[1] + (m[2] || '').padEnd(d, '0'));
};

function check(qty, limit) {
  if (qty <= 0n) throw fail('Enter a quantity above zero');
  if (limit === null) return;
  if (limit < 1n || limit > MAX_PRICE) throw fail('Price must be between 0.00000001 and 1,000,000 USDT');
  const value = qty * limit / COST;
  if (value < 1n) throw fail('Order total must be at least 0.000001 USDT');
  if (value > 10n ** 15n) throw fail('Order is too large');
}

const withFee = (x) => x + x / 1000n;

async function post(c, type, reference, lines) {
  const j = (await c.query('INSERT INTO journal(type,reference) VALUES($1,$2) RETURNING id', [type, reference])).rows[0].id;
  for (const [user, asset, kind, amount] of lines) {
    if (amount === 0n) continue;
    await c.query(`INSERT INTO entries(journal_id,account_id,amount) SELECT $1::bigint,id,$2::bigint FROM accounts
      WHERE user_id IS NOT DISTINCT FROM $3::bigint AND asset=$4 AND kind=$5`, [j, String(amount), user, asset, kind]);
  }
}
const move = (user, asset, from, to, amount) => [[user, asset, from, -amount], [user, asset, to, amount]];

module.exports = async ({ app, db, currentUser }) => {
  await db.query(`ALTER TABLE trades ADD COLUMN IF NOT EXISTS buyer_fee BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS seller_fee BIGINT NOT NULL DEFAULT 0`);
  await db.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS locked BIGINT NOT NULL DEFAULT 0');

  // Old prices had 6 decimals: convert them to 8, exactly once
  const boot = await db.connect();
  try {
    await boot.query('BEGIN');
    const first = await boot.query("INSERT INTO settings VALUES('price_scale','8') ON CONFLICT DO NOTHING");
    if (first.rowCount) {
      await boot.query('UPDATE orders SET price=price*100');
      await boot.query('UPDATE trades SET price=price*100');
    }
    await boot.query('COMMIT');
  } finally {
    boot.release();
  }

  // Fees moved to the other side: cancel old open orders once (their locks had no fee)
  await db.query('ALTER TABLE trades ADD COLUMN IF NOT EXISTS fee_style INTEGER NOT NULL DEFAULT 1');
  const m = await db.connect();
  try {
    await m.query('BEGIN');
    if ((await m.query("INSERT INTO settings VALUES('fee_style','2') ON CONFLICT DO NOTHING")).rowCount) {
      for (const o of (await m.query("SELECT * FROM orders WHERE status='open' FOR UPDATE")).rows) {
        const amount = BigInt(o.locked);
        if (amount > 0n) await post(m, 'unlock', `order:${o.id}`, move(o.user_id, o.side === 'buy' ? 'USDT' : 'QBTC', 'locked', 'available', amount));
        await m.query("UPDATE orders SET status='cancelled', locked=0 WHERE id=$1", [o.id]);
      }
    }
    await m.query('COMMIT');
  } finally {
    m.release();
  }

  // One trading action at a time: simple and safe for a small exchange
  async function serial(work) {
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock(1)');
      const result = await work(c);
      await c.query('COMMIT');
      return result;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e.code === '23514' ? fail('Insufficient balance') : e;
    } finally {
      c.release();
    }
  }
  const release = async (c, o, locked) => {
    if (locked > 0n) await post(c, 'unlock', `order:${o.id}`, move(o.user_id, o.side === 'buy' ? 'USDT' : 'QBTC', 'locked', 'available', locked));
    await c.query('UPDATE orders SET locked=0 WHERE id=$1', [o.id]);
  };

  async function place(c, user, side, type, qty, limit, budget = null) {
      const buy = side === 'buy';
      if ((await c.query("SELECT value FROM settings WHERE key='trading_enabled'")).rows[0]?.value === 'false') throw fail('Trading is paused right now');
      const o = (await c.query(`INSERT INTO orders(user_id,side,type,price,quantity) VALUES($1,$2,$3,$4,$5) RETURNING id,user_id,side`,
        [user.id, side, type, limit && String(limit), String(qty)])).rows[0];
      let locked = 0n;
      if (limit !== null) {
        locked = withFee(buy ? qty * limit / COST : qty);
        await post(c, 'lock', `order:${o.id}`, move(user.id, buy ? 'USDT' : 'QBTC', 'available', 'locked', locked));
      }
      let left = qty;
      for (let n = 0; left > 0n; n++) {
        const m = (await c.query(`SELECT * FROM orders WHERE status='open' AND type='limit' AND side=$1
          AND ($2::bigint IS NULL OR price ${buy ? '<=' : '>='} $2) ORDER BY price ${buy ? 'ASC' : 'DESC'}, id LIMIT 1`,
          [buy ? 'sell' : 'buy', limit && String(limit)])).rows[0];
        if (!m || String(m.user_id) === String(user.id)) break; // never trade with yourself
        const p = BigInt(m.price);
        const open = BigInt(m.quantity) - BigInt(m.filled);
        let q = left < open ? left : open;
        if (limit === null) {
          const asset = buy ? 'USDT' : 'QBTC';
          const free = BigInt((await c.query("SELECT balance FROM accounts WHERE user_id=$1 AND asset=$2 AND kind='available'", [user.id, asset])).rows[0].balance);
          const spend = free * 1000n / 1001n; // keep room for the fee
          const max = buy ? spend * COST / p : spend;
          if (max < q) q = max;
          if (budget !== null && budget * COST / p < q) q = budget * COST / p;
        }
        if (q * p / COST === 0n) {
          if (open * p / COST > 0n) break;
          // leftover too small to be worth 0.000001 USDT: remove it from the book
          await c.query("UPDATE orders SET status='cancelled' WHERE id=$1", [m.id]);
          await release(c, m, BigInt(m.locked));
          continue;
        }
        if (limit === null) {
          const asset = buy ? 'USDT' : 'QBTC';
          const need = withFee(buy ? q * p / COST : q);
          await post(c, 'lock', `order:${o.id}:${n}`, move(user.id, asset, 'available', 'locked', need));
          locked += need;
        }
        const cost = q * p / COST;
        if (budget !== null) budget -= cost;
        const buyer = buy ? user.id : m.user_id;
        const seller = buy ? m.user_id : user.id;
        const feeU = cost / 1000n; // buyer pays 0.1% extra in USDT
        const feeQ = q / 1000n; // seller pays 0.1% extra in QBTC
        const t = (await c.query(`INSERT INTO trades(buy_order_id,sell_order_id,price,quantity,buyer_fee,seller_fee,fee_style)
          VALUES($1,$2,$3,$4,$5,$6,2) RETURNING id`, [buy ? o.id : m.id, buy ? m.id : o.id, String(p), String(q), String(feeU), String(feeQ)])).rows[0];
        await post(c, 'trade', `trade:${t.id}`, [
          [buyer, 'USDT', 'locked', -cost - feeU], [seller, 'USDT', 'available', cost], [null, 'USDT', 'fees', feeU],
          [seller, 'QBTC', 'locked', -q - feeQ], [buyer, 'QBTC', 'available', q], [null, 'QBTC', 'fees', feeQ]]);
        const makerUsed = m.side === 'buy' ? cost + feeU : q + feeQ;
        const done = q === open;
        await c.query('UPDATE orders SET filled=filled+$2, locked=locked-$3, status=$4 WHERE id=$1',
          [m.id, String(q), String(makerUsed), done ? 'filled' : 'open']);
        if (done) await release(c, m, BigInt(m.locked) - makerUsed);
        locked -= buy ? cost + feeU : q + feeQ;
        left -= q;
      }
      const best = (await c.query(`SELECT 1 FROM orders WHERE status='open' AND user_id=$1 AND side=$2 AND id<>$3
        AND ($4::bigint IS NULL OR price ${buy ? '<=' : '>='} $4) LIMIT 1`, [user.id, buy ? 'sell' : 'buy', o.id, limit && String(limit)])).rows[0];
      const byTotal = budget !== null;
      const status = left === 0n || (byTotal && left < qty) ? 'filled' : limit !== null && !best ? 'open' : 'cancelled';
      if (byTotal) await c.query('UPDATE orders SET quantity=$2, filled=$3 WHERE id=$1', [o.id, String(qty - left || 1n), String(qty - left)]);
      await c.query('UPDATE orders SET filled=$2, locked=$3, status=$4 WHERE id=$1', [o.id, String(qty - left), String(locked), status]);
      if (status !== 'open') await release(c, o, locked);
      return { status, filled: Number(qty - left) / 1e8 };
  }

  app.post('/api/orders', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const user = await currentUser(req);
    const { side, type, price, quantity, total } = req.body || {};
    if (!['buy', 'sell'].includes(side) || !['limit', 'market'].includes(type)) throw fail('Invalid order');
    const budget = type === 'market' && total ? units(total, 6) : null;
    const qty = budget !== null ? 10n ** 17n : units(quantity, 8);
    const limit = type === 'limit' ? units(price, 8) : null;
    check(qty, limit);
    if (budget === 0n) throw fail('Enter a total above zero');
    return serial((c) => place(c, user, side, type, qty, limit, budget));
  });

  app.post('/api/orders/cancel', async (req) => {
    const user = await currentUser(req);
    return serial(async (c) => {
      const o = (await c.query("SELECT * FROM orders WHERE id=$1 AND user_id=$2 AND status='open'", [Number(req.body?.id) || 0, user.id])).rows[0];
      if (!o) throw fail('Order is not open', 404);
      await c.query("UPDATE orders SET status='cancelled' WHERE id=$1", [o.id]);
      await release(c, o, BigInt(o.locked));
      return { ok: true };
    });
  });

  // Edit = cancel the old order and place a new one, all or nothing
  app.post('/api/orders/edit', async (req) => {
    const user = await currentUser(req);
    const { id, price, quantity } = req.body || {};
    const qty = units(quantity, 8);
    const limit = units(price, 8);
    check(qty, limit);
    return serial(async (c) => {
      const o = (await c.query("SELECT * FROM orders WHERE id=$1 AND user_id=$2 AND status='open'", [Number(id) || 0, user.id])).rows[0];
      if (!o) throw fail('Order is not open', 404);
      await c.query("UPDATE orders SET status='cancelled' WHERE id=$1", [o.id]);
      await release(c, o, BigInt(o.locked));
      return place(c, user, o.side, 'limit', qty, limit);
    });
  });

  app.get('/api/market', async (req) => {
    const user = await currentUser(req);
    const rows = async (sql, args) => (await db.query(sql, args)).rows;
    const side = (s, dir) => rows(`SELECT price/1e8::float8 AS price, SUM(quantity-filled)/1e8::float8 AS qty, (SUM((quantity-filled)::numeric*price)/1e16)::float8 AS total FROM orders
      WHERE status='open' AND side=$1 GROUP BY price ORDER BY orders.price ${dir} LIMIT 50`, [s]);
    return {
      asks: await side('sell', 'ASC'), bids: await side('buy', 'DESC'),
      trades: await rows(`SELECT t.price/1e8::float8 AS price, t.quantity/1e8::float8 AS qty, t.created_at,
        CASE WHEN t.buy_order_id > t.sell_order_id THEN 'buy' ELSE 'sell' END AS side FROM trades t ORDER BY t.id DESC LIMIT 6`),
      orders: await rows(`SELECT id,side,price/1e8::float8 AS price,quantity/1e8::float8 AS qty,filled/1e8::float8 AS filled
        FROM orders WHERE user_id=$1 AND status='open' ORDER BY id DESC`, [user.id]),
      history: await rows(`SELECT t.id,o.side,t.price/1e8::float8 AS price,t.quantity/1e8::float8 AS qty,t.created_at,
        CASE WHEN o.side='buy' THEN t.buyer_fee/(CASE t.fee_style WHEN 2 THEN 1e6 ELSE 1e8 END)::float8 ELSE t.seller_fee/(CASE t.fee_style WHEN 2 THEN 1e8 ELSE 1e6 END)::float8 END AS fee,
        CASE WHEN (o.side='buy')=(t.fee_style=2) THEN 'USDT' ELSE 'QBTC' END AS fee_asset
        FROM trades t JOIN orders o ON o.id IN (t.buy_order_id,t.sell_order_id) WHERE o.user_id=$1 ORDER BY t.id DESC LIMIT 50`, [user.id]),
    };
  });
};
