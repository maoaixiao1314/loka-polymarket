// 真实启动一份服务（临时数据库），检查接口、权限和完整流程。不依赖 Polymarket 能否连通。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const freePort = () => new Promise((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

test('市价单、多选项结算、评论权限和排行榜', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pm-')), port = await freePort(), pass = randomBytes(12).toString('hex');
  const env = { PATH: process.env.PATH, PORT: String(port), DB_PATH: join(dir, 'a.db'), APPEAL_SECONDS: '0' };
  assert.equal(spawnSync(process.execPath, ['src/cli.js', 'admin', 'boss'], { env, input: `${pass}\n` }).status, 0);
  const srv = spawn(process.execPath, ['src/server.js'], { env, stdio: 'ignore' });
  t.after(() => new Promise((ok) => { srv.once('exit', () => { rmSync(dir, { recursive: true, force: true }); ok(); }); srv.kill(); }));
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 100 && !(await fetch(`${base}/healthz`).catch(() => null))?.ok; i++) await new Promise((ok) => setTimeout(ok, 50));
  const client = () => { let cookie = ''; return async (path, data) => {
    const r = await fetch(`${base}/api/${path}`, { headers: { cookie, ...(data ? { 'Content-Type': 'application/json' } : {}) }, ...(data ? { method: 'POST', body: JSON.stringify(data) } : {}) });
    const c = r.headers.get('set-cookie'); if (c) cookie = c.split(';')[0]; return { status: r.status, ...(await r.json()) }; }; };
  const guest = client(), ann = client(), bob = client(), boss = client();
  for (const [c, n] of [[ann, 'ann'], [bob, 'bob']]) assert.equal((await c('register', { name: n, password: pass })).status, 200);
  assert.equal((await boss('login', { name: 'boss', password: pass })).status, 200);

  const make = { title: '谁会夺冠', category: '体育', rules: 'r', closesAt: '2099-01-01T00:00:00Z', exclusive: true, options: [{ label: '甲', anchor: '40' }, { label: '乙', anchor: 30 }, { label: '丙' }] };
  assert.equal((await ann('admin/market', make)).status, 403); assert.equal((await boss('admin/market', { ...make, category: 'x' })).status, 400);
  const { id } = await boss('admin/market', make), g = await guest(`group?id=${id}`), [a, b] = g.options;
  assert.deepEqual(g.options.map((o) => [o.label, o.own.mid]), [['甲', 40], ['乙', 30], ['丙', null]]);

  const buy = { marketId: a.id, type: 'market', action: 'buy', outcome: 'yes', price: 50, budget: 4100 };
  assert.equal((await guest('orders', { ...buy, clientId: randomUUID() })).status, 401);
  const r = await ann('orders', { ...buy, clientId: randomUUID() }); assert.equal(r.filled, 100); assert.equal(r.cost, 4100);
  await bob('orders', { ...buy, marketId: b.id, budget: 3100, clientId: randomUUID() });
  assert.equal((await ann('portfolio')).orders[0].type, 'market');

  const topic = `g:${id}`, evil = '<img src=x onerror=alert(1)>';
  assert.equal((await guest('comments', { topic, body: 'x' })).status, 401); assert.equal((await ann('comments', { topic: `m:${a.id}`, body: 'x' })).status, 400);
  assert.equal((await ann('comments', { topic, body: ' ' })).status, 400); assert.equal((await ann('comments', { topic, body: evil })).status, 200); await bob('comments', { topic, body: '第二条' });
  let c = await guest(`comments?topic=${topic}`); assert.deepEqual(c.rows.map((x) => [x.name, x.body, x.removable]), [['bob', '第二条', false], ['ann', evil, false]]); assert.ok(!('user_id' in c.rows[0]));
  assert.equal((await bob('comments/remove', { id: c.rows[1].id })).status, 403); assert.equal((await boss('comments/remove', { id: c.rows[1].id })).status, 200); assert.equal((await bob('comments/remove', { id: c.rows[0].id })).status, 200);
  c = await guest(`comments?topic=${topic}`); assert.equal(c.total, 0); assert.ok((await boss('admin')).log.some((l) => l.action === '删除评论'));
  for (let i = 0; i < 4; i++) await ann('comments', { topic, body: `n${i}` }); assert.equal((await ann('comments', { topic, body: 'n5' })).status, 429);

  const h = await guest(`history?group=${id}&range=1w`); assert.equal(h.series.length, 3); assert.ok(h.series[0].points.length); assert.equal((await guest(`history?group=${id}&range=toString`)).status, 400);
  const m = await guest(`history?market=${a.id}&range=max`); assert.equal(m.series[0].key, 'own');

  assert.equal((await boss('admin/propose', { marketId: a.id, result: 'yes', evidence: 'x' })).status, 400);
  assert.equal((await ann('admin/propose-group', { groupId: id, winner: a.id, evidence: 'x' })).status, 403);
  assert.equal((await boss('admin/propose-group', { groupId: id, winner: a.id, evidence: 'x' })).status, 200); assert.equal((await boss('admin/finalize-group', { groupId: id })).status, 200);
  assert.deepEqual((await boss('admin')).audit, []); assert.equal((await guest(`group?id=${id}`)).status, 'settled');
  const top = await ann('leaderboard'); assert.deepEqual(top.rows.map((x) => [x.rank, x.name, x.profit, x.mine]), [[1, 'ann', 5900, true], [2, 'bob', -3100, false]]);
  assert.equal((await guest('state')).groups.find((x) => x.id === id).status, 'settled');
});
