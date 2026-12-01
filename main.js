// Server-side logic for the café site. Runs inside Appwrite with a trusted key, so prices,
// discounts, roles and order status changes are decided here and cannot be faked from the browser.
import { Client, Databases, Users, Query, ID, Permission, Role } from 'node-appwrite';

const bad = m => { const e = new Error(m); e.user = true; return e };

const own = ['create', 'read', 'update', 'delete'].map(a => `${a}("label:owner")`);
const COLS = {
  settings: { perms: ['read("any")', ...own], sec: false, str: { name: 255, tagline: 255, about: 1000, hours: 500, wifi: 255, wpass: 255, addr: 500, phone: 100, review: 500, cur: 10 }, int: ['goal'], flt: ['rv'] },
  menu: { perms: ['read("any")', ...own], sec: false, str: { name: 255, desc: 1000, cat: 100, emoji: 20, img: 64 }, flt: ['price'], bool: { avail: true } },
  offers: { perms: ['read("any")', ...own], sec: false, str: { title: 255, text: 1000, code: 100 }, flt: ['pct'], bool: { on: true } },
  tables: { perms: own, sec: false, str: { code: 100 } },
  feedback: { perms: ['create("users")', 'read("label:owner")', 'delete("label:owner")'], sec: false, str: { name: 255, text: 2000 }, int: ['rating'], flt: ['at'] },
  loyalty: { perms: ['read("label:owner")'], sec: false, str: { name: 255 }, int: ['stamps', 'total'], flt: ['at'] },
  orders: { perms: ['read("label:owner")', 'read("label:kitchen")', 'read("label:staff")'], sec: true,
    str: { no: 32, name: 100, type: 20, table: 20, note: 500, items: 8000, code: 100, status: 20, loy: 20 },
    flt: ['subtotal', 'discount', 'total', 'createdAt', 'acceptedAt', 'prepMin', 'updatedAt'], bool: { redeem: false, stamped: false } }
};


// Creates any missing tables (collections), permissions and the photo bucket inside the existing database.
async function runSetup(endpoint, project, key, DB) {
  const BUCKET = process.env.BUCKET_ID || 'menu-photos';
  const H = { 'content-type': 'application/json', 'x-appwrite-project': project, 'x-appwrite-key': key };
  const log = [];
  const call = async (m, p, b, label) => {
    const r = await fetch(endpoint + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined });
    const t = await r.text(); let j = {}; try { j = JSON.parse(t) } catch { j = { message: t } }
    if (r.ok) { log.push('created: ' + label); return }
    if (r.status === 409) { log.push('already exists: ' + label); return }
    log.push('FAILED: ' + label + ' -> ' + r.status + ' ' + (j.message || t));
    if (r.status === 401 || r.status === 403) throw bad('The function is not allowed to create tables. In the function settings, enable all Databases and Storage scopes, then redeploy.');
    if (r.status === 404 && label.startsWith('collection')) throw bad('Database ' + DB + ' was not found. Check DATABASE_ID in the function variables.');
  };
  for (const [id, c] of Object.entries(COLS)) {
    await call('POST', `/databases/${DB}/collections`, { collectionId: id, name: id, permissions: c.perms, documentSecurity: c.sec }, 'collection ' + id);
    const base = `/databases/${DB}/collections/${id}/attributes`;
    for (const [k, size] of Object.entries(c.str || {})) await call('POST', base + '/string', { key: k, size, required: false }, `${id}.${k}`);
    for (const k of c.int || []) await call('POST', base + '/integer', { key: k, required: false }, `${id}.${k}`);
    for (const k of c.flt || []) await call('POST', base + '/float', { key: k, required: false }, `${id}.${k}`);
    for (const [k, d] of Object.entries(c.bool || {})) await call('POST', base + '/boolean', { key: k, required: false, default: d }, `${id}.${k}`);
  }
  await call('POST', '/storage/buckets', { bucketId: BUCKET, name: 'Menu photos', permissions: ['read("any")', 'create("label:owner")', 'update("label:owner")', 'delete("label:owner")'],
    fileSecurity: false, enabled: true, maximumFileSize: 5242880, allowedFileExtensions: ['jpg', 'jpeg', 'png', 'webp'] }, 'photo bucket ' + BUCKET);
  const failed = log.filter(x => x.startsWith('FAILED'));
  return { done: failed.length === 0, failed, steps: log.length };
}

export default async ({ req, res, error }) => {
  const KEY = process.env.APPWRITE_API_KEY || req.headers['x-appwrite-key'];
  const client = new Client()
    .setEndpoint(process.env.APPWRITE_FUNCTION_API_ENDPOINT)
    .setProject(process.env.APPWRITE_FUNCTION_PROJECT_ID)
    .setKey(KEY);
  const db = new Databases(client), users = new Users(client), D = process.env.DATABASE_ID || '6b05460c002a9bb0a7ac';
  const uid = req.headers['x-appwrite-user-id'];
  if (!uid) return res.json({ error: 'Please sign in first' }, 401);
  let b = req.bodyJson;
  if (!b) { try { b = JSON.parse(req.bodyText || req.body || '{}') } catch { b = {} } }

  const get = (c, id) => db.getDocument({ databaseId: D, collectionId: c, documentId: id });
  const list = (c, q = []) => db.listDocuments({ databaseId: D, collectionId: c, queries: q });
  const upd = (c, id, data) => db.updateDocument({ databaseId: D, collectionId: c, documentId: id, data });
  const settings = async () => { try { return await get('settings', 'main') } catch { return {} } };
  const goal = async () => +(await settings()).goal || 8;
  const checkTable = async (t, c) => {
    t = String(t || '').toLowerCase(); const wrong = bad('Table number or access code is wrong');
    if (!/^[a-z0-9]+$/.test(t)) throw wrong;
    let d; try { d = await get('tables', t) } catch { throw wrong }
    if (String(d.code).toLowerCase() !== String(c || '').trim().toLowerCase()) throw wrong;
    return t;
  };

  try {
    const me = await users.get({ userId: uid }), L = me.labels || [];
    const owner = L.includes('owner'), K = owner || L.includes('kitchen'), St = owner || L.includes('staff');

    switch (b.action) {
      case 'verifyTable':
        await checkTable(b.table, b.code); return res.json({ ok: true });

      case 'placeOrder': {
        const t = await checkTable(b.table, b.code);
        const name = String(b.name || '').trim().slice(0, 60), note = String(b.note || '').trim().slice(0, 300);
        if (!name) throw bad('Please enter your name');
        const its = Array.isArray(b.items) ? b.items.slice(0, 40) : [];
        if (!its.length) throw bad('Your cart is empty');
        const ids = [...new Set(its.map(i => String(i.id)))];
        const menu = (await list('menu', [Query.equal('$id', ids), Query.limit(100)])).documents;
        const lines = [];
        for (const i of its) {
          const m = menu.find(x => x.$id === String(i.id)), n = Math.floor(+i.qty);
          if (!m || m.avail === false) throw bad('An item in your cart is no longer available');
          if (!(n >= 1 && n <= 50)) throw bad('Invalid quantity');
          lines.push({ id: m.$id, name: m.name, price: +m.price, qty: n });
        }
        const sub = lines.reduce((a, i) => a + i.price * i.qty, 0);
        let d = 0, code = '';
        if (b.offer) {
          const o = (await list('offers', [Query.limit(100)])).documents.find(x => x.on !== false && String(x.code || '').toLowerCase() === String(b.offer).toLowerCase());
          if (o) { d = Math.round(sub * (+o.pct || 0) / 100); code = o.code }
        }
        let rw = 0, cardId = '';
        if (b.card) {
          try {
            const c = await get('loyalty', String(b.card).toUpperCase()); cardId = c.$id;
            const g = await goal();
            if (b.redeem && (c.stamps || 0) >= g) {
              rw = Math.min(sub - d, +(await settings()).rv || 200);
              if (rw > 0) await upd('loyalty', c.$id, { stamps: c.stamps - g });
            }
          } catch {}
        }
        for (let k = 0; k < 5; k++) {
          const no = (Date.now().toString(36).slice(-5) + Math.random().toString(36).slice(2, 5)).toUpperCase();
          try {
            await db.createDocument({ databaseId: D, collectionId: 'orders', documentId: no, permissions: [Permission.read(Role.user(uid))],
              data: { no, name, type: t === 'takeaway' ? 'takeaway' : 'table', table: t === 'takeaway' ? '' : t, note, items: JSON.stringify(lines),
                subtotal: sub, discount: d + rw, code, total: sub - d - rw, status: 'Pending', createdAt: Date.now(), acceptedAt: 0, prepMin: 0,
                updatedAt: Date.now(), loy: cardId, redeem: rw > 0, stamped: false } });
            return res.json({ id: no, no, total: sub - d - rw });
          } catch (e) { if (e.code !== 409) throw e }
        }
        throw bad('Could not create the order, please try again');
      }

      case 'updateOrder': {
        const o = await get('orders', String(b.id)), a = b.act, s = o.status, now = Date.now(); let p = null;
        if (a === 'accept' && K && s === 'Pending' && [15, 20, 25].includes(+b.x)) p = { status: 'Accepted', acceptedAt: now, prepMin: +b.x };
        else if (a === 'reject' && K && s === 'Pending') p = { status: 'Cancelled' };
        else if (a === 'preparing' && K && s === 'Accepted') p = { status: 'Preparing' };
        else if (a === 'ready' && (K || St) && (s === 'Accepted' || s === 'Preparing')) p = { status: 'Ready' };
        else if (a === 'complete' && (K || St) && s === 'Ready') p = { status: 'Completed', stamped: true };
        else if (a === 'table' && (K || St) && s !== 'Completed' && s !== 'Cancelled') {
          const t = String(b.x || '').trim().toLowerCase();
          if (t && !/^[a-z0-9]{1,12}$/.test(t)) throw bad('Use letters and numbers only');
          p = { table: t === 'takeaway' ? '' : t, type: t && t !== 'takeaway' ? 'table' : 'takeaway' };
        }
        if (!p) throw bad('That action is not allowed for this order');
        await upd('orders', o.$id, { ...p, updatedAt: now });
        if (a === 'complete' && o.loy && !o.stamped) { try { const c = await get('loyalty', o.loy); await upd('loyalty', c.$id, { stamps: (c.stamps || 0) + 1, total: (c.total || 0) + 1 }) } catch {} }
        if (a === 'reject' && o.loy && o.redeem) { try { const c = await get('loyalty', o.loy); await upd('loyalty', c.$id, { stamps: (c.stamps || 0) + await goal() }) } catch {} }
        return res.json({ ok: true });
      }

      case 'loyaltyJoin': {
        const name = String(b.name || '').trim().slice(0, 60); if (!name) throw bad('Please enter your name');
        for (let k = 0; k < 5; k++) {
          const id = Math.random().toString(36).slice(2, 8).toUpperCase();
          try { await db.createDocument({ databaseId: D, collectionId: 'loyalty', documentId: id, data: { name, stamps: 0, total: 0, at: Date.now() } }); return res.json({ id }) }
          catch (e) { if (e.code !== 409) throw e }
        }
        throw bad('Could not create the card, please try again');
      }
      case 'loyaltyGet': {
        let c; try { c = await get('loyalty', String(b.id || '').toUpperCase()) } catch { throw bad('Card number not found') }
        return res.json({ card: { name: c.name, stamps: c.stamps || 0, total: c.total || 0 } });
      }

      case 'setupDb':
        if (!owner) throw bad('Owner access required');
        return res.json(await runSetup(process.env.APPWRITE_FUNCTION_API_ENDPOINT, process.env.APPWRITE_FUNCTION_PROJECT_ID, KEY, D));

      case 'members':
        if (!owner) throw bad('Owner access required');
        return res.json({ count: (await list('loyalty', [Query.limit(1)])).total });

      case 'staffList': {
        if (!owner) throw bad('Owner access required');
        const r = await users.list({ queries: [Query.limit(100)] });
        return res.json({ users: r.users.map(u => ({ id: u.$id, name: u.name, email: u.email, role: ['owner', 'kitchen', 'staff'].find(x => (u.labels || []).includes(x)) })).filter(u => u.role) });
      }
      case 'staffCreate': {
        if (!owner) throw bad('Owner access required');
        const email = String(b.email || '').trim(), role = b.role;
        if (!/^\S+@\S+\.\S+$/.test(email)) throw bad('Enter a valid email address');
        if (String(b.password || '').length < 8) throw bad('Password must be at least 8 characters');
        if (!['kitchen', 'staff'].includes(role)) throw bad('Choose Kitchen or Staff');
        const u = await users.create({ userId: ID.unique(), email, password: String(b.password), name: String(b.name || '').slice(0, 60) });
        await users.updateLabels({ userId: u.$id, labels: [role] });
        return res.json({ ok: true });
      }
      case 'staffRemove': {
        if (!owner) throw bad('Owner access required');
        const t = await users.get({ userId: String(b.id) });
        if ((t.labels || []).includes('owner') || t.$id === uid) throw bad('That account cannot be removed here');
        await users.delete({ userId: t.$id }); return res.json({ ok: true });
      }
      default: throw bad('Unknown request');
    }
  } catch (e) {
    error(String(e && e.message || e));
    return res.json({ error: e.user ? e.message : 'Something went wrong. Please try again.' }, e.user ? 400 : 500);
  }
};
