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
      else trades += put(u, r(2) ? 'buy' : 'sell', r(2) ? 'yes' : 'no', 1 + r(99), 1 + r(60), { ioc: r(4) === 0 }).trades.length;
    } catch (x) { if (!(x instanceof RuleError)) throw x; }
    if (i % 100 === 0) ok();
  }
  assert.ok(trades > 500); ok();
  e.propose('admin', 'm', 'yes', 'x'); at(5000); e.finalize('admin', 'm'); ok();
  assert.equal(['a', 'b', 'c'].reduce((t, u) => t + e.balance(`user:${u}:available`), 0), 300_000);
});
