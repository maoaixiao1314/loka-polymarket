// 全部设置都来自环境变量，见 .env.example。不设 PUBLIC_ORIGIN 时为本机模式，只监听本机。
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { blockedCountries } from './guard.js';

const env = process.env, on = (v) => v === '1' || v === 'true';
const num = (k, d) => { const v = env[k] ? Number(env[k]) : d; if (!Number.isFinite(v) || v < 0) throw new Error(`${k} 必须是数字`); return v; };
export const root = fileURLToPath(new URL('..', import.meta.url));
export const dbPath = env.DB_PATH || `${root}data/app.db`;
mkdirSync(dirname(dbPath), { recursive: true });

const port = num('PORT', 4310);
let origin = null;
if (env.PUBLIC_ORIGIN) {
  const u = new URL(env.PUBLIC_ORIGIN), localhost = ['localhost', '127.0.0.1'].includes(u.hostname);
  if (u.pathname !== '/' || u.search) throw new Error('PUBLIC_ORIGIN 只写到域名，例如 https://example.com');
  if (u.protocol !== 'https:' && !localhost) throw new Error('PUBLIC_ORIGIN 必须以 https:// 开头，否则密码会明文传输');
  origin = u;
}
export const config = {
  port, host: origin ? '0.0.0.0' : '127.0.0.1', https: origin?.protocol === 'https:',
  origins: new Set(origin ? [origin.origin] : [`http://localhost:${port}`, `http://127.0.0.1:${port}`]),
  // 本机试用时不做地区限制。
  regionLimit: !!origin && !['localhost', '127.0.0.1'].includes(origin.hostname),
  proxy: on(env.TRUST_PROXY), cloudflare: on(env.CLOUDFLARE), blocked: blockedCountries(env.LINK_BLOCKED_EXTRA),
  inviteCode: env.INVITE_CODE?.trim() || null, registration: !on(env.REGISTRATION_CLOSED),
  appealMs: num('APPEAL_SECONDS', origin ? 86_400 : 60) * 1000, backupKeep: Math.max(1, num('BACKUP_KEEP', 14)),
};
