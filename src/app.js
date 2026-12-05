import express from 'express';
import { z, ZodError } from 'zod';
import { openDatabase } from './db.js';
import { can, cookieName, digest, hashPassword, password, permissions, readToken, sessionMs, token, userInfo, username, verifyPassword } from './security.js';

const uuid = z.uuid();
const text = (limit) => z.string().trim().max(limit);
const required = (limit) => text(limit).min(1);
const amount = z.number().min(0).max(9999999999).refine((n) => Math.abs(Math.round(n * 100) - n * 100) < 0.001, 'Use up to two decimal places.');
const units = z.number().int().min(1).max(1000000);
const listQuery = z.object({ q: text(120).optional().default(''), branch: uuid.optional(), page: z.coerce.number().int().min(1).max(10000).default(1) });
const monthValue = /^(19\d{2}|20\d{2}|2100)-(0[1-9]|1[0-2])$/;
const reportQuery = z.object({ month: z.string().regex(monthValue, 'Use a valid year and month.'), branch: uuid.optional() });
const branchInput = z.object({ code: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{2,16}$/), name: required(100), address: text(280).default('') });
const itemInput = z.object({
  sku: z.string().trim().toUpperCase().regex(/^[A-Z0-9._-]{2,40}$/).optional(),
  name: required(110), model: required(90), size: required(90), category: text(70).default(''),
  description: text(1000).default(''), cost: amount.default(0), price: amount.default(0),
});
const managerInput = z.object({ name: required(100), username, branch_id: uuid, permissions, active: z.boolean().default(true), password: password.optional() });
const range = "created_at >= (($1 || '-01')::date::timestamp AT TIME ZONE 'Asia/Kolkata') AND created_at < ((($1 || '-01')::date + interval '1 month') AT TIME ZONE 'Asia/Kolkata')";
const limit = 40;
const fail = (status, message) => Object.assign(new Error(message), { status });

function branchScope(user, branch) {
  if (user.role === 'admin') return branch ?? null;
  if (branch && branch !== user.branch_id) throw fail(403, 'You have access to your assigned branch only.');
  return user.branch_id;
}
function allow(area, level) {
  return (req, res, next) => can(req.user, area, level) ? next() : next(fail(403, 'Your account does not have access to this action.'));
}
function admin(req, res, next) {
  if (req.user.role !== 'admin') return next(fail(403, 'This action requires a super admin.'));
  next();
}
async function activeBranches(client, ids) {
  const unique = [...new Set(ids)].sort();
  const { rows } = await client.query('SELECT id FROM furniture_ops.branches WHERE id = ANY($1::uuid[]) AND active ORDER BY id FOR SHARE', [unique]);
  if (rows.length !== unique.length) throw fail(409, 'Select an active branch.');
}
async function activeProduct(client, id) {
  const { rows } = await client.query('SELECT * FROM furniture_ops.products WHERE id=$1 AND active FOR SHARE', [id]);
  if (!rows.length) throw fail(404, 'This furniture item is unavailable.');
  return rows[0];
}
async function ledger(client, { product, branch, kind, qty, user, note = '', price = 0, transfer = null }) {
  if (qty > 0) {
    await client.query(`INSERT INTO furniture_ops.stock AS current_stock(product_id,branch_id,quantity)
      VALUES($1,$2,$3) ON CONFLICT(product_id,branch_id) DO UPDATE
      SET quantity=current_stock.quantity+excluded.quantity, updated_at=now()`, [product.id, branch, qty]);
  } else {
    const result = await client.query(`UPDATE furniture_ops.stock SET quantity=quantity+$3::integer, updated_at=now()
      WHERE product_id=$1 AND branch_id=$2 AND quantity >= -($3::integer)`, [product.id, branch, qty]);
    if (!result.rowCount) throw fail(409, 'There is insufficient stock at this branch.');
  }
  const { rows } = await client.query(`INSERT INTO furniture_ops.movements(product_id,branch_id,kind,quantity,unit_price,unit_cost,note,actor_id,transfer_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`, [product.id, branch, kind, qty, price, product.cost, note, user.id, transfer]);
  return rows[0];
}
function sessionCookie(res, value, secure) {
  res.cookie(cookieName, value, { httpOnly: true, secure, sameSite: 'lax', path: '/api', maxAge: value ? sessionMs : 0 });
}

export function createApp(database, options = {}) {
  let db = database;
  const useDb = () => db ??= openDatabase();
  const app = express();
  const secure = options.secure ?? Boolean(process.env.VERCEL || process.env.NODE_ENV === 'production');
  const origins = new Set(options.origins ?? (process.env.ALLOWED_ORIGINS ?? (secure ? '' : 'http://127.0.0.1:5173,http://localhost:5173,http://127.0.0.1:4173,http://localhost:4173')).split(',').map((s) => s.trim()).filter(Boolean));
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY' });
    const write = !['GET','HEAD','OPTIONS'].includes(req.method);
    const origin = req.get('origin');
    if (write && ((origin && !origins.has(origin)) || req.get('sec-fetch-site') === 'cross-site')) {
      return next(fail(403, 'This website is not allowed to submit requests.'));
    }
    if (write && !['DELETE'].includes(req.method) && !req.is('application/json')) return next(fail(415, 'Send requests as JSON.'));
    next();
  });
  app.use(express.json({ limit: '48kb' }));
  app.get('/', (req, res) => {
    res.json({ service: 'sr-furniture-api', status: 'running', health: '/api/health' });
  });
  app.get('/api/health', async (req, res) => {
    try {
      const { rows } = await useDb().query("SELECT to_regclass('furniture_ops.staff') IS NOT NULL AS ready");
      return res.status(rows[0].ready ? 200 : 503).json({ status: rows[0].ready ? 'ok' : 'migration_required' });
    } catch (error) {
      console.error('Database readiness:', error.code ?? error.name);
      return res.status(503).json({ status: 'database_unavailable' });
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    const input = z.object({ username, password: z.string().min(1).max(128) }).parse(req.body);
    const store = useDb();
    const bucket = digest(input.username);
    const { rows: attempts } = await store.query(`
      INSERT INTO furniture_ops.login_limits AS limits(bucket,attempts,expires_at) VALUES($1,1,now()+interval '15 minutes')
      ON CONFLICT (bucket) DO UPDATE SET attempts=CASE WHEN limits.expires_at<=now() THEN 1 ELSE LEAST(limits.attempts+1,1000) END,
      expires_at=CASE WHEN limits.expires_at<=now() THEN now()+interval '15 minutes' ELSE limits.expires_at END
      RETURNING attempts`, [bucket]);
    if (attempts[0].attempts > 10) throw fail(429, 'Too many attempts for this username. Try again in 15 minutes.');
    const { rows } = await store.query(`SELECT u.*, b.name AS branch_name
      FROM furniture_ops.staff u LEFT JOIN furniture_ops.branches b ON b.id=u.branch_id
      WHERE u.username=$1 AND u.active AND (u.role='admin' OR b.active)`, [input.username]);
    const user = rows[0];
    if (!(await verifyPassword(input.password, user?.password_hash))) throw fail(401, 'The username or password is incorrect.');
    const value = token();
    await store.transaction(async (client) => {
      const { rows: current } = await client.query('SELECT password_hash FROM furniture_ops.staff WHERE id=$1 AND active FOR UPDATE', [user.id]);
      if (current[0]?.password_hash !== user.password_hash) throw fail(401, 'Sign in again using your current credentials.');
      await client.query('DELETE FROM furniture_ops.login_limits WHERE bucket=$1 OR expires_at<=now()', [bucket]);
      await client.query('DELETE FROM furniture_ops.sessions WHERE expires_at<=now()');
      await client.query('INSERT INTO furniture_ops.sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3)', [digest(value), user.id, new Date(Date.now() + sessionMs)]);
    });
    sessionCookie(res, value, secure);
    res.json({ user: userInfo(user) });
  });
  app.post('/api/auth/logout', async (req, res) => {
    const value = readToken(req);
    if (value) await useDb().query('DELETE FROM furniture_ops.sessions WHERE token_hash=$1', [digest(value)]);
    sessionCookie(res, '', secure);
    res.json({ ok: true });
  });

  async function loadUser(req, res, next) {
    const value = readToken(req);
    if (value) {
      req.session = digest(value);
      const { rows } = await useDb().query(`SELECT u.id,u.username,u.name,u.role,u.branch_id,u.permissions,b.name AS branch_name
        FROM furniture_ops.sessions s JOIN furniture_ops.staff u ON s.user_id=u.id
        LEFT JOIN furniture_ops.branches b ON b.id=u.branch_id WHERE s.token_hash=$1 AND s.expires_at>now()
        AND u.active AND (u.role='admin' OR b.active)`, [req.session]);
      req.user = rows[0];
    }
    next();
  }
  app.get('/api/products/qr/:id', loadUser, async (req, res) => {
    const qr = uuid.parse(req.params.id);
    const { rows } = await useDb().query(`SELECT id,name,sku,model,size,category,description,price FROM furniture_ops.products
      WHERE qr_id=$1 AND active`, [qr]);
    if (!rows.length) throw fail(404, 'This furniture label is unavailable.');
    const { id, price, ...product } = rows[0];
    if (req.user && can(req.user, 'inventory')) {
      const stock = await useDb().query(`SELECT b.name,b.code,s.quantity FROM furniture_ops.stock s
        JOIN furniture_ops.branches b ON b.id=s.branch_id WHERE s.product_id=$1 AND ($2::uuid IS NULL OR s.branch_id=$2) AND b.active ORDER BY b.name`,
      [id, branchScope(req.user)]);
      if (req.user.role === 'admin' || stock.rows.length) {
        product.branches = stock.rows;
        product.selling_price = price;
      }
    }
    res.json({ product });
  });

  app.use('/api', loadUser, (req, res, next) => req.user ? next() : next(fail(401, 'Sign in to continue.')));
  app.get('/api/auth/me', (req, res) => res.json({ user: userInfo(req.user) }));
  app.post('/api/auth/password', async (req, res) => {
    const input = z.object({ current: z.string().max(128), password }).parse(req.body);
    const { rows } = await useDb().query('SELECT password_hash FROM furniture_ops.staff WHERE id=$1', [req.user.id]);
    if (!(await verifyPassword(input.current, rows[0].password_hash))) throw fail(400, 'The current password is incorrect.');
    const nextHash = await hashPassword(input.password);
    await useDb().transaction(async (client) => {
      const result = await client.query('UPDATE furniture_ops.staff SET password_hash=$2 WHERE id=$1 AND password_hash=$3', [req.user.id, nextHash, rows[0].password_hash]);
      if (!result.rowCount) throw fail(409, 'Your password changed during this request.');
      await client.query('DELETE FROM furniture_ops.sessions WHERE user_id=$1 AND token_hash<>$2', [req.user.id, req.session]);
    });
    res.json({ ok: true });
  });

  async function command(req, perform) {
    const requestId = req.get('idempotency-key');
    return useDb().transaction(async (client) => {
      if (!requestId) return perform(client);
      const id = uuid.parse(requestId);
      const fingerprint = digest(req.method + req.path + JSON.stringify(req.body ?? {}));
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [req.user.id, id]);
      const { rows } = await client.query('SELECT fingerprint,result FROM furniture_ops.commands WHERE user_id=$1 AND request_id=$2', [req.user.id,id]);
      if (rows.length) {
        if (rows[0].fingerprint !== fingerprint) throw fail(409, 'This request key has already been used.');
        return rows[0].result;
      }
      const result = await perform(client);
      await client.query('INSERT INTO furniture_ops.commands(user_id,request_id,fingerprint,result) VALUES($1,$2,$3,$4)', [req.user.id,id,fingerprint,result]);
      return result;
    });
  }

  app.get('/api/branch-options', async (req, res) => {
    const scope = can(req.user, 'transfers', 'write') ? null : branchScope(req.user);
    const { rows } = await useDb().query('SELECT id,code,name FROM furniture_ops.branches WHERE active AND ($1::uuid IS NULL OR id=$1) ORDER BY name',[scope]);
    res.json({ rows });
  });
  app.get('/api/branches', allow('stores'), async (req, res) => {
    const { rows } = await useDb().query(`SELECT b.id,b.code,b.name,b.address,b.active,
      COALESCE((SELECT SUM(s.quantity) FROM furniture_ops.stock s WHERE s.branch_id=b.id),0)::text AS quantity,
      (SELECT count(*)::int FROM furniture_ops.staff u WHERE u.branch_id=b.id AND u.active) AS managers
      FROM furniture_ops.branches b WHERE b.active AND ($1::uuid IS NULL OR b.id=$1) ORDER BY b.name`, [branchScope(req.user)]);
    res.json({ rows });
  });
  app.post('/api/branches', admin, async (req, res) => {
    const input = branchInput.parse(req.body);
    const { rows } = await useDb().query('INSERT INTO furniture_ops.branches(code,name,address) VALUES($1,$2,$3) RETURNING id', [input.code,input.name,input.address]);
    res.status(201).json(rows[0]);
  });
  app.patch('/api/branches/:id', admin, async (req, res) => {
    const input = branchInput.parse(req.body);
    const { rowCount } = await useDb().query('UPDATE furniture_ops.branches SET code=$2,name=$3,address=$4 WHERE id=$1 AND active', [uuid.parse(req.params.id),input.code,input.name,input.address]);
    if (!rowCount) throw fail(404, 'This branch is unavailable.');
    res.json({ ok: true });
  });
  app.delete('/api/branches/:id', admin, async (req, res) => {
    const id = uuid.parse(req.params.id);
    await useDb().transaction(async (client) => {
      const { rows } = await client.query('SELECT id FROM furniture_ops.branches WHERE id=$1 AND active FOR UPDATE',[id]);
      if (!rows.length) throw fail(404, 'This branch is unavailable.');
      const result = await client.query(`SELECT EXISTS(SELECT 1 FROM furniture_ops.stock WHERE branch_id=$1 AND quantity>0)
        OR EXISTS(SELECT 1 FROM furniture_ops.staff WHERE branch_id=$1 AND active)
        OR EXISTS(SELECT 1 FROM furniture_ops.transfers WHERE (origin_id=$1 OR destination_id=$1) AND status IN ('planned','shipped')) AS occupied`,[id]);
      if (result.rows[0].occupied) throw fail(409, 'Close transfers, remove active managers and move out remaining stock before deleting this branch.');
      await client.query('UPDATE furniture_ops.branches SET active=false WHERE id=$1',[id]);
    });
    res.json({ ok: true });
  });

  app.get('/api/managers', admin, async (req, res) => {
    const { rows } = await useDb().query(`SELECT u.id,u.username,u.name,u.branch_id,u.permissions,u.active,b.name AS branch_name
      FROM furniture_ops.staff u JOIN furniture_ops.branches b ON b.id=u.branch_id WHERE u.role='manager' ORDER BY u.active DESC,u.name`);
    res.json({ rows });
  });
  app.post('/api/managers', admin, async (req, res) => {
    const input = managerInput.extend({ password }).parse(req.body);
    const newHash = await hashPassword(input.password);
    const result = await useDb().transaction(async (client) => {
      await activeBranches(client,[input.branch_id]);
      const { rows } = await client.query(`INSERT INTO furniture_ops.staff(username,name,password_hash,role,branch_id,permissions,active)
        VALUES($1,$2,$3,'manager',$4,$5,$6) RETURNING id`, [input.username,input.name,newHash,input.branch_id,input.permissions,input.active]);
      return rows[0];
    });
    res.status(201).json(result);
  });
  app.patch('/api/managers/:id', admin, async (req, res) => {
    const input = managerInput.parse(req.body);
    const id = uuid.parse(req.params.id);
    const newHash = input.password ? await hashPassword(input.password) : null;
    await useDb().transaction(async (client) => {
      await activeBranches(client,[input.branch_id]);
      const result = await client.query(`UPDATE furniture_ops.staff SET username=$2,name=$3,branch_id=$4,permissions=$5,active=$6,password_hash=COALESCE($7,password_hash)
        WHERE id=$1 AND role='manager'`, [id,input.username,input.name,input.branch_id,input.permissions,input.active,newHash]);
      if (!result.rowCount) throw fail(404, 'This manager is unavailable.');
      if (newHash || !input.active) await client.query('DELETE FROM furniture_ops.sessions WHERE user_id=$1',[id]);
    });
    res.json({ ok: true });
  });
  app.delete('/api/managers/:id', admin, async (req, res) => {
    const id = uuid.parse(req.params.id);
    await useDb().transaction(async (client) => {
      const result = await client.query("UPDATE furniture_ops.staff SET active=false WHERE id=$1 AND role='manager'",[id]);
      if (!result.rowCount) throw fail(404, 'This manager is unavailable.');
      await client.query('DELETE FROM furniture_ops.sessions WHERE user_id=$1',[id]);
    });
    res.json({ ok: true });
  });

  app.get('/api/product-options', async (req, res) => {
    if (!['inventory','movements','sales','transfers'].some((area) => can(req.user, area, 'write'))) throw fail(403,'Your account cannot record stock actions.');
    const q = text(120).default('').parse(req.query.q);
    const { rows } = await useDb().query(`SELECT p.id,p.name,p.sku,p.model,p.size,
      (SELECT COALESCE(sum(s.quantity),0)::text FROM furniture_ops.stock s WHERE s.product_id=p.id AND ($1::uuid IS NULL OR s.branch_id=$1)) AS quantity
      FROM furniture_ops.products p WHERE p.active AND ($1::uuid IS NULL OR EXISTS(SELECT 1 FROM furniture_ops.stock s WHERE s.product_id=p.id AND s.branch_id=$1))
      AND ($2='' OR strpos(lower(concat_ws(' ',p.sku,p.name,p.model,p.size)),lower($2))>0) ORDER BY p.name,p.id LIMIT 100`,
    [branchScope(req.user), q]);
    res.json({ rows });
  });
  app.get('/api/inventory', allow('inventory'), async (req, res) => {
    const input = listQuery.extend({ stock: z.enum(['all','available','empty']).default('all') }).parse(req.query);
    const scope = branchScope(req.user,input.branch);
    const { rows } = await useDb().query(`SELECT p.*, f.quantity, f.branches FROM furniture_ops.products p
      CROSS JOIN LATERAL (
        SELECT COALESCE(sum(s.quantity),0)::text AS quantity,
        COALESCE(jsonb_agg(jsonb_build_object('id',b.id,'name',b.name,'quantity',s.quantity) ORDER BY b.name),'[]') AS branches
        FROM furniture_ops.stock s JOIN furniture_ops.branches b ON b.id=s.branch_id
        WHERE s.product_id=p.id AND b.active AND ($1::uuid IS NULL OR s.branch_id=$1)
      ) f
      WHERE p.active AND ($1::uuid IS NULL OR jsonb_array_length(f.branches)>0)
        AND ($2='' OR strpos(lower(concat_ws(' ',p.sku,p.name,p.model,p.size,p.category)),lower($2))>0)
        AND ($3='all' OR ($3='available' AND f.quantity::bigint>0) OR ($3='empty' AND f.quantity::bigint=0))
      ORDER BY p.name,p.id LIMIT $4 OFFSET $5`, [scope,input.q,input.stock,limit+1,(input.page-1)*limit]);
    res.json({ rows: rows.slice(0,limit), hasMore: rows.length>limit });
  });
  app.post('/api/inventory', allow('inventory','write'), async (req, res) => {
    const input = itemInput.extend({ branch_id: uuid, quantity: z.number().int().min(0).max(1000000) }).parse(req.body);
    branchScope(req.user,input.branch_id);
    const entry = await command(req, async (client) => {
      await activeBranches(client,[input.branch_id]);
      const { rows } = await client.query(`INSERT INTO furniture_ops.products(sku,name,model,size,category,description,cost,price)
        VALUES(COALESCE($1,'SR-' || upper(left(replace(gen_random_uuid()::text,'-',''),12))),$2,$3,$4,$5,$6,$7,$8) RETURNING id,qr_id,sku,cost`,
      [input.sku ?? null,input.name,input.model,input.size,input.category,input.description,input.cost,input.price]);
      const { cost, ...product } = rows[0];
      if (input.quantity) await ledger(client,{ product: rows[0], branch: input.branch_id, kind:'opening',qty:input.quantity,user:req.user,note:'Opening stock' });
      else await client.query('INSERT INTO furniture_ops.stock(product_id,branch_id,quantity) VALUES($1,$2,0)',[product.id,input.branch_id]);
      return product;
    });
    res.status(201).json(entry);
  });
  app.patch('/api/inventory/:id', admin, async (req, res) => {
    const input = itemInput.parse(req.body);
    const result = await useDb().query(`UPDATE furniture_ops.products SET sku=COALESCE($2,sku),name=$3,model=$4,size=$5,category=$6,description=$7,cost=$8,price=$9
      WHERE id=$1 AND active`,[uuid.parse(req.params.id),input.sku ?? null,input.name,input.model,input.size,input.category,input.description,input.cost,input.price]);
    if (!result.rowCount) throw fail(404,'This furniture item is unavailable.');
    res.json({ ok:true });
  });
  app.delete('/api/inventory/:id', admin, async (req, res) => {
    const id = uuid.parse(req.params.id);
    await useDb().transaction(async (client) => {
      const { rows } = await client.query('SELECT id FROM furniture_ops.products WHERE id=$1 AND active FOR UPDATE',[id]);
      if (!rows.length) throw fail(404,'This furniture item is unavailable.');
      const result = await client.query(`SELECT EXISTS(SELECT 1 FROM furniture_ops.stock WHERE product_id=$1 AND quantity>0)
        OR EXISTS(SELECT 1 FROM furniture_ops.transfers WHERE product_id=$1 AND status IN ('planned','shipped')) AS occupied`,[id]);
      if (result.rows[0].occupied) throw fail(409,'Move out remaining stock and close transfers before deleting this item.');
      await client.query('UPDATE furniture_ops.products SET active=false WHERE id=$1',[id]);
    });
    res.json({ ok:true });
  });

  async function postMovement(req, res, purpose) {
    const input = z.object({
      product_id: uuid, branch_id: uuid, quantity: units, kind: z.enum(purpose === 'sales' ? ['sale','return'] : ['receipt','dispatch']),
      note: text(550).default(''), unit_price: amount.optional(),
    }).parse(req.body);
    branchScope(req.user,input.branch_id);
    res.status(201).json(await command(req, async (client) => {
      await activeBranches(client,[input.branch_id]);
      const product = await activeProduct(client,input.product_id);
      const price = purpose === 'sales' ? input.unit_price ?? Number(product.price) : 0;
      if (purpose === 'sales' && !(price > 0)) throw fail(400, 'Enter a selling price greater than zero.');
      if (req.user.role !== 'admin') {
        const scoped = await client.query('SELECT 1 FROM furniture_ops.stock WHERE product_id=$1 AND branch_id=$2',[input.product_id,input.branch_id]);
        if (!scoped.rows.length) throw fail(404,'This item is not assigned to your branch.');
      }
      const sign = ['sale','dispatch'].includes(input.kind) ? -1 : 1;
      return ledger(client,{ product,branch:input.branch_id,kind:input.kind,qty:sign*input.quantity,note:input.note,user:req.user,price });
    }));
  }
  app.post('/api/movements',allow('movements','write'),(req,res) => postMovement(req,res,'movements'));
  app.post('/api/sales',allow('sales','write'),(req,res) => postMovement(req,res,'sales'));

  async function activity(req, res, selling) {
    const input = listQuery.merge(reportQuery).extend({ kind: z.enum(['','opening','receipt','dispatch','sale','return','transfer_out','transfer_in']).default('') }).parse(req.query);
    const scope = branchScope(req.user,input.branch);
    const { rows } = await useDb().query(`SELECT m.id,m.kind,m.quantity,m.note,m.created_at,p.name,p.sku,p.model,b.name AS branch_name,
      CASE WHEN $6 THEN m.unit_price ELSE NULL END AS unit_price
      FROM furniture_ops.movements m JOIN furniture_ops.products p ON p.id=m.product_id
      JOIN furniture_ops.branches b ON b.id=m.branch_id
      WHERE ${range.replaceAll('created_at','m.created_at')} AND ($2::uuid IS NULL OR m.branch_id=$2)
      AND ($3='' OR strpos(lower(concat_ws(' ',m.id,p.name,p.sku,p.model,b.name,m.note)),lower($3))>0)
      AND ($4='' OR m.kind=$4) AND (NOT $5 OR m.kind IN ('sale','return'))
      ORDER BY m.created_at DESC,m.id DESC LIMIT $7 OFFSET $8`,
    [input.month,scope,input.q,input.kind,selling,can(req.user,'sales'),limit+1,(input.page-1)*limit]);
    res.json({ rows: rows.slice(0,limit), hasMore: rows.length>limit });
  }
  app.get('/api/movements',allow('movements'),(req,res) => activity(req,res,false));
  app.get('/api/sales',allow('sales'),(req,res) => activity(req,res,true));

  async function report(req,res, salesOnly) {
    const input = reportQuery.parse(req.query);
    const scope = branchScope(req.user,input.branch);
    const db = useDb();
    const scopeFilter = 'AND ($2::uuid IS NULL OR branch_id=$2)';
    const monthly = db.query(`SELECT coalesce(sum(quantity) FILTER(WHERE quantity>0),0)::text AS received,
      coalesce(-sum(quantity) FILTER(WHERE quantity<0),0)::text AS outgoing,
      coalesce(-sum(quantity) FILTER(WHERE kind IN ('sale','return')),0)::text AS units_sold,
      coalesce(-sum(quantity*unit_price) FILTER(WHERE kind IN ('sale','return')),0)::text AS net_sales,
      coalesce(-sum(quantity*(unit_price-unit_cost)) FILTER(WHERE kind IN ('sale','return')),0)::text AS gross_profit
      FROM furniture_ops.movements WHERE ${range} ${scopeFilter}`,[input.month,scope]);
    const history = db.query(`WITH months AS (
      SELECT generate_series((($1 || '-01')::date-interval '5 months'),($1 || '-01')::date,interval '1 month') AS start
    ), totals AS (
      SELECT date_trunc('month', created_at AT TIME ZONE 'Asia/Kolkata') AS month,
        sum(-quantity*unit_price) AS value FROM furniture_ops.movements
      WHERE kind IN ('sale','return') ${scopeFilter}
        AND created_at >= ((($1 || '-01')::date-interval '5 months') AT TIME ZONE 'Asia/Kolkata')
        AND created_at < ((($1 || '-01')::date+interval '1 month') AT TIME ZONE 'Asia/Kolkata')
      GROUP BY 1
    ) SELECT to_char(months.start,'Mon YYYY') AS label, coalesce(totals.value,0)::text AS value FROM months LEFT JOIN totals ON totals.month=months.start ORDER BY months.start`,[input.month,scope]);
    const categories = salesOnly ? Promise.resolve({ rows: [] }) : db.query(`SELECT COALESCE(NULLIF(p.category,''),'Other') AS category,
      COALESCE(sum(s.quantity),0)::text AS quantity
      FROM furniture_ops.stock s JOIN furniture_ops.products p ON p.id=s.product_id JOIN furniture_ops.branches b ON b.id=s.branch_id
      WHERE p.active AND b.active AND ($1::uuid IS NULL OR s.branch_id=$1) GROUP BY 1 HAVING sum(s.quantity)>0 ORDER BY sum(s.quantity) DESC,1`,[scope]);
    const [month,trend,mix] = await Promise.all([monthly,history,categories]);
    const totals = month.rows[0];
    const stock = { received:totals.received, outgoing:totals.outgoing, quantity:mix.rows.reduce((sum,row) => sum+Number(row.quantity),0), categories:mix.rows };
    if (!salesOnly && !can(req.user,'sales')) return res.json(stock);
    res.json({ ...stock, ...totals, series:trend.rows });
  }
  app.get('/api/overview',allow('overview'),(req,res) => report(req,res,false));
  app.get('/api/sales-summary',allow('sales'),(req,res) => report(req,res,true));

  app.get('/api/transfers',allow('transfers'),async (req,res) => {
    const input = listQuery.extend({ status: z.enum(['','planned','shipped','received','cancelled']).default('') }).parse(req.query);
    const scope = branchScope(req.user,input.branch);
    const { rows } = await useDb().query(`SELECT t.*,p.name,p.sku,b.name AS origin,c.name AS destination
      FROM furniture_ops.transfers t JOIN furniture_ops.products p ON p.id=t.product_id
      JOIN furniture_ops.branches b ON b.id=t.origin_id JOIN furniture_ops.branches c ON c.id=t.destination_id
      WHERE ($1::uuid IS NULL OR t.origin_id=$1 OR t.destination_id=$1)
      AND ($2='' OR strpos(lower(concat_ws(' ',t.id,p.name,p.sku,b.name,c.name,t.note)),lower($2))>0)
      AND ($3='' OR t.status=$3) ORDER BY t.created_at DESC,t.id DESC LIMIT $4 OFFSET $5`,[scope,input.q,input.status,limit+1,(input.page-1)*limit]);
    res.json({ rows:rows.slice(0,limit),hasMore:rows.length>limit });
  });
  app.post('/api/transfers',allow('transfers','write'),async (req,res) => {
    const input = z.object({ product_id:uuid, origin_id:uuid, destination_id:uuid, quantity:units,note:text(550).default('') }).parse(req.body);
    branchScope(req.user,input.origin_id);
    if (input.origin_id===input.destination_id) throw fail(400,'Select two different branches.');
    res.status(201).json(await command(req,async (client) => {
      await activeBranches(client,[input.origin_id,input.destination_id]);
      await activeProduct(client,input.product_id);
      const { rows: onHand } = await client.query('SELECT quantity FROM furniture_ops.stock WHERE product_id=$1 AND branch_id=$2',[input.product_id,input.origin_id]);
      if ((onHand[0]?.quantity ?? 0)<input.quantity) throw fail(409,'There is insufficient stock at the origin branch.');
      const { rows } = await client.query(`INSERT INTO furniture_ops.transfers(product_id,origin_id,destination_id,quantity,note,created_by)
        VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,[input.product_id,input.origin_id,input.destination_id,input.quantity,input.note,req.user.id]);
      return rows[0];
    }));
  });
  app.post('/api/transfers/:id/:action',allow('transfers','write'),async (req,res) => {
    const id = uuid.parse(req.params.id);
    const action = z.enum(['ship','receive','cancel']).parse(req.params.action);
    res.json(await command(req,async (client) => {
      const { rows } = await client.query('SELECT * FROM furniture_ops.transfers WHERE id=$1 FOR UPDATE',[id]);
      const entry = rows[0];
      if (!entry) throw fail(404,'This transfer is unavailable.');
      const receiving = action==='receive';
      const branch = receiving ? entry.destination_id : entry.origin_id;
      branchScope(req.user,branch);
      if (entry.status !== (receiving ? 'shipped' : 'planned')) throw fail(409,'The transfer is no longer at the required stage.');
      await activeBranches(client,[entry.origin_id,entry.destination_id]);
      const product = await activeProduct(client,entry.product_id);
      if (action!=='cancel') await ledger(client,{ product,branch,kind:receiving?'transfer_in':'transfer_out',
        qty:receiving?entry.quantity:-entry.quantity,note:entry.note,user:req.user,transfer:id });
      const status = { ship:'shipped',receive:'received',cancel:'cancelled' }[action];
      await client.query(`UPDATE furniture_ops.transfers SET status=$2,
        shipped_at=CASE WHEN $2='shipped' THEN now() ELSE shipped_at END,
        received_at=CASE WHEN $2='received' THEN now() ELSE received_at END WHERE id=$1`,[id,status]);
      return { status };
    }));
  });

  app.use((req,res) => res.status(404).json({error:'This endpoint does not exist.'}));
  app.use((error,req,res,next) => {
    if (error instanceof ZodError) return res.status(400).json({error: error.issues.map((issue) => (issue.path.join('.') || 'Request') + ' · ' + issue.message).join(' ')});
    if (error.code==='23505') return res.status(409).json({error:'That code, SKU or username is already in use.'});
    if (Number.isInteger(error.status)) return res.status(error.status).json({error:error.status>=500?'The request could not be completed.':error.message});
    console.error('API error:',error.code ?? error.name);
    res.status(500).json({error:'The service could not complete this request. Try again.'});
  });
  return app;
}

export default createApp();
