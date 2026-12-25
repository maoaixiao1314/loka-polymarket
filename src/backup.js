import { backup, DatabaseSync } from 'node:sqlite';
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

const check = (path) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok' && !!db.prepare(`SELECT 1 FROM sqlite_master WHERE name='ledger'`).get(); } finally { db.close(); }
};
export const backupDir = (dbPath) => join(dirname(dbPath), 'backups');

// 服务运行时也能安全备份；先写临时文件，校验通过才算数。
export async function makeBackup(db, dbPath, { keep = 14, now = new Date() } = {}) {
  const dir = backupDir(dbPath); mkdirSync(dir, { recursive: true });
  const file = join(dir, `app-${now.toISOString().slice(0, 19).replace(/[:T]/g, '-')}.db`), tmp = `${file}.tmp`;
  rmSync(tmp, { force: true });
  await backup(db, tmp);
  if (!check(tmp)) { rmSync(tmp, { force: true }); throw new Error('备份校验失败'); }
  for (const s of ['-wal', '-shm']) rmSync(tmp + s, { force: true });
  renameSync(tmp, file);
  for (const old of listBackups(dbPath).slice(keep)) rmSync(join(dir, old));
  return file;
}
export function listBackups(dbPath) {
  const dir = backupDir(dbPath);
  return existsSync(dir) ? readdirSync(dir).filter((f) => /^app-[\d-]+\.db$/.test(f)).sort().reverse() : [];
}
export function restoreBackup(file, dbPath) {
  if (!existsSync(file)) throw new Error(`找不到备份文件：${file}`);
  if (!check(file)) throw new Error('备份文件已损坏或不是本站的备份');
  // 先把恢复用的文件准备好，再动现有数据库。旧的登录全部作废，免得已停用或改过密码的登录又能用。
  const tmp = `${dbPath}.restoring`, side = ['-wal', '-shm'];
  for (const s of ['', ...side]) rmSync(tmp + s, { force: true });
  copyFileSync(file, tmp);
  const next = new DatabaseSync(tmp);
  try { next.exec('PRAGMA journal_mode=DELETE; DELETE FROM sessions'); } finally { next.close(); }
  if (existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath);
    // 有别的进程开着数据库时，这一步会报忙（5）或锁定（6），防止边运行边覆盖。其他错误说明文件已损坏，继续恢复。
    try { db.exec('PRAGMA journal_mode=DELETE'); } catch (e) { if ([5, 6].includes(e.errcode & 0xff)) { rmSync(tmp); throw new Error('服务还在运行，请先停止再恢复'); } } finally { db.close(); }
    for (const s of ['', ...side]) { rmSync(`${dbPath}.before-restore${s}`, { force: true }); if (existsSync(dbPath + s)) copyFileSync(dbPath + s, `${dbPath}.before-restore${s}`); }
  }
  for (const s of side) rmSync(dbPath + s, { force: true });
  renameSync(tmp, dbPath);
}
