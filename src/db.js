import { DatabaseSync } from 'node:sqlite';

// 金额一律用整数「分」：1 积分 = 100 分。价格 1–99 分，猜中每份兑 100 分。
export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL CHECK (role IN ('user','admin','bot')));
    CREATE TABLE IF NOT EXISTS credentials (
      user_id TEXT PRIMARY KEY REFERENCES users(id), login TEXT NOT NULL UNIQUE, hash TEXT NOT NULL,
      must_change INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
    CREATE TABLE IF NOT EXISTS admin_log (
      id INTEGER PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), action TEXT NOT NULL, detail TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS groups (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, category TEXT NOT NULL, rules TEXT NOT NULL,
      closes_at INTEGER NOT NULL, exclusive INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS markets (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, category TEXT NOT NULL, rules TEXT NOT NULL,
      closes_at INTEGER NOT NULL, anchor INTEGER,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','proposed','settled')),
      result TEXT CHECK (result IN ('yes','no','void')), evidence TEXT, appeal_until INTEGER,
      snap_market REAL, snap_ai REAL, settled_at INTEGER);
    CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, balance INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS ledger (
      id INTEGER PRIMARY KEY, tx INTEGER NOT NULL, kind TEXT NOT NULL, ref TEXT,
      account TEXT NOT NULL, delta INTEGER NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS ledger_account ON ledger(account, id);
    CREATE INDEX IF NOT EXISTS ledger_tx ON ledger(tx);
    CREATE INDEX IF NOT EXISTS ledger_grant ON ledger(account, delta) WHERE kind='grant';
    CREATE TABLE IF NOT EXISTS positions (
      user_id TEXT NOT NULL REFERENCES users(id), market_id TEXT NOT NULL REFERENCES markets(id),
      outcome TEXT NOT NULL CHECK (outcome IN ('yes','no')),
      qty INTEGER NOT NULL CHECK (qty >= 0),
      reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0 AND reserved <= qty),
      PRIMARY KEY (user_id, market_id, outcome));
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY, client_id TEXT, user_id TEXT NOT NULL REFERENCES users(id),
      market_id TEXT NOT NULL REFERENCES markets(id),
      action TEXT NOT NULL CHECK (action IN ('buy','sell')),
      outcome TEXT NOT NULL CHECK (outcome IN ('yes','no')),
      price INTEGER NOT NULL CHECK (price BETWEEN 1 AND 99),
      dir TEXT NOT NULL CHECK (dir IN ('bid','ask')), yes_price INTEGER NOT NULL,
      qty INTEGER NOT NULL CHECK (qty > 0), remaining INTEGER NOT NULL CHECK (remaining >= 0),
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','filled','cancelled')),
      at INTEGER NOT NULL, UNIQUE (user_id, client_id));
    CREATE INDEX IF NOT EXISTS book ON orders(market_id, status, dir, yes_price, id);
    CREATE TABLE IF NOT EXISTS trades (
      id INTEGER PRIMARY KEY, market_id TEXT NOT NULL REFERENCES markets(id),
      yes_price INTEGER NOT NULL, qty INTEGER NOT NULL,
      maker_order INTEGER NOT NULL, taker_order INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('mint','transfer','burn')), at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS trades_market ON trades(market_id, id);
    CREATE TABLE IF NOT EXISTS resolutions (
      id INTEGER PRIMARY KEY, market_id TEXT NOT NULL REFERENCES markets(id), result TEXT NOT NULL,
      evidence TEXT NOT NULL, by_user TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS appeals (
      id INTEGER PRIMARY KEY, market_id TEXT NOT NULL REFERENCES markets(id), user_id TEXT NOT NULL REFERENCES users(id),
      reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS matches (
      market_id TEXT NOT NULL REFERENCES markets(id), source TEXT NOT NULL, listing_id TEXT NOT NULL,
      score REAL NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
      PRIMARY KEY (market_id, source, listing_id));
    CREATE TABLE IF NOT EXISTS forecasts (
      id INTEGER PRIMARY KEY, market_id TEXT NOT NULL REFERENCES markets(id),
      status TEXT NOT NULL CHECK (status IN ('running','done','failed')),
      probability REAL, detail TEXT, error TEXT, started_at INTEGER NOT NULL, finished_at INTEGER);
    CREATE INDEX IF NOT EXISTS forecasts_market ON forecasts(market_id, id);
    CREATE TABLE IF NOT EXISTS prices (
      market_id TEXT NOT NULL REFERENCES markets(id), at INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (market_id, at)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS comments (
      id INTEGER PRIMARY KEY, topic TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id),
      body TEXT NOT NULL, at INTEGER NOT NULL, removed_by TEXT REFERENCES users(id));
    CREATE INDEX IF NOT EXISTS comments_topic ON comments(topic, id);
    CREATE TABLE IF NOT EXISTS source_switches (id TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
  `);
  // 旧数据库补上后来新增的列。
  const add = (table, column, type) => { if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`); };
  add('markets', 'group_id', 'TEXT REFERENCES groups(id)'); add('markets', 'label', 'TEXT');
  add('orders', 'type', `TEXT NOT NULL DEFAULT 'limit'`); add('orders', 'cost', 'INTEGER'); add('appeals', 'result', 'TEXT');
  db.exec(`CREATE INDEX IF NOT EXISTS markets_group ON markets(group_id);
    UPDATE markets SET category='财经' WHERE category='宏观'; UPDATE markets SET category='其他' WHERE category IN ('本站专属','聚合事件');`);
  return db;
}
