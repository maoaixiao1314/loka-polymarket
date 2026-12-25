// 服务器上的管理命令：npm run admin -- 用户名 ｜ npm run backup ｜ npm run restore -- 备份文件
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { Auth, loginKey } from './auth.js';
import { listBackups, makeBackup, restoreBackup } from './backup.js';
import { config, dbPath } from './config.js';
import { openDb } from './db.js';
import { Engine, RuleError } from './engine.js';

async function passwords() {
  if (!process.stdin.isTTY) { let s = ''; for await (const c of process.stdin) s += c; const p = s.split(/\r?\n/)[0]; return [p, p]; }
  const rl = createInterface({ input: process.stdin, output: new Writable({ write: (_, __, cb) => cb() }), terminal: true });
  const one = (t) => new Promise((ok) => { process.stdout.write(t); rl.question('', (v) => { process.stdout.write('\n'); ok(v); }); });
  const r = [await one('设置密码（至少 10 个字符，输入时不显示）：'), await one('再输入一次：')]; rl.close(); return r;
}
const [cmd, arg] = process.argv.slice(2);
try {
  if (cmd === 'admin' && arg) {
    const engine = new Engine(openDb(dbPath)), auth = new Auth(engine);
    const old = engine.q('SELECT u.id,u.name,u.role FROM credentials c JOIN users u ON u.id=c.user_id WHERE c.login=?').get(loginKey(arg));
    if (old && old.role !== 'admin') throw new RuleError('这个用户名属于普通用户，管理员请另建账号');
    const [a, b] = await passwords(); if (a !== b) throw new RuleError('两次输入的密码不一致');
    if (old) await auth.setPassword(old.id, old.name, a); else await auth.register(arg, a, 'admin');
    engine.q('INSERT INTO admin_log (user_id,action,detail,at) SELECT user_id,?,?,? FROM credentials WHERE login=?').run(old ? '命令行重置管理员密码' : '命令行创建管理员', '', Date.now(), loginKey(arg));
    console.log(old ? `已重置管理员「${old.name}」的密码，原来的登录全部失效` : `已创建管理员「${arg}」`);
  } else if (cmd === 'backup') console.log(`已备份：${await makeBackup(openDb(dbPath), dbPath, { keep: config.backupKeep })}`);
  else if (cmd === 'restore' && arg) { restoreBackup(arg, dbPath); console.log(`已恢复，所有人需要重新登录。恢复前的数据保存在 ${dbPath}.before-restore`); }
  else { console.log(`用法：\n  npm run admin -- 用户名      创建管理员，或重置管理员密码\n  npm run backup               立即备份\n  npm run restore -- 备份文件  恢复备份（先停止服务）\n现有备份：${listBackups(dbPath).join('、') || '无'}`); process.exitCode = 1; }
} catch (e) { console.error(e instanceof RuleError ? e.message : `失败：${e.message}`); process.exitCode = 1; }
