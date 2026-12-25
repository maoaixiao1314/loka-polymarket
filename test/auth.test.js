import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Auth, SESSION_MS } from '../src/auth.js';
import { listBackups, makeBackup, restoreBackup } from '../src/backup.js';
import { parseSwitch } from '../src/config.js';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { Limiter, blockedCountries, clientIp, ipKey, linkRegionOk } from '../src/guard.js';
import { seed } from '../src/seed.js';

const setup = () => { let t = 1_800_000_000_000; const e = new Engine(openDb(':memory:'), { now: () => t }); return { e, a: new Auth(e), pass: (ms) => { t += ms; } }; };
const PW = 'correct-horse-9';

test('注册：发放积分，重名（含大小写和全角）、弱密码和冒充名被拒绝', async () => {
  const { e, a } = setup(), id = await a.register('Alice', PW);
  assert.equal(e.balance(`user:${id}:available`), 100_000);
  for (const n of ['alice', 'Ａlice']) await assert.rejects(a.register(n, PW), /已被使用/);
  for (const p of ['short', '1234567890', 'aaaaaaaaaaaa', 'xx-bob-12345', undefined, {}]) await assert.rejects(a.register('bob', p), /密码/);
  for (const n of ['x', 'a b', '<b>hi</b>', 'alice\u3164', 'ali\u1160ce', '管理员2', 'Admin', null]) await assert.rejects(a.register(n, PW), /用户名/);
  assert.ok(!JSON.stringify(e.q('SELECT * FROM credentials').all()).includes(PW));
  assert.deepEqual(e.audit(), []);
});
test('同名同时注册只成功一个，不会多发积分', async () => {
  const { e, a } = setup(), r = await Promise.allSettled([a.register('carol', PW), a.register('Carol', PW)]);
  assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1); assert.equal(e.q('SELECT COUNT(*) n FROM users').get().n, 1); assert.deepEqual(e.audit(), []);
});
test('登录：令牌只存哈希，会过期，退出后失效', async () => {
  const { e, a, pass } = setup(); await a.register('dave', PW);
  await assert.rejects(a.login('dave', 'wrong-password'), /不正确/); await assert.rejects(a.login('nobody', PW), /不正确/); await assert.rejects(a.login({}, null), /不正确/);
  const t = await a.login('DAVE', PW); assert.equal(a.user(t).name, 'dave'); assert.equal(e.q('SELECT 1 FROM sessions WHERE token_hash=?').get(t), undefined);
  a.logout(t); assert.equal(a.user(t), null);
  const t2 = await a.login('dave', PW); pass(SESSION_MS + 1); assert.equal(a.user(t2), null); assert.equal(a.user('x'), null);
});
test('改密码和重置密码会让旧登录全部失效', async () => {
  const { a } = setup(), id = await a.register('erin', PW), t1 = await a.login('erin', PW), t2 = await a.login('erin', PW);
  await assert.rejects(a.changePassword(a.user(t1), 'nope', 'another-pass-1'), /当前密码/);
  const t3 = await a.changePassword(a.user(t1), PW, 'another-pass-1'); assert.equal(a.user(t1), null); assert.equal(a.user(t2), null); assert.ok(a.user(t3));
  const temp = await a.resetPassword(id); assert.equal(a.user(t3), null); await assert.rejects(a.login('erin', 'another-pass-1'));
  const t4 = await a.login('erin', temp); assert.equal(a.user(t4).mustChange, 1);
  assert.equal(a.user(await a.changePassword(a.user(t4), temp, 'third-pass-22')).mustChange, 0);
});
test('停用账号：立即退出、撤销挂单、不能登录；网页不能动管理员', async () => {
  const { e, a } = setup(); seed(e);
  const id = await a.register('frank', PW), root = await a.register('管理员', PW, 'admin'), t = await a.login('frank', PW);
  e.place({ userId: id, marketId: 'own-dust-2027', action: 'buy', outcome: 'yes', price: 5, qty: 10 });
  a.setDisabled(id, true); assert.equal(a.user(t), null); assert.equal(e.balance(`user:${id}:reserved`), 0);
  await assert.rejects(a.login('frank', PW), /停用/); a.setDisabled(id, false); assert.ok(await a.login('frank', PW));
  assert.throws(() => a.setDisabled(root, true), /命令行/); await assert.rejects(a.resetPassword(root), /命令行/); assert.throws(() => a.setDisabled('bot', true), /找不到/);
  assert.equal(e.balance(`user:${root}:available`), 0); assert.deepEqual(e.audit(), []);
});
test('限流到期后恢复', () => {
  let t = 0; const l = new Limiter(() => t); assert.deepEqual([1, 2, 3].map(() => l.take('k', 2, 100)), [true, true, false]);
  t = 101; assert.ok(l.take('k', 2, 100)); assert.ok(l.take('k', 2, 100)); l.giveBack('k'); assert.ok(l.take('k', 2, 100)); assert.ok(!l.take('k', 2, 100));
});
test('真实 IP：没配代理时忽略伪造的请求头', () => {
  const req = { headers: { 'x-forwarded-for': '1.1.1.1, 2.2.2.2', 'cf-connecting-ip': '3.3.3.3' }, socket: { remoteAddress: '::ffff:9.9.9.9' } };
  assert.equal(clientIp(req, {}), '9.9.9.9'); assert.equal(clientIp(req, { proxy: true }), '2.2.2.2'); assert.equal(clientIp(req, { proxy: true, cloudflare: true }), '3.3.3.3');
  assert.equal(ipKey('2001:db8:1:2:aaaa::1'), ipKey('2001:0db8:1:2:bbbb::9')); assert.notEqual(ipKey('2001:db8:1:2::1'), ipKey('2001:db8:1:3::1'));
});
test('地区：受限和无法判断的都不给跳转', () => {
  const b = blockedCountries('cn, HK');
  for (const c of ['SG', 'US', 'TW', 'JP', 'CN', 'HK', 'XX', 'T1', '', undefined]) assert.equal(linkRegionOk(c, b), false, String(c));
  assert.equal(linkRegionOk('CH', b), true); assert.equal(linkRegionOk('CN', blockedCountries()), true);
});
test('备份：可恢复，只留最近几份；运行中和损坏的文件拒绝恢复', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'loka-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'app.db'); let db = openDb(path), e = new Engine(db); seed(e);
  let file; for (let i = 1; i <= 4; i++) file = await makeBackup(db, path, { keep: 2, now: new Date(Date.UTC(2027, 0, i)) });
  assert.deepEqual(listBackups(path), ['app-2027-01-04-00-00-00.db', 'app-2027-01-03-00-00-00.db']);
  e.addUser('late', '后来的人'); assert.throws(() => restoreBackup(file, path), /先停止/); db.close();
  writeFileSync(join(dir, 'bad.db'), 'x'.repeat(5000)); assert.throws(() => restoreBackup(join(dir, 'bad.db'), path));
  restoreBackup(file, path); assert.ok(existsSync(`${path}.before-restore`)); db = openDb(path); e = new Engine(db);
  assert.equal(e.q(`SELECT 1 FROM users WHERE id='late'`).get(), undefined); assert.deepEqual(e.audit(), []); db.close();
});
test('恢复备份：旧登录全部作废；数据库损坏时也能恢复，并留下原文件', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'loka-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'app.db'); let db = openDb(path), a = new Auth(new Engine(db)); await a.register('frank', PW); const token = await a.login('frank', PW);
  const file = await makeBackup(db, path); db.close(); writeFileSync(path, 'x'.repeat(9000)); writeFileSync(`${path}-wal`, 'y');
  restoreBackup(file, path); assert.equal(readFileSync(`${path}.before-restore`, 'utf8'), 'x'.repeat(9000));
  db = openDb(path); a = new Auth(new Engine(db)); assert.equal(a.user(token), null); assert.ok(a.user(await a.login('frank', PW))); db.close();
});
test('开关：接受常见写法，认不出的拒绝启动', () => {
  for (const v of ['1', 'TRUE', ' yes ', 'On']) assert.equal(parseSwitch('X', v), true); for (const v of [undefined, '', '0', 'False', 'off']) assert.equal(parseSwitch('X', v), false);
  assert.throws(() => parseSwitch('X', '是'), /X 只能填/);
});
test('手动备份遵守 BACKUP_KEEP', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'loka-')); t.after(() => rmSync(dir, { recursive: true, force: true })); mkdirSync(join(dir, 'backups'));
  for (let i = 10; i < 30; i++) writeFileSync(join(dir, 'backups', `app-2026-01-${i}-00-00-00.db`), '');
  const r = spawnSync(process.execPath, ['src/cli.js', 'backup'], { env: { PATH: process.env.PATH, DB_PATH: join(dir, 'a.db'), BACKUP_KEEP: '18' } });
  assert.equal(r.status, 0); assert.equal(listBackups(join(dir, 'a.db')).length, 18);
});
