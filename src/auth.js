// 账号、密码和会话。密码用 scrypt 加盐保存；会话令牌只存哈希，数据库泄露也不能直接登录。
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { RuleError } from './engine.js';

const derive = promisify(scrypt);
const SCRYPT = { N: 16384, r: 8, p: 5 };
export const SESSION_MS = 14 * 86_400_000;
const fail = (m, status = 400) => { throw Object.assign(new RuleError(m), { status }); };
const sha = (t) => createHash('sha256').update(t).digest('hex');

export async function hashPassword(password) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${(await derive(password, salt, 32, SCRYPT)).toString('hex')}`;
}
export async function verifyPassword(password, stored) {
  const [, salt, key] = stored.split('$');
  return timingSafeEqual(await derive(password, Buffer.from(salt, 'hex'), 32, SCRYPT), Buffer.from(key, 'hex'));
}
// 账号不存在时也算一次，避免从响应时间猜出哪些账号存在。
const dummy = hashPassword(randomBytes(16).toString('hex'));

const COMMON = /^(.)\1+$|^(0?123456789\d*|9876543210|password\d*|qwertyuiop.*|1q2w3e4r5t.*|iloveyou\d*|woaini\d*)$/i;
export const normalize = (v) => (typeof v === 'string' ? v.normalize('NFKC').trim() : '');
export const loginKey = (v) => normalize(v).toLowerCase();
export function checkName(v) {
  const name = normalize(v);
  // 隐形字符能让两个名字看起来一样，用来冒充别人。
  if (!/^[\p{L}\p{N}_-]{2,20}$/u.test(name) || /\p{Default_Ignorable_Code_Point}/u.test(name)) fail('用户名需为 2 到 20 个字，只能用文字、数字、下划线和短横线');
  return name;
}
export function checkPassword(v, name) {
  if (typeof v !== 'string' || v.length < 10 || v.length > 128) fail('密码需为 10 到 128 个字符');
  if (COMMON.test(v) || v.toLowerCase().includes(loginKey(name))) fail('这个密码太容易猜，请换一个，也不要包含用户名');
  return v;
}

export class Auth {
  constructor(engine) { this.e = engine; }
  q(s) { return this.e.q(s); }

  async register(rawName, rawPassword, role = 'user') {
    const name = checkName(rawName), hash = await hashPassword(checkPassword(rawPassword, name)), id = randomUUID();
    if (role === 'user' && /管理员|客服|官方|做市|admin|official|support/i.test(name)) fail('这个用户名不能使用');
    this.e.tx(() => {
      if (this.q('SELECT 1 FROM credentials WHERE login=?').get(loginKey(name))) fail('这个用户名已被使用');
      this.e.addUser(id, name, role, role === 'admin' ? 0 : undefined);
      this.q('INSERT INTO credentials (user_id,login,hash,created_at) VALUES (?,?,?,?)').run(id, loginKey(name), hash, this.e.now());
    });
    return id;
  }
  async login(name, password) {
    const c = this.q('SELECT * FROM credentials WHERE login=?').get(loginKey(name));
    const ok = await verifyPassword(typeof password === 'string' ? password.slice(0, 128) : '', c?.hash ?? await dummy);
    // 核对期间账号可能被停用或改了密码，重新读一次。
    const now = c && this.q('SELECT hash,disabled FROM credentials WHERE user_id=?').get(c.user_id);
    if (!ok || !c || now.hash !== c.hash) fail('用户名或密码不正确', 401);
    if (now.disabled) fail('这个账号已停用，请联系管理员', 403);
    return this.startSession(c.user_id);
  }
  startSession(userId) {
    const token = randomBytes(32).toString('hex'), now = this.e.now();
    this.q('DELETE FROM sessions WHERE expires_at<=?').run(now);
    this.q('INSERT INTO sessions VALUES (?,?,?)').run(sha(token), userId, now + SESSION_MS);
    return token;
  }
  user(token) {
    return token ? this.q(`SELECT u.*, c.must_change mustChange FROM sessions s JOIN users u ON u.id=s.user_id JOIN credentials c ON c.user_id=u.id
      WHERE s.token_hash=? AND s.expires_at>? AND c.disabled=0`).get(sha(token), this.e.now()) ?? null : null;
  }
  logout(token) { if (token) this.q('DELETE FROM sessions WHERE token_hash=?').run(sha(token)); }

  // 改密码后其他设备全部退出，返回当前设备的新令牌。
  async changePassword(user, current, next) {
    const c = this.q('SELECT hash FROM credentials WHERE user_id=?').get(user.id);
    if (!(await verifyPassword(typeof current === 'string' ? current.slice(0, 128) : '', c.hash))) fail('当前密码不正确');
    if (current === next) fail('新密码不能和当前密码相同');
    const hash = await hashPassword(checkPassword(next, user.name));
    return this.e.tx(() => {
      if (!this.q('UPDATE credentials SET hash=?, must_change=0 WHERE user_id=? AND hash=? AND disabled=0').run(hash, user.id, c.hash).changes) fail('密码刚被修改过，请重新登录');
      this.q('DELETE FROM sessions WHERE user_id=?').run(user.id);
      return this.startSession(user.id);
    });
  }
  // 管理员重置：生成一次性临时密码，用户登录后必须改掉。
  async resetPassword(userId) {
    const temp = randomBytes(12).toString('base64url'), hash = await hashPassword(temp);
    this.e.tx(() => { this.managed(userId); this.q('UPDATE credentials SET hash=?, must_change=1 WHERE user_id=?').run(hash, userId); this.q('DELETE FROM sessions WHERE user_id=?').run(userId); });
    return temp;
  }
  async setPassword(userId, name, password) {
    const hash = await hashPassword(checkPassword(password, name));
    this.e.tx(() => { this.q('UPDATE credentials SET hash=?, must_change=0, disabled=0 WHERE user_id=?').run(hash, userId); this.q('DELETE FROM sessions WHERE user_id=?').run(userId); });
  }
  setDisabled(userId, disabled) {
    this.e.tx(() => {
      this.managed(userId);
      this.q('UPDATE credentials SET disabled=? WHERE user_id=?').run(disabled ? 1 : 0, userId);
      if (!disabled) return;
      this.q('DELETE FROM sessions WHERE user_id=?').run(userId);
      for (const o of this.q(`SELECT id FROM orders WHERE user_id=? AND status='open'`).all(userId)) this.e.release(o.id);
    });
  }
  // 网页后台只能管理普通用户；管理员账号只能在服务器上用命令行处理。
  managed(userId) {
    const u = this.q('SELECT u.* FROM users u JOIN credentials c ON c.user_id=u.id WHERE u.id=?').get(String(userId)) ?? fail('找不到这个用户');
    if (u.role !== 'user') fail('管理员账号只能在服务器上用命令行处理'); return u;
  }
}
