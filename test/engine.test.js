import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { Engine, RuleError } from '../src/engine.js';

function setup() {
  let t = 1000;
  const e = new Engine(openDb(':memory:'), { now: () => t, appealMs: 100 });
  for (const u of ['a', 'b', 'c']) e.addUser(u, u);
  e.addUser('admin', 'admin', 'admin', 0);
  e.addMarket({ id: 'm', title: 'M', category: 'x', rules: 'r', closesAt: 10_000 });
  const put = (userId, action, outcome, price, qty, extra) => e.place({ userId, marketId: 'm', action, outcome, price, qty, ...extra });
  const bal = (u) => e.balance(`user:${u}:available`);
  const ok = () => assert.deepEqual(e.audit(), []);
  return { e, put, bal, ok, at: (x) => { t = x; } };
}
const rule = (fn, re) => assert.throws(fn, (x) => x instanceof RuleError && re.test(x.message));

test('买「是」与买「否」凑满 1 积分时铸造份额', () => {
  const { e, put, bal, ok } = setup();
  put('a', 'buy', 'yes', 60, 10);
  const r = put('b', 'buy', 'no', 40, 10);
  assert.equal(r.trades[0].kind, 'mint');
  assert.equal(bal('a'), 100_000 - 600); assert.equal(bal('b'), 100_000 - 400);
  assert.equal(e.balance('market:m:escrow'), 1000); ok();
});
test('按挂单价成交并退回差价', () => {
  const { put, bal, ok } = setup();
  put('a', 'buy', 'no', 45, 10);
  const r = put('b', 'buy', 'yes', 70, 10);
  assert.equal(r.trades[0].yesPrice, 55); assert.equal(bal('b'), 100_000 - 550); ok();
});
test('转让和双卖销毁', () => {
  const { e, put, bal, ok } = setup();
  put('a', 'buy', 'yes', 60, 10); put('b', 'buy', 'no', 40, 10);
  put('a', 'sell', 'yes', 65, 4);
  assert.equal(put('c', 'buy', 'yes', 65, 4).trades[0].kind, 'transfer'); ok();
  put('a', 'sell', 'yes', 50, 6);
  assert.equal(put('b', 'sell', 'no', 50, 6).trades[0].kind, 'burn');
  assert.equal(e.balance('market:m:escrow'), 400);
  assert.equal(bal('a'), 100_000 - 600 + 260 + 300); ok();
});
test('价格优先、时间优先，部分成交后余量挂单', () => {
  const { e, put, ok } = setup();
  const o1 = put('a', 'buy', 'no', 40, 5).order.id, o2 = put('c', 'buy', 'no', 40, 5).order.id, o3 = put('a', 'buy', 'no', 42, 5).order.id;
  const r = put('b', 'buy', 'yes', 60, 12);
  assert.deepEqual(r.trades.map((t) => [t.yesPrice, t.qty]), [[58, 5], [60, 5], [60, 2]]);
  assert.equal(e.order(o3).status, 'filled'); assert.equal(e.order(o1).status, 'filled'); assert.equal(e.order(o2).remaining, 3);
  assert.equal(put('b', 'buy', 'yes', 60, 10).order.remaining, 7); ok();
});
test('撤单退回积分和份额', () => {
  const { e, put, bal, ok } = setup();
  const o = put('a', 'buy', 'yes', 30, 100).order.id;
  assert.equal(bal('a'), 97_000);
  rule(() => e.cancel('b', o), /自己/);
  e.cancel('a', o); assert.equal(bal('a'), 100_000);
  rule(() => e.cancel('a', o), /结束/); ok();
});
test('拒绝透支、卖空、非法价格和管理员交易，且不留痕迹', () => {
  const { e, put, bal, ok } = setup();
  rule(() => put('a', 'buy', 'yes', 99, 1011), /积分不足/);
  rule(() => put('a', 'sell', 'yes', 50, 1), /份额不足/);
  for (const p of [0, 100, 1.5, NaN, '50']) rule(() => put('a', 'buy', 'yes', p, 1), /价格/);
  for (const n of [0, -1, 1.5]) rule(() => put('a', 'buy', 'yes', 50, n), /数量/);
  rule(() => put('admin', 'buy', 'yes', 50, 1), /管理员/);
  assert.equal(bal('a'), 100_000); assert.equal(e.q('SELECT COUNT(*) n FROM orders').get().n, 0); ok();
});
test('不与自己成交；仅即时成交不挂余量；重复提交只算一次', () => {
  const { e, put, bal, ok } = setup();
  put('a', 'buy', 'no', 40, 5);
  const s = put('a', 'buy', 'yes', 60, 5);
  assert.equal(s.selfTrade, true); assert.equal(s.order.status, 'cancelled');
  assert.equal(put('b', 'buy', 'yes', 60, 9, { ioc: true }).order.remaining, 4);
  assert.equal(bal('b'), 100_000 - 300);
  const x = put('c', 'buy', 'yes', 10, 5, { clientId: 'k' }), y = put('c', 'buy', 'yes', 10, 5, { clientId: 'k' });
  assert.equal(x.order.id, y.order.id); assert.equal(e.book('m').bids[0].qty, 5); ok();
});
test('结算：申诉期、申诉复核、兑付、撤销挂单', () => {
  const { e, put, bal, ok, at } = setup();
  put('a', 'buy', 'yes', 60, 10); put('b', 'buy', 'no', 40, 10); put('c', 'buy', 'yes', 10, 5);
  rule(() => e.propose('a', 'm', 'yes', 'x'), /管理员/);
  e.propose('admin', 'm', 'no', '依据 1');
  assert.equal(bal('c'), 100_000);
  rule(() => put('a', 'buy', 'yes', 50, 1), /停止交易/);
  rule(() => e.finalize('admin', 'm'), /申诉期/);
  rule(() => e.appeal('c', 'm', 'x'), /持仓/);
  e.appeal('a', 'm', '看错了'); at(1200);
  rule(() => e.finalize('admin', 'm'), /未处理/);
  e.propose('admin', 'm', 'yes', '依据 2'); at(1400);
  e.finalize('admin', 'm');
  assert.equal(bal('a'), 100_400); assert.equal(bal('b'), 99_600);
  rule(() => e.finalize('admin', 'm'), /先录入/); rule(() => e.propose('admin', 'm', 'no', 'x'), /已经结算/); ok();
});
test('申诉：同一人对同一结果只能一次，改了结果可以再申诉', () => {
  const { e, put, ok, at } = setup(); put('a', 'buy', 'yes', 60, 10); put('b', 'buy', 'no', 40, 10);
  e.propose('admin', 'm', 'no', '1'); e.appeal('a', 'm', 'x'); rule(() => e.appeal('a', 'm', 'x'), /正在处理/);
  e.propose('admin', 'm', 'no', '2'); assert.equal(e.appealState('a', 'm'), 'used'); rule(() => e.appeal('a', 'm', 'x'), /申诉过一次/);
  e.appeal('b', 'm', '别人不受影响'); e.propose('admin', 'm', 'yes', '3'); e.appeal('a', 'm', '结果改了');
  e.propose('admin', 'm', 'no', '4'); rule(() => e.appeal('a', 'm', 'x'), /申诉过一次/); at(1200); e.finalize('admin', 'm'); ok();
});
test('申诉：多选项事件整组算一个结果，不能换选项重复申诉', () => {
  const { e, on, ok, at } = grouped(); for (const x of ['p', 'q']) { on('a', x, 'yes', 60, 10); on('b', x, 'no', 40, 10); }
  e.proposeGroup('admin', 'g', 'p', '1'); e.appeal('a', 'q', 'x'); rule(() => e.appeal('a', 'p', 'x'), /正在处理/);
  e.proposeGroup('admin', 'g', 'p', '2'); rule(() => e.appeal('a', 'p', 'x'), /申诉过一次/);
  e.proposeGroup('admin', 'g', 'r', '3'); e.appeal('a', 'p', 'x'); e.proposeGroup('admin', 'g', 'none', '4'); e.appeal('a', 'p', 'x');
  e.proposeGroup('admin', 'g', 'none', '5'); at(1200); e.finalizeGroup('admin', 'g'); ok();
  const s = grouped(false); for (const x of ['p', 'q']) { s.on('a', x, 'yes', 60, 10); s.on('b', x, 'no', 40, 10); s.e.propose('admin', x, 'no', '1'); s.e.appeal('a', x, 'x'); }
});
test('作废每份退 0.50；过截止时间不能下单', () => {
  const { e, put, bal, ok, at } = setup();
  put('a', 'buy', 'yes', 60, 10); put('b', 'buy', 'no', 40, 10); at(10_000);
  rule(() => put('a', 'buy', 'yes', 50, 1), /停止交易/);
  e.propose('admin', 'm', 'void', '取消'); at(10_200); e.finalize('admin', 'm');
  assert.equal(bal('a'), 99_900); assert.equal(bal('b'), 100_100); ok();
});
test('随机 4000 次操作后账目始终一致', () => {
  const { e, put, ok, at } = setup();
  let s = 7; const r = (n) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor(s / 2147483648 * n); };
  let trades = 0;
  for (let i = 0; i < 4000; i++) {
    const u = 'abc'[r(3)];
    try {
      if (r(6) === 0) { const o = e.q(`SELECT id FROM orders WHERE user_id=? AND status='open' LIMIT 1`).get(u); if (o) e.cancel(u, o.id); }
      else if (r(5) === 0) trades += e.placeMarket({ userId: u, marketId: 'm', action: r(2) ? 'buy' : 'sell', outcome: r(2) ? 'yes' : 'no', price: 1 + r(99), qty: 1 + r(80), budget: 1 + r(4000) }).trades.length;
      else trades += put(u, r(2) ? 'buy' : 'sell', r(2) ? 'yes' : 'no', 1 + r(99), 1 + r(60), { ioc: r(4) === 0 }).trades.length;
    } catch (x) { if (!(x instanceof RuleError)) throw x; }
    if (i % 100 === 0) ok();
  }
  assert.ok(trades > 500); ok();
  e.propose('admin', 'm', 'yes', 'x'); at(5000); e.finalize('admin', 'm'); ok();
  assert.equal(['a', 'b', 'c'].reduce((t, u) => t + e.balance(`user:${u}:available`), 0), 300_000);
});

test('市价买入：按预算逐档成交，不超预算、不超最差价格、不留挂单', () => {
  const { e, put, bal, ok } = setup();
  put('a', 'buy', 'no', 50, 10); put('a', 'buy', 'no', 40, 10); put('a', 'buy', 'no', 20, 10);
  const mk = (x) => e.placeMarket({ userId: 'b', marketId: 'm', action: 'buy', outcome: 'yes', price: 60, ...x });
  const r = mk({ budget: 1000 });
  assert.deepEqual(r.trades.map((t) => [t.yesPrice, t.qty]), [[50, 10], [60, 8]]);
  assert.equal(r.order.cost, 980); assert.equal(r.order.qty, 18); assert.equal(r.order.status, 'filled'); assert.equal(bal('b'), 100_000 - 980); ok();
  assert.equal(mk({ budget: 1000 }).order.qty, 2);
  rule(() => mk({ budget: 1000 }), /没有可以成交/); rule(() => mk({ budget: 100_001 }), /积分不足/);
  for (const b of [0, -5, 1.5, undefined, '100']) rule(() => mk({ budget: b }), /花费/);
  assert.equal(e.q(`SELECT COUNT(*) n FROM orders WHERE user_id='b' AND status='open'`).get().n, 0); ok();
});
test('市价买入能花光全部积分；重复提交只算一次', () => {
  const { e, put, bal, ok } = setup();
  put('a', 'buy', 'no', 90, 1000); put('c', 'buy', 'no', 50, 1900);
  const x = { userId: 'b', marketId: 'm', action: 'buy', outcome: 'yes', price: 99, budget: 100_000, clientId: 'k' };
  const one = e.placeMarket(x); assert.equal(bal('b'), 0); assert.equal(one.order.qty, 2800);
  assert.equal(e.placeMarket(x).order.id, one.order.id); assert.equal(one.order.cost, 100_000); ok();
});
test('市价卖出：没成交的份额解冻；不与自己成交；管理员和截止后不能下单', () => {
  const { e, put, bal, ok, at } = setup();
  put('a', 'buy', 'yes', 60, 10); put('b', 'buy', 'no', 40, 10); put('c', 'buy', 'yes', 55, 4);
  const mk = (x) => e.placeMarket({ userId: 'a', marketId: 'm', action: 'sell', outcome: 'yes', price: 50, qty: 10, ...x });
  const r = mk({}); assert.equal(r.order.cost, 220); assert.equal(r.order.remaining, 6); assert.equal(r.order.status, 'cancelled');
  assert.equal(bal('a'), 100_000 - 600 + 220);
  assert.deepEqual({ ...e.q(`SELECT qty,reserved FROM positions WHERE user_id='a' AND outcome='yes'`).get() }, { qty: 6, reserved: 0 });
  rule(() => mk({ qty: 7 }), /份额不足/); put('a', 'buy', 'yes', 52, 1); rule(() => mk({ qty: 1 }), /自己的挂单/);
  rule(() => mk({ userId: 'admin', action: 'buy', budget: 100 }), /管理员/); at(10_000); rule(() => mk({ qty: 1 }), /停止交易/); ok();
});
function grouped(exclusive = true) {
  const s = setup();
  s.e.addGroup({ id: 'g', title: 'G', category: 'x', rules: 'r', closesAt: 10_000, exclusive, options: ['p', 'q', 'r'].map((x) => ({ id: x, label: x })) });
  s.on = (userId, marketId, outcome, price, qty) => s.e.place({ userId, marketId, action: 'buy', outcome, price, qty });
  return s;
}
test('多选项事件：整组录入，只有一个选项成立', () => {
  const { e, on, bal, ok, at } = grouped();
  on('a', 'p', 'yes', 60, 10); on('b', 'p', 'no', 40, 10); on('a', 'q', 'yes', 30, 10); on('b', 'q', 'no', 70, 10);
  rule(() => e.propose('admin', 'p', 'yes', 'x'), /整组/);
  rule(() => e.proposeGroup('a', 'g', 'p', 'x'), /管理员/); rule(() => e.proposeGroup('admin', 'g', 'm', 'x'), /请选择结果/);
  assert.equal(e.market('p').status, 'open');
  e.proposeGroup('admin', 'g', 'p', '依据'); assert.deepEqual(e.options('g').map((o) => o.result), ['yes', 'no', 'no']);
  e.appeal('a', 'q', '不对'); at(1200);
  rule(() => e.finalizeGroup('admin', 'g'), /未处理/); assert.equal(e.market('p').status, 'proposed'); rule(() => e.finalize('admin', 'p'), /整组/);
  e.proposeGroup('admin', 'g', 'p', '复核'); at(1400); e.finalizeGroup('admin', 'g');
  assert.equal(bal('a'), 100_000 - 900 + 1000); assert.equal(bal('b'), 100_000 - 1100 + 1000); ok();
});
test('多选项事件：都不成立、整组作废、分别判定', () => {
  for (const [w, out] of [['none', 'no'], ['void', 'void']]) { const { e, on, ok, at } = grouped(); on('a', 'p', 'yes', 60, 10); on('b', 'p', 'no', 40, 10); e.proposeGroup('admin', 'g', w, 'x'); at(1200); e.finalizeGroup('admin', 'g'); assert.ok(e.options('g').every((o) => o.result === out && o.status === 'settled')); ok(); }
  const { e, ok, at } = grouped(false); rule(() => e.proposeGroup('admin', 'g', 'p', 'x'), /分别/);
  e.propose('admin', 'p', 'yes', 'x'); at(1200); e.finalize('admin', 'p'); assert.equal(e.market('q').status, 'open'); ok();
  const add = (labels) => e.addGroup({ id: 'h', title: 'H', category: 'x', rules: 'r', closesAt: 10_000, exclusive: true, options: labels.map((l, i) => ({ id: `h${i}`, label: l })) });
  rule(() => add(['a']), /2 到 40/); rule(() => add(['a', 'a']), /重复/); assert.equal(e.q(`SELECT COUNT(*) n FROM groups WHERE id='h'`).get().n, 0);
});
test('走势只在价格变化时记录，并补上区间开头和当前点', () => {
  const { e, put, at } = setup();
  put('a', 'buy', 'yes', 40, 5); put('b', 'buy', 'no', 50, 5); at(2000); e.samplePrices(); at(3000); e.samplePrices();
  put('c', 'buy', 'yes', 48, 5); at(4000); e.samplePrices();
  assert.deepEqual(e.history('m'), [[2000, 45], [4000, 49], [4000, 49]]); at(6000);
  assert.deepEqual(e.history('m', 5000), [[5000, 49], [6000, 49]]);
});
test('收益合计：估值与结算后都正确', () => {
  const { e, put, at } = setup();
  put('a', 'buy', 'yes', 60, 10); put('b', 'buy', 'no', 40, 10); let p = e.profits(); assert.equal(p.get('a').profit, 0); assert.equal(p.get('b').profit, 0);
  put('c', 'buy', 'yes', 70, 1); put('c', 'buy', 'no', 20, 1); p = e.profits(); for (const u of ['a', 'b', 'c']) assert.deepEqual([...e.profits(u)], [[u, p.get(u)]]); assert.equal(p.get('a').profit, 150); assert.equal(p.get('b').profit, -150); assert.equal(p.get('c').profit, 0);
  e.propose('admin', 'm', 'yes', 'x'); at(1200); e.finalize('admin', 'm'); p = e.profits(); assert.equal(p.get('a').profit, 400); assert.equal(p.get('b').profit, -400);
});
test('记账和收益查询不扫描整张流水表', () => {
  const { e } = setup(), plan = (sql, ...x) => e.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...x).map((r) => r.detail).join();
  assert.match(plan('SELECT MAX(tx) t FROM ledger'), /ledger_tx/); assert.match(plan(`SELECT account,SUM(delta) s FROM ledger WHERE kind='grant' AND account LIKE 'user:%' GROUP BY account`), /ledger_grant/);
});
