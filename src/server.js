import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { Auth, SESSION_MS, loginKey } from './auth.js';
import { listBackups, makeBackup } from './backup.js';
import { CATEGORIES } from './categories.js';
import { config, dbPath, root } from './config.js';
import { openDb } from './db.js';
import { Engine, RuleError } from './engine.js';
import { sources, polymarket, findCandidates } from './sources.js';
import { lokaReady, runForecast } from './loka.js';
import { Limiter, clientIp, linkRegionOk } from './guard.js';
import { seed, quoteBot } from './seed.js';

const db = openDb(dbPath);
const engine = new Engine(db, { appealMs: config.appealMs }), auth = new Auth(engine), limiter = new Limiter();
seed(engine); quoteBot(engine); engine.samplePrices();
const q = (s) => engine.q(s);
const fail = (m, status = 400) => { throw Object.assign(new RuleError(m), { status }); };
const limit = (key, max, ms, m = '操作太频繁，请稍后再试') => { if (!limiter.take(key, max, ms)) fail(m, 429); };
const MIN = 60_000;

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
// 跳转链接：后台总开关 + 用户所在地区。
const linkState = (ctx) => (!enabled('polymarket-link') ? 'off' : config.regionLimit && !linkRegionOk(ctx.country, config.blocked) ? 'region' : 'ok');
function quotes(marketId, ctx) {
  const link = linkState(ctx);
  return q(`SELECT source,listing_id FROM matches WHERE market_id=? AND status='approved' ORDER BY source='polymarket' DESC, source`).all(marketId).flatMap((m) => {
    const s = sources.find((x) => x.id === m.source), l = enabled(m.source) && listing(m.source, m.listing_id);
    return l ? [{ source: s.id, name: s.name, mock: s.mock, bid: l.bid, ask: l.ask, rules: l.rules, title: l.title, listingId: l.id, url: l.url && link === 'ok' ? l.url : null, link }] : [];
  });
}
function view(m, ctx) {
  const { bids: [b], asks: [a] } = engine.book(m.id, 1);
  const { id, title, category, status, result } = m;
  return { id, title, category, status, result, closesAt: m.closes_at, label: m.label, groupId: m.group_id,
    own: { bid: b?.price ?? null, ask: a?.price ?? null, mid: engine.mid(id) }, quotes: quotes(id, ctx), loka: lokaForecast(id),
    volume: q('SELECT COALESCE(SUM(qty),0) s FROM trades WHERE market_id=?').get(id).s };
}
// 列表只需要概率，不带规则原文。
const slim = (v) => ({ ...v, quotes: v.quotes.map(({ source, name, bid, ask }) => ({ source, name, bid, ask })), loka: v.loka && { probability: v.loka.probability } });
function groupView(g, ctx) {
  const options = engine.options(g.id).map((m) => slim(view(m, ctx))), all = (s) => options.every((o) => o.status === s);
  return { id: g.id, title: g.title, category: g.category, closesAt: g.closes_at, exclusive: !!g.exclusive, options,
    status: all('settled') ? 'settled' : options.some((o) => o.status === 'open') ? 'open' : options.some((o) => o.status === 'proposed') ? 'proposed' : 'closed',
    volume: options.reduce((s, o) => s + o.volume, 0) };
}
const byChance = (a, b) => (b.own.mid ?? b.quotes[0]?.bid ?? -1) - (a.own.mid ?? a.quotes[0]?.bid ?? -1);
// 评论挂在事件上；多选项事件的所有选项共用一个评论区。
const topicOf = (m) => (m.group_id ? `g:${m.group_id}` : `m:${m.id}`);
function checkTopic(t) { const [k, id] = String(t).split(/:(.*)/s); if (k === 'g') engine.group(id); else if (k !== 'm' || engine.market(id).group_id) fail('找不到这个事件'); return `${k}:${id}`; }
const RANGES = { '1d': 1, '1w': 7, '1m': 30, max: 0 };
const range = (r) => (Object.hasOwn(RANGES, r) ? r : fail('时间范围不正确'));
const since = (r) => (RANGES[r] ? Date.now() - RANGES[r] * 86_400_000 : 0);
// 读不到外部走势时返回 null，页面会说明，不影响本站走势。
const external = async (id, r) => {
  try { const points = await polymarket.history(id, r), l = polymarket.listing(id); return points.length && l ? [...points, [Date.now(), (l.bid + l.ask) / 2]] : points; } catch { return null; }
};
const listingOf = (marketId) => (enabled('polymarket') ? q(`SELECT listing_id id FROM matches WHERE market_id=? AND source='polymarket' AND status='approved'`).get(marketId)?.id : null);
let board = { at: 0, rows: [] };
function leaderboard() {
  if (Date.now() - board.at < 15_000) return board.rows;
  const p = engine.profits();
  const rows = q(`SELECT u.id,u.name,SUM(o.qty-o.remaining) volume FROM users u JOIN credentials c ON c.user_id=u.id JOIN orders o ON o.user_id=u.id WHERE u.role='user' AND c.disabled=0 GROUP BY u.id HAVING volume>0`).all()
    .map((r) => ({ ...r, profit: p.get(r.id)?.profit ?? 0 })).sort((a, b) => b.profit - a.profit || b.volume - a.volume);
  rows.forEach((r, i) => { r.rank = i && rows[i - 1].profit === r.profit ? rows[i - 1].rank : i + 1; });
  board = { at: Date.now(), rows }; return rows;
}
const category = (v) => (CATEGORIES.includes(v) ? v : fail('请选择分类'));
const anchorOf = (v) => (v == null || v === '' ? null : Number.isInteger(Number(v)) && v >= 1 && v <= 99 ? Number(v) : fail('初始概率需为 1 到 99 的整数'));
const me = (u) => u && ({ id: u.id, name: u.name, role: u.role, mustChange: !!u.mustChange, available: engine.balance(`user:${u.id}:available`), reserved: engine.balance(`user:${u.id}:reserved`) });
const needUser = (u) => u ?? fail('请先登录', 401);
const needAdmin = (u) => (u?.role === 'admin' ? u : fail('需要管理员账号', u ? 403 : 401));
const log = (u, action, detail = '') => q('INSERT INTO admin_log (user_id,action,detail,at) VALUES (?,?,?,?)').run(u.id, action, detail, Date.now());
const titleOf = (id) => engine.market(id).title;
const COOKIE = config.https ? '__Host-session' : 'session';
const setSession = (ctx, token) => ctx.res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${token ? SESSION_MS / 1000 : 0}${config.https ? '; Secure' : ''}`);
// 整组开盘最多取概率最高的 20 个「是 / 否」选项。
const openable = (e) => e.markets.filter((m) => m.outcomes[0] === 'Yes' && m.closesAt > Date.now()).slice(0, 20);
const digest = (v) => createHash('sha256').update(String(v ?? '').trim()).digest();
const text = (v, name, max) => (typeof v === 'string' && v.trim() && v.trim().length <= max ? v.trim() : fail(`${name}需为 1 到 ${max} 个字`));

function accuracy() {
  const rows = q(`SELECT title,result,snap_market,snap_ai FROM markets WHERE status='settled' AND result<>'void' AND snap_market IS NOT NULL AND snap_ai IS NOT NULL ORDER BY settled_at DESC`).all();
  const err = (k) => rows.reduce((s, r) => s + (r[k] / 100 - (r.result === 'yes' ? 1 : 0)) ** 2, 0) / rows.length;
  return { rows, loka: rows.length ? err('snap_ai') : null, market: rows.length ? err('snap_market') : null };
}

const routes = {
  'GET /api/state': (_, u, ctx) => ({ me: me(u), signup: { open: config.registration, invite: !!config.inviteCode },
    categories: CATEGORIES, markets: q('SELECT * FROM markets WHERE group_id IS NULL ORDER BY rowid').all().map((m) => slim(view(m, ctx))),
    groups: q('SELECT * FROM groups ORDER BY rowid').all().map((g) => { const v = groupView(g, ctx); return { ...v, count: v.options.length, options: v.options.sort(byChance).slice(0, 3) }; }), accuracy: accuracy() }),
  'GET /api/group': (p, u, ctx) => { const g = engine.group(p.id), v = groupView(g, ctx);
    return { me: me(u), ...v, options: v.options.sort(byChance), rules: g.rules, evidence: g.exclusive ? engine.options(g.id)[0].evidence : null }; },
  // 走势：market 是单个盘口，group 是多选项事件，slug 是 Polymarket 热门事件。多选项只画概率最高的 4 个。
  'GET /api/history': async (p, _, ctx) => {
    limit(`history:${ctx.who}`, 120, MIN); const r = range(p.range);
    if (p.market) {
      const m = engine.market(p.market), l = listingOf(m.id), series = [{ key: 'own', name: '本站盘口', points: engine.history(m.id, since(r)) }], ext = l ? await external(l, r) : [];
      if (l) series.push({ key: 'polymarket', name: 'Polymarket', points: ext ?? [] });
      const runs = q(`SELECT finished_at t,probability p FROM forecasts WHERE market_id=? AND status='done' AND finished_at>=? ORDER BY id`).all(m.id, since(r)).map((x) => [x.t, x.p]);
      if (runs.length) series.push({ key: 'loka', name: 'LokaWorld', dots: true, points: runs });
      return { series, failed: ext === null };
    }
    let rows;
    if (p.group) {
      const top = groupView(engine.group(p.group), ctx).options.sort(byChance).slice(0, 4);
      if (p.source !== 'polymarket') return { series: top.map((o) => ({ name: o.label, points: engine.history(o.id, since(r)) })), failed: false };
      rows = top.map((o) => ({ id: listingOf(o.id), name: o.label }));
    } else {
      const e = enabled('polymarket') && polymarket.events.find((x) => x.slug === p.slug); if (!e) fail('找不到这个事件');
      rows = e.markets.slice(0, 4).map((m) => ({ id: m.id, name: m.outcomes[0] === 'Yes' ? m.label : `${m.label}：${m.outcomes[0]}` }));
    }
    const got = await Promise.all(rows.map((x) => (x.id ? external(x.id, r) : [])));
    return { series: rows.map((x, i) => ({ name: x.name, points: got[i] ?? [] })), failed: got.includes(null) };
  },
  'GET /api/leaderboard': (_, u) => { const rows = leaderboard(), row = ({ rank, name, profit, volume }) => ({ rank, name, profit, volume });
    const mine = u && rows.find((r) => r.id === u.id); return { me: me(u), total: rows.length, rows: rows.slice(0, 50).map((r) => ({ ...row(r), mine: r.id === u?.id })), mine: mine ? row(mine) : null }; },
  'GET /api/comments': (p, u) => { const topic = checkTopic(p.topic), before = Number(p.before) || Number.MAX_SAFE_INTEGER;
    const rows = q(`SELECT c.id,c.body,c.at,c.user_id,u.name,u.role FROM comments c JOIN users u ON u.id=c.user_id WHERE c.topic=? AND c.removed_by IS NULL AND c.id<? ORDER BY c.id DESC LIMIT 31`).all(topic, before);
    return { total: q('SELECT COUNT(*) n FROM comments WHERE topic=? AND removed_by IS NULL').get(topic).n, more: rows.length > 30,
      rows: rows.slice(0, 30).map(({ user_id, ...c }) => ({ ...c, removable: !!u && (user_id === u.id || u.role === 'admin') })) }; },
  'POST /api/comments': (b, u) => { needUser(u); const topic = checkTopic(b.topic), t = text(b.body, '评论', 500);
    limit(`comment:${u.id}`, 5, MIN, '评论太快了，请一分钟后再试'); limit(`comments:${u.id}`, 60, 60 * MIN, '评论太多了，请一小时后再试');
    q('INSERT INTO comments (topic,user_id,body,at) VALUES (?,?,?,?)').run(topic, u.id, t, Date.now()); return {}; },
  'POST /api/comments/remove': (b, u) => { needUser(u); const c = q('SELECT c.*,u.name FROM comments c JOIN users u ON u.id=c.user_id WHERE c.id=? AND c.removed_by IS NULL').get(Number(b.id) || 0) ?? fail('这条评论已经不在了');
    if (c.user_id !== u.id && u.role !== 'admin') fail('只能删除自己的评论', 403);
    q('UPDATE comments SET removed_by=? WHERE id=?').run(u.id, c.id); if (c.user_id !== u.id) log(u, '删除评论', `${c.name}：${c.body.slice(0, 60)}`); return {}; },
  'GET /api/market': (p, u, ctx) => {
    const m = engine.market(p.id);
    return { me: me(u), ...view(m, ctx), topic: topicOf(m), group: m.group_id ? { id: m.group_id, title: engine.group(m.group_id).title, options: engine.options(m.group_id).map((o) => ({ id: o.id, label: o.label, mid: engine.mid(o.id) })) } : null, rules: m.rules, lokaRun: lastRun(m.id), lokaReady: lokaReady(), evidence: m.evidence, appealUntil: m.appeal_until, book: engine.book(m.id),
      trades: q('SELECT id,yes_price price,qty,kind,at FROM trades WHERE market_id=? ORDER BY id DESC LIMIT 12').all(m.id),
      positions: u ? q('SELECT outcome,qty,reserved FROM positions WHERE market_id=? AND user_id=? AND qty>0 ORDER BY outcome DESC').all(m.id, u.id) : [],
      orders: u ? q(`SELECT id,action,outcome,price,qty,remaining FROM orders WHERE market_id=? AND user_id=? AND status='open' ORDER BY id DESC`).all(m.id, u.id) : [],
      appealed: u && m.status === 'proposed' ? engine.appealState(u.id, m.id) : null };
  },
  'GET /api/live': () => (enabled('polymarket') ? { on: true, updatedAt: polymarket.updatedAt, error: polymarket.error,
    events: polymarket.events.map((e) => ({ slug: e.slug, title: e.title, category: e.category, volume24h: e.volume24h, count: e.markets.length, top: e.markets.slice(0, 3).map((m) => ({ label: m.outcomes[0] !== 'Yes' ? `${m.label === e.title ? '' : `${m.label}：`}${m.outcomes[0]}` : m.label === m.title ? '是' : m.label, mid: (m.bid + m.ask) / 2 })) })) } : { on: false, events: [] }),
  'GET /api/live/event': (p, u, ctx) => {
    const e = enabled('polymarket') && polymarket.events.find((x) => x.slug === p.slug); if (!e) fail('这个事件已不在 Polymarket 热门榜上');
    const own = new Map(q(`SELECT listing_id,market_id FROM matches WHERE source='polymarket' AND status='approved'`).all().map((x) => [x.listing_id, x.market_id]));
    const whole = openable(e), opened = whole.map((m) => own.get(m.id)).map((id) => id && engine.market(id).group_id).find(Boolean) ?? null;
    return { me: me(u), slug: e.slug, title: e.title, category: e.category, exclusive: e.exclusive, groupId: opened, canOpenAll: !opened && whole.length > 1, openCount: whole.length, volume24h: e.volume24h, closesAt: Number.isFinite(e.closesAt) ? e.closesAt : null, updatedAt: polymarket.updatedAt, url: linkState(ctx) === 'ok' ? e.url : null, link: linkState(ctx),
      markets: e.markets.map(({ tokens, url, ...m }) => ({ ...m, ownId: own.get(m.id) ?? null, canOpen: m.outcomes[0] === 'Yes' && m.closesAt > Date.now() })) }; },
  'GET /api/live/book': async (p, _, ctx) => { limit(`book:${ctx.who}`, 90, MIN); if (!enabled('polymarket')) fail('Polymarket 行情已关闭'); try { return { book: await polymarket.book(String(p.id)) }; } catch { fail('暂时读不到 Polymarket 订单簿'); } },
  'GET /api/portfolio': (_, u) => { needUser(u); return { me: me(u), profit: engine.profits(u.id).get(u.id)?.profit ?? 0,
    positions: q(`SELECT p.market_id,m.title,m.status,m.result,p.outcome,p.qty,p.reserved FROM positions p JOIN markets m ON m.id=p.market_id WHERE p.user_id=? AND p.qty>0 ORDER BY m.rowid`).all(u.id)
      .map((p) => ({ ...p, mid: engine.mid(p.market_id) })),
    orders: q(`SELECT o.id,o.market_id,m.title,o.action,o.outcome,o.price,o.qty,o.remaining,o.status,o.at,o.type,o.cost FROM orders o JOIN markets m ON m.id=o.market_id WHERE o.user_id=? ORDER BY o.id DESC LIMIT 30`).all(u.id),
    ledger: q(`SELECT kind,ref,SUM(delta) delta,MAX(at) at FROM ledger WHERE account IN (?,?) GROUP BY tx HAVING SUM(delta)<>0 ORDER BY tx DESC LIMIT 30`).all(`user:${u.id}:available`, `user:${u.id}:reserved`) }; },
  'POST /api/register': async (b, _, ctx) => {
    if (!config.registration) fail('目前没有开放注册', 403);
    // 有邀请码把关时放宽同一网络的注册人数，方便在公司内部试用；猜邀请码仍然每小时最多错 20 次。
    const perIp = config.inviteCode ? 50 : 5; limit(`reg-try:${ctx.ip}`, perIp * 4, 60 * MIN);
    if (config.inviteCode) {
      limit(`invite:${ctx.ip}`, 20, 60 * MIN); if (!timingSafeEqual(digest(b.invite), digest(config.inviteCode))) fail('邀请码不正确', 403);
      limiter.giveBack(`invite:${ctx.ip}`);
    }
    // 先占名额再算密码哈希，否则同时发来的请求都能通过检查；没注册成就退回。
    const slots = [[`reg:${ctx.ip}`, perIp], ['reg-all', 300]], taken = [], undo = () => taken.forEach((k) => limiter.giveBack(k));
    for (const [k, max] of slots) { taken.push(k); if (!limiter.take(k, max, 60 * MIN)) { undo(); fail('注册太频繁，请一小时后再试', 429); } }
    const id = await auth.register(b.name, b.password).catch((e) => { undo(); throw e; });
    setSession(ctx, auth.startSession(id)); return {}; },
  'POST /api/login': async (b, _, ctx) => {
    const wait = '尝试次数太多，请 15 分钟后再试', pair = `login:${ctx.ip}:${loginKey(b.name).slice(0, 40)}`;
    limit(`login:${ctx.ip}`, 40, 15 * MIN, wait); limit(pair, 8, 15 * MIN, wait);
    const token = await auth.login(b.name, b.password);
    limiter.clear(pair); limiter.giveBack(`login:${ctx.ip}`); auth.logout(ctx.token); setSession(ctx, token); return {}; },
  'POST /api/logout': (_, __, ctx) => { auth.logout(ctx.token); setSession(ctx, ''); return {}; },
  'POST /api/password': async (b, u, ctx) => {
    limit(`password:${needUser(u).id}`, 8, 15 * MIN, '尝试次数太多，请 15 分钟后再试');
    setSession(ctx, await auth.changePassword(u, b.current, b.next)); return {}; },
  'POST /api/orders': (b, u) => {
    const o = { ...b, userId: needUser(u).id, ioc: b.ioc === true, clientId: text(b.clientId, '请求编号', 64) }, r = b.type === 'market' ? engine.placeMarket(o) : engine.place(o);
    return { filled: r.order.qty - r.order.remaining, cost: r.order.cost, resting: r.order.status === 'open' ? r.order.remaining : 0, selfTrade: r.selfTrade,
      cancelled: r.order.status === 'cancelled' ? r.order.remaining : 0 };
  },
  'POST /api/cancel': (b, u) => { engine.cancel(needUser(u).id, b.id); return {}; },
  'POST /api/appeal': (b, u) => { engine.appeal(needUser(u).id, b.marketId, text(b.reason, '申诉理由', 500)); return {}; },
  'GET /api/admin/users': (p, u) => { needAdmin(u);
    const k = `%${String(p.q ?? '').slice(0, 40).replace(/[\\%_]/g, '\\$&')}%`;
    return { total: q('SELECT COUNT(*) n FROM credentials').get().n,
      users: q(`SELECT u.id,u.name,u.role,c.disabled,c.must_change mustChange,c.created_at createdAt FROM users u JOIN credentials c ON c.user_id=u.id WHERE u.name LIKE ? ESCAPE '\\' ORDER BY c.created_at DESC LIMIT 50`).all(k)
        .map((x) => ({ ...x, balance: engine.balance(`user:${x.id}:available`) + engine.balance(`user:${x.id}:reserved`) })) }; },
  'POST /api/admin/reset-password': async (b, u) => { needAdmin(u); const t = auth.managed(b.userId), password = await auth.resetPassword(t.id); log(u, '重置用户密码', t.name); return { password }; },
  'POST /api/admin/disable': (b, u) => { needAdmin(u); const t = auth.managed(b.userId); auth.setDisabled(t.id, b.disabled === true); log(u, b.disabled === true ? '停用账号' : '恢复账号', t.name); return {}; },
  'GET /api/admin': (_, u) => { needAdmin(u); return { backups: listBackups(dbPath).slice(0, 3), backupError,
    log: q('SELECT l.action,l.detail,l.at,u.name FROM admin_log l JOIN users u ON u.id=l.user_id ORDER BY l.id DESC LIMIT 30').all(), me: me(u), audit: engine.audit(), now: engine.now(), lokaReady: lokaReady(), linkOn: enabled('polymarket-link'),
    sources: sources.map((s) => ({ id: s.id, name: s.name, locked: s.locked, why: s.why, enabled: enabled(s.id) })),
    matches: q(`SELECT x.*,m.title,m.rules FROM matches x JOIN markets m ON m.id=x.market_id WHERE m.status='open' ORDER BY x.status='pending' DESC, m.rowid`).all()
      .map((x) => ({ ...x, sourceName: sources.find((s) => s.id === x.source).name, listing: listing(x.source, x.listing_id) })).filter((x) => x.listing),
    categories: CATEGORIES, groups: q('SELECT id,title FROM groups WHERE exclusive=1 ORDER BY rowid').all(),
    markets: q('SELECT * FROM markets ORDER BY rowid').all().map((m) => ({ id: m.id, title: m.title, label: m.label, groupId: m.group_id, status: m.status, result: m.result, evidence: m.evidence, appealUntil: m.appeal_until, closesAt: m.closes_at, run: lastRun(m.id), probability: lokaForecast(m.id)?.probability ?? null,
      appeals: q(`SELECT a.reason,u.name FROM appeals a JOIN users u ON u.id=a.user_id WHERE a.market_id=? AND a.status='open'`).all(m.id) })) }; },
  'POST /api/admin/match': (b, u) => {
    needAdmin(u); if (!['approved', 'rejected', 'pending'].includes(b.status)) fail('状态不正确');
    if (!q('UPDATE matches SET status=? WHERE market_id=? AND listing_id=?').run(b.status, b.marketId, b.listingId).changes) fail('找不到这条匹配'); log(u, { approved: '合并匹配', rejected: '拒绝匹配', pending: '匹配改回待确认' }[b.status], titleOf(b.marketId)); return {}; },
  'POST /api/admin/source': (b, u) => {
    needAdmin(u);
    if (b.id === 'polymarket-link') { q('UPDATE source_switches SET enabled=? WHERE id=?').run(b.enabled ? 1 : 0, b.id); log(u, b.enabled ? '开启跳转下单' : '关闭跳转下单'); return {}; }
    const s = sources.find((x) => x.id === b.id) ?? fail('找不到这个来源');
    if (s.locked) fail(`${s.name}未开放：${s.why}`);
    q('UPDATE source_switches SET enabled=? WHERE id=?').run(b.enabled ? 1 : 0, s.id); log(u, b.enabled ? '开启行情来源' : '关闭行情来源', s.name); return {}; },
  'POST /api/admin/forecast': (b, u) => { needAdmin(u); startForecast(engine.market(b.marketId)); log(u, '发起推演', titleOf(b.marketId)); return {}; },
  'POST /api/admin/open': (b, u) => {
    needAdmin(u); const l = polymarket.listing(String(b.listingId)) ?? fail('这个市场的行情已过期，请刷新后重试');
    if (l.outcomes[0] !== 'Yes') fail('目前只支持「是 / 否」类市场'); if (!(l.closesAt > Date.now())) fail('这个市场已到截止时间');
    if (q(`SELECT 1 FROM matches WHERE listing_id=? AND status='approved'`).get(l.id)) fail('本站已经开过这个盘');
    const id = randomUUID(), anchor = Math.max(4, Math.min(96, Math.round((l.bid + l.ask) / 2)));
    engine.tx(() => {
      engine.addMarket({ id, title: text(b.title, '标题', 200), category: polymarket.events.find((e) => e.markets.some((x) => x.id === l.id))?.category ?? '其他', rules: text(b.rules, '结算规则', 6000), closesAt: l.closesAt, anchor });
      q(`INSERT INTO matches VALUES (?,'polymarket',?,1,'approved')`).run(id, l.id);
    });
    quoteBot(engine); log(u, '开盘', titleOf(id)); return { id }; },
  'POST /api/admin/open-group': (b, u) => {
    needAdmin(u); const e = polymarket.events.find((x) => x.slug === b.slug) ?? fail('这个事件已不在 Polymarket 热门榜上'), list = openable(e), id = randomUUID();
    if (list.length < 2) fail('可以开盘的选项不足 2 个');
    if (list.some((l) => q(`SELECT 1 FROM matches x JOIN markets m ON m.id=x.market_id WHERE x.listing_id=? AND x.status='approved' AND m.group_id IS NOT NULL`).get(l.id))) fail('本站已经开过这个事件');
    const options = list.map((l) => ({ id: randomUUID(), title: l.title, label: l.label, rules: l.rules || '以 Polymarket 上同名选项的规则为准。', closesAt: l.closesAt, anchor: Math.max(2, Math.min(98, Math.round((l.bid + l.ask) / 2))) }));
    engine.tx(() => {
      engine.addGroup({ id, title: text(b.title, '标题', 200), category: e.category, rules: options[0].rules, closesAt: Math.max(...list.map((l) => l.closesAt)), exclusive: e.exclusive, options });
      options.forEach((o, i) => q(`INSERT INTO matches VALUES (?,'polymarket',?,1,'approved')`).run(o.id, list[i].id));
    });
    quoteBot(engine); engine.samplePrices(); log(u, `整组开盘（${options.length} 个选项）`, engine.group(id).title); return { id }; },
  'POST /api/admin/propose-group': (b, u) => { const g = (needAdmin(u), engine.group(b.groupId));
    engine.proposeGroup(u.id, g.id, b.winner, text(b.evidence, '判定依据', 500), (id) => lokaForecast(id)?.probability ?? null);
    log(u, `录入结果：${{ none: '都不成立', void: '作废' }[b.winner] ?? engine.market(b.winner).label}`, g.title); return {}; },
  'POST /api/admin/finalize-group': (b, u) => { needAdmin(u); engine.finalizeGroup(u.id, b.groupId); log(u, '确认结算', engine.group(b.groupId).title); return {}; },
  'POST /api/admin/propose': (b, u) => { engine.propose(needAdmin(u).id, b.marketId, b.result, text(b.evidence, '判定依据', 500), lokaForecast(b.marketId)?.probability ?? null); log(u, `录入结果：${{ yes: '是', no: '否', void: '作废' }[b.result]}`, titleOf(b.marketId)); return {}; },
  'POST /api/admin/finalize': (b, u) => { engine.finalize(needAdmin(u).id, b.marketId); log(u, '确认结算', titleOf(b.marketId)); return {}; },
  'POST /api/admin/market': (b, u) => {
    needAdmin(u); const closesAt = Date.parse(b.closesAt); if (!Number.isFinite(closesAt)) fail('请填写截止时间');
    const id = randomUUID(), base = { id, title: text(b.title, '标题', 80), category: category(b.category), rules: text(b.rules, '结算规则', 1000), closesAt };
    if (Array.isArray(b.options)) engine.addGroup({ ...base, exclusive: b.exclusive === true, options: b.options.map((o) => ({ id: randomUUID(), label: text(o?.label, '选项名称', 60), anchor: anchorOf(o?.anchor) })) });
    else engine.addMarket({ ...base, anchor: anchorOf(b.anchor) });
    findCandidates(engine); quoteBot(engine); engine.samplePrices(); log(u, '新建事件', base.title); return { id, group: Array.isArray(b.options) }; },
};

const files = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
const hosts = new Set([...config.origins].map((o) => new URL(o).host));
const security = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', ...(config.https ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}) };
async function body(req) {
  let s = ''; for await (const c of req) { s += c; if (s.length > 40_000) fail('内容过长'); }
  try { const v = JSON.parse(s || '{}'); return v && typeof v === 'object' ? v : {}; } catch { fail('请求格式不正确'); }
}
const server = http.createServer(async (req, res) => {
  const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...security }); res.end(JSON.stringify(data)); };
  try {
    if (req.url === '/healthz') { q('SELECT 1').get(); return send(200, { ok: true }); }
    if (!hosts.has(req.headers.host)) return send(403, { error: '访问地址不正确' });
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (req.method === 'GET' && files[url.pathname]) {
      const [f, type] = files[url.pathname];
      res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-cache', ...security, 'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'self'" });
      return res.end(readFileSync(`${root}public/${f}`));
    }
    const route = routes[`${req.method} ${url.pathname}`];
    if (!route) return send(404, { error: '找不到这个接口' });
    if (req.method === 'POST' && !req.headers['content-type']?.startsWith('application/json')) return send(415, { error: '请求格式不正确' });
    // SameSite=Strict 之外再核对来源，防止别的网站冒用登录状态。
    if (req.method === 'POST' && req.headers.origin && !config.origins.has(req.headers.origin)) return send(403, { error: '请求来源不正确' });
    const ip = clientIp(req, config); limit(`ip-all:${ip}`, 6000, MIN);
    const input = req.method === 'POST' ? await body(req) : Object.fromEntries(url.searchParams);
    const token = req.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1), user = auth.user(token);
    // 登录用户按账号计数，免得同一办公室的人互相挤占。
    const who = user ? `user:${user.id}` : `ip:${ip}`; limit(`all:${who}`, user ? 600 : 900, MIN);
    if (user && req.method === 'POST') limit(`post:${user.id}`, 90, MIN);
    if (user?.mustChange && !['GET /api/state', 'POST /api/password', 'POST /api/logout'].includes(`${req.method} ${url.pathname}`)) fail('请先设置新密码', 403);
    const ctx = { res, ip, who, token, country: config.cloudflare ? req.headers['cf-ipcountry']?.toUpperCase() : undefined };
    send(200, await route(input, user, ctx));
  } catch (e) {
    if (e instanceof RuleError) return send(e.status ?? 400, { error: e.message });
    console.error(e); send(500, { error: '服务器出错，请稍后再试' });
  }
}).listen(config.port, config.host, () => {
  console.log(`已启动：${[...config.origins][0]}`);
  if (!q(`SELECT 1 FROM credentials c JOIN users u ON u.id=c.user_id WHERE u.role='admin'`).get()) console.log('还没有管理员。请运行：npm run admin -- 用户名');
  if (config.regionLimit && !config.cloudflare) console.log('没有启用 Cloudflare，无法判断用户地区，跳转链接对所有人隐藏');
});
server.requestTimeout = 30_000; server.headersTimeout = 15_000;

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
setInterval(() => limiter.sweep(), MIN).unref();
setInterval(() => { try { engine.samplePrices(); } catch (e) { console.error(e); } }, MIN).unref();

// 启动后和每 24 小时各备份一次；失败会显示在后台。
let backupError = null;
async function runBackup() { try { await makeBackup(db, dbPath, { keep: config.backupKeep }); backupError = null; } catch (e) { backupError = e.message; console.error('备份失败', e); } }
runBackup(); setInterval(runBackup, 86_400_000).unref();

// Docker 停止容器时先收尾再退出。
for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => { server.close(() => { db.close(); process.exit(0); }); server.closeIdleConnections(); setTimeout(() => process.exit(0), 5000).unref(); });
