const app = require('fastify')({ logger: true });
const { Pool } = require('pg');
const db = new Pool({ connectionString: process.env.DATABASE_URL });

app.get('/', async () => {
  const r = await db.query('SELECT now()');
  return { database: 'connected', time: r.rows[0].now };
});

app.listen({ port: 3000, host: '0.0.0.0' });