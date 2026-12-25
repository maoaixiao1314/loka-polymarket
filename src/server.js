import http from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { Engine, RuleError } from './engine.js';
import { sources, polymarket, findCandidates } from './sources.js';
import { lokaReady, runForecast } from './loka.js';
import { seed, quoteBot } from './seed.js';

const PORT = Number(process.env.PORT ?? 4310);
const root = fileURLToPath(new URL('..', import.meta.url));
const dbPath = process.env.DB_PATH ?? `${root}data/v1.db`;
if (!process.env.DB_PATH) mkdirSync(`${root}data`, { recursive: true });
const engine = new Engine(openDb(dbPath), { appealMs: Number(process.env.APPEAL_SECONDS ?? 60) * 1000 });
seed(engine); quoteBot(engine);
const q = (s) => engine.q(s);
const fail = (m) => { throw new RuleError(m); };

const enabled = (id) => !!q('SELECT enabled FROM source_switches WHERE id=?').get(id)?.enabled;
const listing = (source, id) => sources.find((s) => s.id === source)?.listing(id);
q(`UPDATE forecasts SET status='failed', error='服务重启，推演中断', finished_at=? WHERE status='running'`).run(Date.now());
function lokaForecast(marketId) {
  const f = q(`SELECT probability,detail,finished_at FROM forecasts WHERE market_id=? AND status='done' ORDER BY id DESC LIMIT 1`).get(marketId);
  return f ? { probability: f.probability, generatedAt: f.finished_at, ...JSON.parse(f.detail) } : null;
}
const lastRun = (marketId) => q('SELECT status,error,started_at startedAt FROM forecasts WHERE market_id=? ORDER BY id DESC LIMIT 1').get(marketId) ?? null;
function startForecast(m) {
  if (!lokaReady()) fail('还没配置 LokaWorld 的地址和密钥');
  if (m.status !== 'open') fail('这个事件已停止交易');
  if (lastRun(m.id)?.status === 'running') fail('这个事件正在推演');
  const id = q(`INSERT INTO forecasts (market_id,status,started_at) VALUES (?,'running',?)`).run(m.id, Date.now()).lastInsertRowid;
  runForecast(m).then(({ probability, reasons, roles }) => q(`UPDATE forecasts SET status='done', probability=?, detail=?, finished_at=? WHERE id=?`).run(probability, JSON.stringify({ reasons, roles }), Date.now(), id))
    .catch((e) => q(`UPDATE forecasts SET status='failed', error=?, finished_at=? WHERE id=?`).run(e.name === 'TimeoutError' ? 'LokaWorld 超时' : e.message === 'fetch failed' ? '连接不上 LokaWorld' : e.message, Date.now(), id));
}
function quotes(marketId) {
  return q(`SELECT source,listing_id FROM matches WHERE market_id=? AND status='approved' ORDER BY source='polymarket' DESC, source`).all(marketId).flatMap((m) => {
    const s = sources.find((x) => x.id === m.source), l = enabled(m.source) && listing(m.source, m.listing_id);
    return l ? [{ source: s.id, name: s.name, mock: s.mock, bid: l.bid, ask: l.ask, rules: l.rules, title: l.title, listingId: l.id, url: l.url && enabled('polymarket-link') ? l.url : null }] : [];
  });
}
function view(m) {
  const { bids: [b], asks: [a] } = engine.book(m.id, 1);
  const { id, title, category, status, result } = m;
  return { id, title, category, status, result, closesAt: m.closes_at,
    own: { bid: b?.price ?? null, ask: a?.price ?? null, mid: engine.mid(id) }, quotes: quotes(id), loka: lokaForecast(id),
    volume: q('SELECT COALESCE(SUM(qty),0) s FROM trades WHERE market_id=?').get(id).s };
}
const me = (u) => u && ({ id: u.id, name: u.name, role: u.role, available: engine.balance(`user:${u.id}:available`), reserved: engine.balance(`user:${u.id}:reserved`) });
const needUser = (u) => u ?? fail('请先选择一个演示账号');
const needAdmin = (u) => (u?.role === 'admin' ? u : fail('需要管理员账号'));
const text = (v, name, max) => (typeof v === 'string' && v.trim() && v.trim().length <= max ? v.trim() : fail(`${name}需为 1 到 ${max} 个字`));

function accuracy() {
  const rows = q(`SELECT title,result,snap_market,snap_ai FROM markets WHERE status='settled' AND result<>'void' AND snap_market IS NOT NULL AND snap_ai IS NOT NULL ORDER BY settled_at DESC`).all();
  const err = (k) => rows.reduce((s, r) => s + (r[k] / 100 - (r.result === 'yes' ? 1 : 0)) ** 2, 0) / rows.length;
  return { rows, loka: rows.length ? err('snap_ai') : null, market: rows.length ? err('snap_market') : null };
}

const routes = {
  'GET /api/state': (_, u) => ({ me: me(u),
    users: q(`SELECT id,name,role FROM users WHERE role<>'bot' ORDER BY rowid`).all(),
    markets: q('SELECT * FROM markets ORDER BY rowid').all().map(view), accuracy: accuracy() }),
  'GET /api/market': (p, u) => {
    const m = engine.market(p.id);
    return { me: me(u), ...view(m), rules: m.rules, lokaRun: lastRun(m.id), lokaReady: lokaReady(), evidence: m.evidence, appealUntil: m.appeal_until, book: engine.book(m.id),
      trades: q('SELECT id,yes_price price,qty,kind,at FROM trades WHERE market_id=? ORDER BY id DESC LIMIT 12').all(m.id),
      positions: u ? q('SELECT outcome,qty,reserved FROM positions WHERE market_id=? AND user_id=? AND qty>0 ORDER BY outcome DESC').all(m.id, u.id) : [],
      orders: u ? q(`SELECT id,action,outcome,price,qty,remaining FROM orders WHERE market_id=? AND user_id=? AND status='open' ORDER BY id DESC`).all(m.id, u.id) : [],
      appealed: !!u && !!q(`SELECT 1 FROM appeals WHERE market_id=? AND user_id=? AND status='open'`).get(m.id, u.id) };
  },
  'GET /api/live': () => (enabled('polymarket') ? { on: true, updatedAt: polymarket.updatedAt, error: polymarket.error,
    events: polymarket.events.map((e) => ({ slug: e.slug, title: e.title, volume24h: e.volume24h, count: e.markets.length, top: e.markets.slice(0, 3).map((m) => ({ label: m.outcomes[0] !== 'Yes' ? `${m.label === e.title ? '' : `${m.label}：`}${m.outcomes[0]}` : m.label === m.title ? '是' : m.label, mid: (m.bid + m.ask) / 2 })) })) } : { on: false, events: [] }),
  'GET /api/live/event': (p, u) => {
    const e = enabled('polymarket') && polymarket.events.find((x) => x.slug === p.slug); if (!e) fail('这个事件已不在 Polymarket 热门榜上');
    const own = new Map(q(`SELECT listing_id,market_id FROM matches WHERE source='polymarket' AND status='approved'`).all().map((x) => [x.listing_id, x.market_id]));
    return { me: me(u), slug: e.slug, title: e.title, volume24h: e.volume24h, closesAt: Number.isFinite(e.closesAt) ? e.closesAt : null, updatedAt: polymarket.updatedAt, url: enabled('polymarket-link') ? e.url : null,
      markets: e.markets.map(({ tokens, url, ...m }) => ({ ...m, ownId: own.get(m.id) ?? null, canOpen: m.outcomes[0] === 'Yes' && m.closesAt > Date.now() })) }; },
  'GET /api/live/book': async (p) => { if (!enabled('polymarket')) fail('Polymarket 行情已关闭'); try { return { book: await polymarket.book(String(p.id)) }; } catch { fail('暂时读不到 Polymarket 订单簿'); } },
  'GET /api/portfolio': (_, u) => { needUser(u); return { me: me(u),
    positions: q(`SELECT p.market_id,m.title,m.status,m.result,p.outcome,p.qty,p.reserved FROM positions p JOIN markets m ON m.id=p.market_id WHERE p.user_id=? AND p.qty>0 ORDER BY m.rowid`).all(u.id)
      .map((p) => ({ ...p, mid: engine.mid(p.market_id) })),
    orders: q(`SELECT o.id,o.market_id,m.title,o.action,o.outcome,o.price,o.qty,o.remaining,o.status,o.at FROM orders o JOIN markets m ON m.id=o.market_id WHERE o.user_id=? ORDER BY o.id DESC LIMIT 30`).all(u.id),
    ledger: q(`SELECT kind,ref,SUM(delta) delta,MAX(at) at FROM ledger WHERE account IN (?,?) GROUP BY tx HAVING SUM(delta)<>0 ORDER BY tx DESC LIMIT 30`).all(`user:${u.id}:available`, `user:${u.id}:reserved`) }; },
  'POST /api/session': (b, _, res) => {
    const u = engine.user(b.userId); if (u.role === 'bot') fail('不能使用这个账号');
    const token = randomBytes(24).toString('hex');
    q('INSERT INTO sessions VALUES (?,?)').run(token, u.id);
    res.setHeader('Set-Cookie', `demo_session=${token}; HttpOnly; SameSite=Strict; Path=/`);
    return {};
  },
  'POST /api/users': (b) => { const id = randomUUID(); engine.addUser(id, text(b.name, '名字', 12)); return { id }; },
  'POST /api/orders': (b, u) => {
    const r = engine.place({ ...b, userId: needUser(u).id, ioc: b.ioc === true, clientId: text(b.clientId, '请求编号', 64) });
    return { filled: r.order.qty - r.order.remaining, resting: r.order.status === 'open' ? r.order.remaining : 0, selfTrade: r.selfTrade,
      cancelled: r.order.status === 'cancelled' ? r.order.remaining : 0 };
  },
  'POST /api/cancel': (b, u) => { engine.cancel(needUser(u).id, b.id); return {}; },
  'POST /api/appeal': (b, u) => { engine.appeal(needUser(u).id, b.marketId, text(b.reason, '申诉理由', 500)); return {}; },
  'GET /api/admin': (_, u) => { needAdmin(u); return { me: me(u), audit: engine.audit(), now: engine.now(), lokaReady: lokaReady(), linkOn: enabled('polymarket-link'),
    sources: sources.map((s) => ({ id: s.id, name: s.name, locked: s.locked, why: s.why, enabled: enabled(s.id) })),
    matches: q(`SELECT x.*,m.title,m.rules FROM matches x JOIN markets m ON m.id=x.market_id WHERE m.status='open' ORDER BY x.status='pending' DESC, m.rowid`).all()
      .map((x) => ({ ...x, sourceName: sources.find((s) => s.id === x.source).name, listing: listing(x.source, x.listing_id) })).filter((x) => x.listing),
    markets: q('SELECT * FROM markets ORDER BY rowid').all().map((m) => ({ id: m.id, title: m.title, status: m.status, result: m.result, evidence: m.evidence, appealUntil: m.appeal_until, closesAt: m.closes_at, run: lastRun(m.id), probability: lokaForecast(m.id)?.probability ?? null,
      appeals: q(`SELECT a.reason,u.name FROM appeals a JOIN users u ON u.id=a.user_id WHERE a.market_id=? AND a.status='open'`).all(m.id) })) }; },
  'POST /api/admin/match': (b, u) => {
    needAdmin(u); if (!['approved', 'rejected', 'pending'].includes(b.status)) fail('状态不正确');
    if (!q('UPDATE matches SET status=? WHERE market_id=? AND listing_id=?').run(b.status, b.marketId, b.listingId).changes) fail('找不到这条匹配'); return {}; },
  'POST /api/admin/source': (b, u) => {
    needAdmin(u);
    if (b.id === 'polymarket-link') { q('UPDATE source_switches SET enabled=? WHERE id=?').run(b.enabled ? 1 : 0, b.id); return {}; }
    const s = sources.find((x) => x.id === b.id) ?? fail('找不到这个来源');
    if (s.locked) fail(`${s.name}未开放：${s.why}`);
    q('UPDATE source_switches SET enabled=? WHERE id=?').run(b.enabled ? 1 : 0, s.id); return {}; },
  'POST /api/admin/forecast': (b, u) => { needAdmin(u); startForecast(engine.market(b.marketId)); return {}; },
  'POST /api/admin/open': (b, u) => {
    needAdmin(u); const l = polymarket.listing(String(b.listingId)) ?? fail('这个市场的行情已过期，请刷新后重试');
    if (l.outcomes[0] !== 'Yes') fail('目前只支持「是 / 否」类市场'); if (!(l.closesAt > Date.now())) fail('这个市场已到截止时间');
    if (q(`SELECT 1 FROM matches WHERE listing_id=? AND status='approved'`).get(l.id)) fail('本站已经开过这个盘');
    const id = randomUUID(), anchor = Math.max(4, Math.min(96, Math.round((l.bid + l.ask) / 2)));
    engine.tx(() => {
      engine.addMarket({ id, title: text(b.title, '标题', 200), category: '聚合事件', rules: text(b.rules, '结算规则', 6000), closesAt: l.closesAt, anchor });
      q(`INSERT INTO matches VALUES (?,'polymarket',?,1,'approved')`).run(id, l.id);
    });
    quoteBot(engine); return { id }; },
  'POST /api/admin/propose': (b, u) => { engine.propose(needAdmin(u).id, b.marketId, b.result, text(b.evidence, '判定依据', 500), lokaForecast(b.marketId)?.probability ?? null); return {}; },
  'POST /api/admin/finalize': (b, u) => { engine.finalize(needAdmin(u).id, b.marketId); return {}; },
  'POST /api/admin/market': (b, u) => {
    needAdmin(u); const closesAt = Date.parse(b.closesAt); if (!Number.isFinite(closesAt)) fail('请填写截止时间');
    const id = randomUUID();
    engine.addMarket({ id, title: text(b.title, '标题', 80), category: '本站专属', rules: text(b.rules, '结算规则', 1000), closesAt });
    findCandidates(engine); return { id }; },
};

const files = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
const hosts = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
async function body(req) {
  let s = ''; for await (const c of req) { s += c; if (s.length > 40_000) fail('内容过长'); }
  try { const v = JSON.parse(s || '{}'); return v && typeof v === 'object' ? v : {}; } catch { fail('请求格式不正确'); }
}
http.createServer(async (req, res) => {
  const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
  try {
    if (!hosts.has(req.headers.host)) return send(403, { error: '只允许本机访问' });
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (req.method === 'GET' && files[url.pathname]) {
      const [f, type] = files[url.pathname];
      res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'self'" });
      return res.end(readFileSync(`${root}public/${f}`));
    }
    const route = routes[`${req.method} ${url.pathname}`];
    if (!route) return send(404, { error: '找不到这个接口' });
    if (req.method === 'POST' && !req.headers['content-type']?.startsWith('application/json')) return send(415, { error: '请求格式不正确' });
    const token = /(?:^|;\s*)demo_session=([0-9a-f]+)/.exec(req.headers.cookie ?? '')?.[1];
    const user = token && q('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?').get(token);
    const input = req.method === 'POST' ? await body(req) : Object.fromEntries(url.searchParams);
    send(200, await route(input, user || null, res));
  } catch (e) {
    if (e instanceof RuleError) return send(400, { error: e.message });
    console.error(e); send(500, { error: '服务器出错，请查看终端日志' });
  }
}).listen(PORT, '127.0.0.1', () => console.log(`已启动：http://localhost:${PORT}`));

setInterval(() => {
  try {
    for (const s of sources) s.tick();
    for (const m of q(`SELECT id FROM markets WHERE status='open' AND closes_at<=?`).all(engine.now())) engine.close(m.id, lokaForecast(m.id)?.probability ?? null);
    quoteBot(engine);
  } catch (e) { console.error(e); }
}, 5000);

// Polymarket：热门榜每分钟一次，已合并的事件每 10 秒一次；关闭开关后不再请求。
const pinned = () => q(`SELECT x.listing_id id FROM matches x JOIN markets m ON m.id=x.market_id WHERE x.source='polymarket' AND x.status='approved' AND m.status='open'`).all().map((x) => x.id);
const every = (ms, fn) => { const run = async () => { try { if (enabled('polymarket')) await fn(); } catch (e) { console.error(e); } setTimeout(run, ms); }; run(); };
every(60_000, () => polymarket.refresh());
every(10_000, () => polymarket.refreshPinned(pinned()));
