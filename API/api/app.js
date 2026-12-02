// "shelf" phone app: everything the library side of the app needs, in one call.
// GET /api/app?key=...  -> { books: [...], series: [...], fics: [...], genres: [...] }
//   books  every book in [all books] (any status) with id, status, rating, dates, price, series
//   series each series with its books in order of when you read them
//   fics   finished fanfics for the gamma draconis archive
// POST /api/app?key=...  { id, kind: 'book'|'fic', action: 'start'|'finish'|'stop'|'pause' }
//   changes a book's or fic's reading status in Notion (and sets date started / date finished)
// Names of authors, genres and series come from their own databases in one query each (fast),
// instead of looking up every linked page one by one.
// Your secret token stays here on the server (an environment variable), never in the web page.

const SERIES_DB = () => process.env.NOTION_SERIES_DB || 'dccef276b3c282a09763876aa870e772';
const FICS_DB = () => process.env.NOTION_FICS_DB || '335ef276b3c280a0a264000b5ea183e3';

const API = 'https://api.notion.com/v1';
const headers = () => ({
  Authorization: 'Bearer ' + process.env.NOTION_TOKEN,
  'Notion-Version': '2025-09-03',
  'Content-Type': 'application/json',
});
async function notion(path, opts) {
  const r = await fetch(API + path, { headers: headers(), ...opts });
  if (!r.ok) throw new Error('Notion ' + r.status + ': ' + (await r.text()).slice(0, 300));
  return r.json();
}
const sources = {};
async function sourceId(id) {
  let clean = id.replace(/-/g, '').match(/[0-9a-f]{32}/i)?.[0] || id;
  if (sources[clean]) return sources[clean];
  let out = clean;
  try {
    const db = await notion('/databases/' + clean);
    if (db.data_sources && db.data_sources[0]) out = db.data_sources[0].id;
  } catch (e) { /* already a data source ID */ }
  return (sources[clean] = out);
}
async function queryAll(dbId, body = {}) {
  if (!dbId) return [];
  const ds = await sourceId(dbId);
  let out = [], cursor;
  do {
    const j = await notion('/data_sources/' + ds + '/query', {
      method: 'POST',
      body: JSON.stringify({ page_size: 100, start_cursor: cursor, ...body }),
    });
    out.push(...j.results);
    cursor = j.has_more && out.length < 3000 ? j.next_cursor : undefined;
  } while (cursor);
  return out;
}

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const prop = (pr, name) => pr[name] || pr[Object.keys(pr).find((k) => norm(k) === norm(name))];
const titleOf = (pg) => {
  const t = Object.values(pg.properties).find((p) => p.type === 'title');
  return t ? t.title.map((x) => x.plain_text).join('').trim() : '';
};
const relIds = (p) => (p && p.type === 'relation' ? p.relation.map((x) => x.id) : []);
const dateOf = (p) => (p && p.type === 'date' && p.date ? p.date.start.slice(0, 10) : null);
const num = (p) => (p && p.type === 'number' && typeof p.number === 'number' ? p.number : null);
const sel = (p) => (p && p.type === 'select' && p.select ? p.select.name : p && p.type === 'status' && p.status ? p.status.name : '');
const multi = (p) => (p && p.type === 'multi_select' ? p.multi_select.map((x) => x.name) : []);
const url = (p) => (p && p.type === 'url' ? p.url : null);
const stars = (p) => {
  if (!p) return 0;
  let v = 0;
  if (p.type === 'number') v = p.number || 0;
  else if (p.type === 'select' && p.select) v = (p.select.name.match(/[⭐★]/g) || []).length || parseFloat(p.select.name) || 0;
  return Math.max(0, Math.min(5, Math.round(v)));
};
const textOf = (p) => (p && p.type === 'rich_text' ? p.rich_text.map((x) => x.plain_text).join('') : '');
const idmap = (pages) => Object.fromEntries(pages.map((pg) => [pg.id, titleOf(pg)]));


const STATUS = {
  book: { prop: 'status', start: 'reading', finish: 'read', stop: 'stopped', pause: 'to read' },
  fic: { prop: 'reading status', start: 'currently reading', finish: 'read', stop: 'DNF', pause: 'paused' },
};
const today = () => new Date().toISOString().slice(0, 10);
async function change(req, res) {
  let body = req.body || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const kind = body.kind === 'fic' ? 'fic' : 'book';
  const H = STATUS[kind], action = String(body.action || '');
  if (!/^[0-9a-f-]{32,36}$/i.test(body.id || '')) return res.status(400).json({ error: 'Missing book id.' });
  if (!H[action] || action === 'prop') return res.status(400).json({ error: 'Unknown action.' });
  const page = await notion('/pages/' + body.id);
  const want = (await sourceId(kind === 'fic' ? FICS_DB() : process.env.NOTION_BOOKS_DB)).replace(/-/g, '');
  const parent = String((page.parent && (page.parent.data_source_id || page.parent.database_id)) || '').replace(/-/g, '');
  const parentDb = String((page.parent && page.parent.database_id) || '').replace(/-/g, '');
  const wantDb = String(kind === 'fic' ? FICS_DB() : process.env.NOTION_BOOKS_DB).replace(/-/g, '').match(/[0-9a-f]{32}/i)?.[0] || '';
  if (parent !== want && parentDb !== wantDb) return res.status(400).json({ error: 'That page is not in your ' + (kind === 'fic' ? 'fanfic list.' : 'books.') });
  const pr = page.properties, key = (n) => Object.keys(pr).find((k) => norm(k) === norm(n));
  const properties = {};
  const sk = key(H.prop);
  if (sk) properties[sk] = pr[sk].type === 'select' ? { select: { name: H[action] } } : { status: { name: H[action] } };
  const day = /^\d{4}-\d{2}-\d{2}$/.test(body.date || '') ? body.date : today();
  const ds = key('date started'), df = key('date finished');
  if (action === 'start' && ds && !(pr[ds].date && pr[ds].date.start)) properties[ds] = { date: { start: day } };
  if (action === 'finish' && df) properties[df] = { date: { start: day } };
  await notion('/pages/' + body.id, { method: 'PATCH', body: JSON.stringify({ properties }) });
  res.status(200).json({ ok: true, status: H[action] });
}

module.exports = async (req, res) => {
  try {
    if (process.env.SHELF_KEY && req.query.key !== process.env.SHELF_KEY)
      return res.status(401).json({ error: 'This shelf is private.' });
    if (!process.env.NOTION_TOKEN || !process.env.NOTION_BOOKS_DB)
      return res.status(500).json({ error: 'Set NOTION_TOKEN and NOTION_BOOKS_DB in Vercel.' });
    if (req.method === 'POST') return await change(req, res);

    const [bp, ap, gp, sp, fp] = await Promise.all([
      queryAll(process.env.NOTION_BOOKS_DB),
      queryAll(process.env.NOTION_AUTHORS_DB).catch(() => []),
      queryAll(process.env.NOTION_GENRES_DB).catch(() => []),
      queryAll(SERIES_DB()).catch(() => []),
      queryAll(FICS_DB(), { filter: { or: [{ property: 'reading status', status: { equals: 'read' } }, { property: 'reading status', status: { equals: 'read once upon a time' } }, { property: 'date finished', date: { is_not_empty: true } }] }, sorts: [{ property: 'date finished', direction: 'descending' }] }).catch(() => []),
    ]);
    const authors = idmap(ap), genres = idmap(gp), seriesNames = idmap(sp);
    const genreList = gp.map((x) => ({ name: titleOf(x).toLowerCase(), icon: x.icon && x.icon.type === 'emoji' ? x.icon.emoji : null })).filter((x) => x.name);

    const books = bp.map((pg) => {
      const pr = pg.properties, st = prop(pr, 'status'), ty = prop(pr, 'type');
      const fin = dateOf(prop(pr, 'date finished')), start = dateOf(prop(pr, 'date started'));
      const r = stars(prop(pr, 'rating'));
      const sid = relIds(prop(pr, '[book series]'))[0] || null;
      return {
        id: pg.id,
        t: titleOf(pg),
        a: authors[relIds(prop(pr, '[author]'))[0]] || '',
        g: (genres[relIds(prop(pr, '[genre]'))[0]] || 'other').toLowerCase(),
        s: st && (st.status || st.select) ? (st.status || st.select).name.toLowerCase() : '',
        k: ty && ty.select ? ty.select.name.toLowerCase() : '',
        p: num(prop(pr, 'pages')),
        r,
        f: r >= 5,
        d: fin,
        st: start,
        n: fin && start ? Math.max(1, Math.round((new Date(fin) - new Date(start)) / 864e5)) : null,
        price: num(prop(pr, 'price')),
        sid,
        u: pg.url,
      };
    }).filter((b) => b.t && b.k !== 'fanfiction');

    const series = Object.entries(books.reduce((m, b) => { if (b.sid) (m[b.sid] = m[b.sid] || []).push(b); return m; }, {}))
      .map(([id, list]) => ({
        id,
        t: seriesNames[id] || 'Series',
        a: list.find((b) => b.a)?.a || '',
        books: list
          .sort((x, y) => (x.d || x.st || '9999').localeCompare(y.d || y.st || '9999'))
          .map((b) => ({ t: b.t, s: b.s })),
      }))
      .filter((s) => s.books.length)
      .sort((x, y) => x.t.localeCompare(y.t));

    const fics = fp.map((pg) => {
      const pr = pg.properties;
      const fin = dateOf(prop(pr, 'date finished')), start = dateOf(prop(pr, 'date started'));
      const r = stars(prop(pr, 'my rating'));
      const rec = sel(prop(pr, 'rec'));
      return {
        id: pg.id,
        t: titleOf(pg),
        a: sel(prop(pr, 'author')) || textOf(prop(pr, 'author')),
        ch: num(prop(pr, 'chapters')),
        len: sel(prop(pr, 'length')),
        pair: sel(prop(pr, 'pairing')),
        tags: multi(prop(pr, 'tags')).slice(0, 6),
        r,
        f: r >= 5 || rec.includes('⭐'),
        d: fin,
        n: fin && start ? Math.max(1, Math.round((new Date(fin) - new Date(start)) / 864e5)) : null,
        src: url(prop(pr, 'source?')),
        u: pg.url,
      };
    }).filter((f) => f.t);

    res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=600');
    res.status(200).json({ books, series, fics, genres: genreList });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e).slice(0, 300) });
  }
};
