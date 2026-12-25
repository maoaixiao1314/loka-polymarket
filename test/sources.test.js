import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { seed, quoteBot } from '../src/seed.js';
import { sources } from '../src/sources.js';
import { PolymarketSource, normalizeEvent, normalizeMarket } from '../src/polymarket.js';
import { buildTopic, parseForecast, runForecast } from '../src/loka.js';

const raw = (x = {}) => ({ id: '1', question: 'Q?', groupItemTitle: 'A', outcomes: '["Yes","No"]', clobTokenIds: '["11","22"]', bestBid: 0.33, bestAsk: 0.345, active: true, closed: false, acceptingOrders: true, endDate: '2027-03-18T00:00:00Z', description: 'r', volume24hr: 5, ...x });
const reply = (j, ok = true, status = 200) => async () => ({ ok, status, json: async () => j });

test('初始数据：规则不同的匹配留待人工，Kalshi 真实行情保持锁定', () => {
  const e = new Engine(openDb(':memory:')); seed(e); seed(e); quoteBot(e); quoteBot(e);
  const rows = e.q('SELECT listing_id,status FROM matches ORDER BY 1').all().map((r) => `${r.listing_id} ${r.status}`);
  assert.deepEqual(rows, ['mock-kalshi:fed-2027-03 approved', 'mock-kalshi:starship-refuel pending', 'polymarket:6322991 approved']);
  assert.deepEqual(e.audit(), []);
  assert.ok(sources.find((s) => s.id === 'kalshi').locked);
});
test('Polymarket：价格换算，过滤已关闭、无报价和可疑链接', () => {
  const l = normalizeMarket(raw(), { slug: 'ev-1' });
  assert.equal(l.bid, 33); assert.equal(l.ask, 34.5); assert.equal(l.url, 'https://polymarket.com/event/ev-1');
  for (const bad of [{ closed: true }, { acceptingOrders: false }, { bestBid: undefined }, { bestAsk: 1.2 }, { outcomes: 'x' }]) assert.equal(normalizeMarket(raw(bad), { slug: 'ev' }), null);
  assert.equal(normalizeEvent({ slug: 'a/../b"', markets: [raw()] }), null);
  assert.equal(normalizeEvent({ slug: 'ok', markets: [raw({ closed: true })] }), null);
});
test('Polymarket：请求失败保留旧行情，超过 5 分钟停止展示', async () => {
  let t = 0; const s = new PolymarketSource(reply({ events: [{ slug: 'ev', title: 'E', markets: [raw()] }] }), () => t);
  await s.refresh(); assert.equal(s.listings().length, 1);
  s.get = reply({}, false, 500); t = 60_000; await s.refresh();
  assert.equal(s.error, 'HTTP 500'); assert.ok(s.listing('polymarket:1'));
  t = 400_000; assert.equal(s.listing('polymarket:1'), undefined);
});
test('Polymarket：订单簿按最优价排序', async () => {
  const s = new PolymarketSource(reply({ events: [{ slug: 'ev', markets: [raw()] }] })); await s.refresh();
  s.get = reply({ bids: [{ price: '0.31', size: '5' }, { price: '0.33', size: '7.6' }], asks: [{ price: '0.40', size: '1' }, { price: '0.35', size: '2' }] });
  assert.deepEqual(await s.book('polymarket:1'), { bids: [{ price: 33, qty: 8 }, { price: 31, qty: 5 }], asks: [{ price: 35, qty: 2 }, { price: 40, qty: 1 }] });
});
const good = { success: true, data: { prediction: { point_estimate: 41.26, unit: '%', rationale: '主因' }, key_findings: ['发现'], dimensions: [{ department: '央行', perspective: '观望' }, { department: 'x' }] } };
test('LokaWorld：只接受明确的 0–100% 概率', () => {
  assert.deepEqual(parseForecast(good), { probability: 41.3, reasons: ['主因', '发现'], roles: [{ name: '央行', view: '观望' }] });
  for (const p of [{ point_estimate: 0.4, unit: null }, { point_estimate: 140, unit: '%' }, { point_estimate: null, unit: '%' }, {}]) assert.throws(() => parseForecast({ success: true, data: { prediction: p } }), /没有给出/);
  assert.throws(() => parseForecast({ success: false, error: 'x' }), /x/);
});
test('LokaWorld：按其接口格式发送请求，且不带行情', async (t) => {
  let got; const srv = http.createServer(async (q, r) => { let s = ''; for await (const c of q) s += c; got = { url: q.url, secret: q.headers['x-internal-secret'], body: JSON.parse(s) }; r.end(JSON.stringify(good)); });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok)); t.after(() => srv.close());
  process.env.LOKA_URL = `http://127.0.0.1:${srv.address().port}/`; process.env.LOKA_SECRET = 'k';
  const m = { title: 'T', rules: 'R', closes_at: 0, anchor: 34 };
  assert.equal((await runForecast(m)).probability, 41.3);
  assert.equal(got.url, '/api/panel/run'); assert.equal(got.secret, 'k'); assert.equal(got.body.angle, 'market');
  assert.equal(got.body.topic, buildTopic(m)); assert.ok(!got.body.topic.includes('34'));
  await assert.rejects(runForecast(m, reply({}, false, 403)), /LOKA_SECRET/);
});
