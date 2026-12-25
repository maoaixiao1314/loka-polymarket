export class RuleError extends Error {}
const fail = (m) => { throw new RuleError(m); };
const PAYOUT = 100;
const avail = (u) => `user:${u}:available`;
const held = (u) => `user:${u}:reserved`;
const escrow = (m) => `market:${m}:escrow`;
const ISSUER = 'system:issuance';

export class Engine {
  constructor(db, { now = Date.now, appealMs = 60_000 } = {}) {
    this.db = db; this.now = now; this.appealMs = appealMs; this.depth = 0; this.cache = new Map();
  }
  q(sql) {
    if (!this.cache.has(sql)) this.cache.set(sql, this.db.prepare(sql));
    return this.cache.get(sql);
  }
  tx(fn) {
    if (this.depth) return fn();
    this.db.exec('BEGIN IMMEDIATE'); this.depth = 1;
    try { const r = fn(); this.db.exec('COMMIT'); return r; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
    finally { this.depth = 0; }
  }

  // ---- 账本：每笔分录合计必须为 0 ----
  balance(account) { return this.q('SELECT balance FROM accounts WHERE id=?').get(account)?.balance ?? 0; }
  post(kind, ref, entries) {
    const net = new Map();
    for (const [a, d] of entries) net.set(a, (net.get(a) ?? 0) + d);
    let sum = 0; for (const d of net.values()) sum += d;
    if (sum !== 0) throw new Error(`ledger not balanced: ${kind}`);
    const tx = (this.q('SELECT MAX(tx) t FROM ledger').get().t ?? 0) + 1;
    for (const [a, d] of net) {
      if (!d) continue;
      const next = this.balance(a) + d;
      if (next < 0 && a !== ISSUER) fail('积分不足');
      this.q('INSERT INTO accounts VALUES (?,?) ON CONFLICT(id) DO UPDATE SET balance=excluded.balance').run(a, next);
      this.q('INSERT INTO ledger (tx,kind,ref,account,delta,at) VALUES (?,?,?,?,?,?)').run(tx, kind, String(ref ?? ''), a, d, this.now());
    }
  }

  addUser(id, name, role = 'user', grant = 100_000) {
    return this.tx(() => {
      if (this.q('SELECT 1 FROM users WHERE name=?').get(name)) fail('这个名字已被使用');
      this.q('INSERT INTO users VALUES (?,?,?)').run(id, name, role);
      if (grant) this.post('grant', id, [[ISSUER, -grant], [avail(id), grant]]);
    });
  }
  addMarket({ id, title, category, rules, closesAt, anchor = null, groupId = null, label = null }) {
    if (closesAt <= this.now()) fail('截止时间必须晚于现在');
    this.q('INSERT INTO markets (id,title,category,rules,closes_at,anchor,group_id,label) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, title, category, rules, closesAt, anchor, groupId, label);
  }
  // 多选项事件：每个选项是一个独立的「是 / 否」盘口，各自托管、各自对账。
  // exclusive 表示最多只有一个选项成立，结果必须整组一起录入。
  addGroup({ id, title, category, rules, closesAt, exclusive, options }) {
    if (options.length < 2 || options.length > 40) fail('选项需为 2 到 40 个');
    if (new Set(options.map((o) => o.label)).size !== options.length) fail('选项名称不能重复');
    this.tx(() => {
      this.q('INSERT INTO groups VALUES (?,?,?,?,?,?)').run(id, title, category, rules, closesAt, exclusive ? 1 : 0);
      for (const o of options) this.addMarket({ title: `${title}：${o.label}`, rules, closesAt, ...o, category, groupId: id });
    });
  }
  group(id) { return this.q('SELECT * FROM groups WHERE id=?').get(String(id)) ?? fail('找不到这个事件'); }
  options(groupId) { return this.q('SELECT * FROM markets WHERE group_id=? ORDER BY rowid').all(groupId); }
  market(id) { return this.q('SELECT * FROM markets WHERE id=?').get(String(id)) ?? fail('找不到这个事件'); }
  user(id) { return this.q('SELECT * FROM users WHERE id=?').get(String(id)) ?? fail('找不到这个用户'); }

  move(user, market, outcome, dq, dr) {
    const p = this.q('SELECT qty,reserved FROM positions WHERE user_id=? AND market_id=? AND outcome=?').get(user, market, outcome) ?? { qty: 0, reserved: 0 };
    const qty = p.qty + dq, reserved = p.reserved + dr;
    if (qty < 0 || reserved < 0 || reserved > qty) fail('可卖份额不足');
    this.q(`INSERT INTO positions VALUES (?,?,?,?,?) ON CONFLICT(user_id,market_id,outcome)
      DO UPDATE SET qty=excluded.qty, reserved=excluded.reserved`).run(user, market, outcome, qty, reserved);
  }

  // ---- 下单与撮合 ----
  // 四种委托统一成「是」的买卖盘：买是/卖否 = bid，卖是/买否 = ask。
  checkOrder({ action, outcome, price }) {
    if (!['buy', 'sell'].includes(action)) fail('请选择买入或卖出');
    if (!['yes', 'no'].includes(outcome)) fail('请选择「是」或「否」');
    if (!Number.isInteger(price) || price < 1 || price > 99) fail('价格需在 0.01 到 0.99 之间');
  }
  checkTrader(userId, marketId) {
    if (this.user(userId).role === 'admin') fail('管理员负责裁决结果，不能参与交易');
    const m = this.market(marketId);
    if (m.status !== 'open' || m.closes_at <= this.now()) fail('这个事件已停止交易');
  }
  bestMaker(dir) {
    return dir === 'bid'
      ? this.q(`SELECT * FROM orders WHERE market_id=? AND status='open' AND dir='ask' AND yes_price<=? ORDER BY yes_price ASC, id ASC LIMIT 1`)
      : this.q(`SELECT * FROM orders WHERE market_id=? AND status='open' AND dir='bid' AND yes_price>=? ORDER BY yes_price DESC, id ASC LIMIT 1`);
  }
  place({ userId, marketId, action, outcome, price, qty, ioc = false, clientId = null }) {
    this.checkOrder({ action, outcome, price });
    if (!Number.isInteger(qty) || qty < 1 || qty > 100_000) fail('数量需为 1 到 100,000 的整数');
    return this.tx(() => {
      if (clientId) {
        const dup = this.q('SELECT * FROM orders WHERE user_id=? AND client_id=?').get(userId, clientId);
        if (dup) return { order: dup, trades: [], selfTrade: false };
      }
      this.checkTrader(userId, marketId);
      const dir = (action === 'buy') === (outcome === 'yes') ? 'bid' : 'ask';
      const yesPrice = outcome === 'yes' ? price : 100 - price;
      if (action === 'sell') this.move(userId, marketId, outcome, 0, qty);
      const id = Number(this.q(`INSERT INTO orders (client_id,user_id,market_id,action,outcome,price,dir,yes_price,qty,remaining,at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(clientId, userId, marketId, action, outcome, price, dir, yesPrice, qty, qty, this.now()).lastInsertRowid);
      if (action === 'buy') this.post('reserve', id, [[avail(userId), -price * qty], [held(userId), price * qty]]);

      const best = this.bestMaker(dir), taker = this.order(id); const trades = []; let selfTrade = false;
      while (taker.remaining > 0) {
        const maker = best.get(marketId, yesPrice);
        if (!maker) break;
        if (maker.user_id === userId) { selfTrade = true; break; }
        trades.push(this.fill(maker, taker));
      }
      if (taker.remaining > 0 && (ioc || selfTrade)) this.release(id);
      return { order: this.order(id), trades, selfTrade };
    });
  }
  // 市价单：买入按预算（分），卖出按份数，从最优价逐档成交，没成交的立即撤销。
  // price 是能接受的最差价格，防止提交时盘口突变。
  placeMarket({ userId, marketId, action, outcome, price, qty, budget, clientId = null }) {
    this.checkOrder({ action, outcome, price });
    const buy = action === 'buy';
    if (buy && (!Number.isInteger(budget) || budget < 1 || budget > 100_000_000)) fail('请输入要花费的积分');
    if (!buy && (!Number.isInteger(qty) || qty < 1 || qty > 100_000)) fail('数量需为 1 到 100,000 的整数');
    return this.tx(() => {
      if (clientId) {
        const dup = this.q('SELECT * FROM orders WHERE user_id=? AND client_id=?').get(userId, clientId);
        if (dup) return { order: dup, trades: [], selfTrade: false };
      }
      this.checkTrader(userId, marketId);
      if (buy && budget > this.balance(avail(userId))) fail('积分不足');
      if (!buy) this.move(userId, marketId, outcome, 0, qty);
      const dir = buy === (outcome === 'yes') ? 'bid' : 'ask', yesPrice = outcome === 'yes' ? price : 100 - price;
      const id = Number(this.q(`INSERT INTO orders (client_id,user_id,market_id,action,outcome,price,dir,yes_price,qty,remaining,at,type)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,'market')`).run(clientId, userId, marketId, action, outcome, price, dir, yesPrice, buy ? 1 : qty, buy ? 1 : qty, this.now()).lastInsertRowid);
      const best = this.bestMaker(dir), taker = this.order(id), trades = []; let filled = 0, cost = 0, selfTrade = false;
      while (buy || taker.remaining > 0) {
        const maker = best.get(marketId, yesPrice); if (!maker) break;
        const v = outcome === 'yes' ? maker.yes_price : 100 - maker.yes_price;
        if (buy) { taker.remaining = Math.min(Math.floor((budget - cost) / v), 100_000 - filled); if (!taker.remaining) break; }
        if (maker.user_id === userId) { selfTrade = true; break; }
        const n = Math.min(maker.remaining, taker.remaining);
        // 每次成交前按实际成交价冻结，花费不会超过预算。
        if (buy) { taker.price = v; this.post('reserve', id, [[avail(userId), -v * n], [held(userId), v * n]]); }
        trades.push(this.fill(maker, taker)); filled += n; cost += v * n;
      }
      if (!filled) fail(selfTrade ? '会与自己的挂单成交，请先撤单' : '这个价格范围内没有可以成交的挂单');
      const left = buy ? 0 : qty - filled;
      if (left) this.move(userId, marketId, outcome, 0, -left);
      this.q('UPDATE orders SET qty=?, remaining=?, status=?, cost=? WHERE id=?').run(buy ? filled : qty, left, left ? 'cancelled' : 'filled', cost, id);
      return { order: this.order(id), trades, selfTrade };
    });
  }
  order(id) { return this.q('SELECT * FROM orders WHERE id=?').get(Number(id) || 0) ?? fail('找不到这笔委托'); }

  fill(maker, taker) {
    const n = Math.min(maker.remaining, taker.remaining), P = maker.yes_price, m = maker.market_id;
    const entries = [];
    for (const o of [maker, taker]) {
      const v = o.outcome === 'yes' ? P : 100 - P;
      if (o.action === 'buy') {
        entries.push([held(o.user_id), -o.price * n], [escrow(m), v * n], [avail(o.user_id), (o.price - v) * n]);
        this.move(o.user_id, m, o.outcome, n, 0);
      } else {
        entries.push([escrow(m), -v * n], [avail(o.user_id), v * n]);
        this.move(o.user_id, m, o.outcome, -n, -n);
      }
      o.remaining -= n;
      this.q('UPDATE orders SET remaining=?, status=? WHERE id=?').run(o.remaining, o.remaining ? 'open' : 'filled', o.id);
    }
    const kind = maker.action !== taker.action ? 'transfer' : maker.action === 'buy' ? 'mint' : 'burn';
    const id = Number(this.q('INSERT INTO trades (market_id,yes_price,qty,maker_order,taker_order,kind,at) VALUES (?,?,?,?,?,?,?)')
      .run(m, P, n, maker.id, taker.id, kind, this.now()).lastInsertRowid);
    this.post('trade', id, entries);
    return { id, yesPrice: P, qty: n, kind };
  }

  release(id) {
    const o = this.order(id);
    if (o.status !== 'open') fail('这笔委托已经结束');
    if (o.action === 'buy') this.post('release', id, [[held(o.user_id), -o.price * o.remaining], [avail(o.user_id), o.price * o.remaining]]);
    else this.move(o.user_id, o.market_id, o.outcome, 0, -o.remaining);
    this.q(`UPDATE orders SET status='cancelled' WHERE id=?`).run(id);
  }
  cancel(userId, id) {
    this.tx(() => { if (this.order(id).user_id !== userId) fail('只能撤销自己的委托'); this.release(id); });
  }

  // ---- 停止交易与结算 ----
  close(marketId, aiProb = null) {
    this.tx(() => {
      if (this.market(marketId).status !== 'open') return;
      const mid = this.mid(marketId);
      for (const o of this.q(`SELECT id FROM orders WHERE market_id=? AND status='open'`).all(marketId)) this.release(o.id);
      this.q(`UPDATE markets SET status='closed', snap_market=?, snap_ai=? WHERE id=?`).run(mid, aiProb, marketId);
    });
  }
  exclusiveGroup(marketId) {
    const g = this.market(marketId).group_id; return !!g && !!this.group(g).exclusive;
  }
  // 整组录入：winner 是成立的选项 id，'none' 表示都不成立，'void' 表示全部作废。
  proposeGroup(adminId, groupId, winner, evidence, aiProb = () => null) {
    this.tx(() => {
      if (!this.group(groupId).exclusive) fail('这个事件的选项需要分别录入');
      const options = this.options(groupId);
      if (!['none', 'void'].includes(winner) && !options.some((o) => o.id === winner)) fail('请选择结果');
      for (const o of options) this.propose(adminId, o.id, winner === 'void' ? 'void' : o.id === winner ? 'yes' : 'no', evidence, aiProb(o.id), true);
    });
  }
  finalizeGroup(adminId, groupId) {
    this.tx(() => {
      if (!this.group(groupId).exclusive) fail('这个事件的选项需要分别结算');
      for (const o of this.options(groupId)) this.finalize(adminId, o.id, true);
    });
  }
  propose(adminId, marketId, result, evidence, aiProb = null, whole = false) {
    this.tx(() => {
      if (!whole && this.exclusiveGroup(marketId)) fail('这个事件只有一个选项成立，请整组录入结果');
      if (this.user(adminId).role !== 'admin') fail('只有管理员可以录入结果');
      if (!['yes', 'no', 'void'].includes(result)) fail('请选择结果');
      if (!evidence?.trim()) fail('请填写判定依据');
      if (this.market(marketId).status === 'settled') fail('这个事件已经结算');
      this.close(marketId, aiProb);
      this.q(`UPDATE appeals SET status='reviewed' WHERE market_id=? AND status='open'`).run(marketId);
      this.q(`UPDATE markets SET status='proposed', result=?, evidence=?, appeal_until=? WHERE id=?`)
        .run(result, evidence.trim(), this.now() + this.appealMs, marketId);
      this.q('INSERT INTO resolutions (market_id,result,evidence,by_user,at) VALUES (?,?,?,?,?)').run(marketId, result, evidence.trim(), adminId, this.now());
    });
  }
  // 申诉针对的结果。最多一个成立的事件整组算一个结果：成立的选项、都不成立或作废。
  outcome(m) {
    if (!this.exclusiveGroup(m.id)) return m.result;
    return this.q(`SELECT id FROM markets WHERE group_id=? AND result='yes'`).get(m.group_id)?.id ?? (m.result === 'void' ? 'void' : 'none');
  }
  // 'open' 是正在处理，'used' 是已经对目前这个结果申诉过，null 是还可以申诉。
  appealState(userId, marketId) {
    const m = this.market(marketId), group = this.exclusiveGroup(marketId) ? m.group_id : null;
    const mine = this.q('SELECT a.status,a.result FROM appeals a JOIN markets m ON m.id=a.market_id WHERE a.user_id=? AND (a.market_id=? OR m.group_id=?)').all(userId, marketId, group);
    return mine.some((a) => a.status === 'open') ? 'open' : mine.some((a) => a.result === this.outcome(m)) ? 'used' : null;
  }
  appeal(userId, marketId, reason) {
    this.tx(() => {
      const m = this.market(marketId);
      if (m.status !== 'proposed' || this.now() >= m.appeal_until) fail('现在不在申诉期内');
      if (!reason?.trim()) fail('请填写申诉理由');
      if (!this.q('SELECT 1 FROM positions WHERE user_id=? AND market_id=? AND qty>0').get(userId, marketId)) fail('只有持仓用户可以申诉');
      const state = this.appealState(userId, marketId);
      if (state === 'open') fail('你的申诉正在处理'); if (state === 'used') fail('你已经对这个结果申诉过一次，结果改变后才能再申诉');
      this.q('INSERT INTO appeals (market_id,user_id,reason,at,result) VALUES (?,?,?,?,?)').run(marketId, userId, reason.trim(), this.now(), this.outcome(m));
    });
  }
  finalize(adminId, marketId, whole = false) {
    this.tx(() => {
      if (!whole && this.exclusiveGroup(marketId)) fail('请整组结算');
      if (this.user(adminId).role !== 'admin') fail('只有管理员可以结算');
      const m = this.market(marketId);
      if (m.status !== 'proposed') fail('请先录入结果');
      if (this.now() < m.appeal_until) fail('申诉期还没结束');
      if (this.q(`SELECT 1 FROM appeals WHERE market_id=? AND status='open'`).get(marketId)) fail('还有未处理的申诉，请复核后重新录入结果');
      const entries = [];
      for (const p of this.q('SELECT * FROM positions WHERE market_id=? AND qty>0').all(marketId)) {
        // 作废时「是」「否」各退 0.50，保证托管积分刚好分完。
        const each = m.result === 'void' ? PAYOUT / 2 : p.outcome === m.result ? PAYOUT : 0;
        if (each) entries.push([avail(p.user_id), each * p.qty], [escrow(marketId), -each * p.qty]);
      }
      if (entries.length) this.post('settle', marketId, entries);
      if (this.balance(escrow(marketId)) !== 0) throw new Error('escrow not empty after settlement');
      this.q(`UPDATE markets SET status='settled', settled_at=? WHERE id=?`).run(this.now(), marketId);
    });
  }

  // ---- 查询 ----
  book(marketId, levels = 8) {
    const side = (dir, sort) => this.q(`SELECT yes_price price, SUM(remaining) qty FROM orders
      WHERE market_id=? AND status='open' AND dir='${dir}' GROUP BY yes_price ORDER BY yes_price ${sort} LIMIT ?`).all(marketId, levels);
    return { bids: side('bid', 'DESC'), asks: side('ask', 'ASC') };
  }
  mid(marketId) {
    const { bids: [b], asks: [a] } = this.book(marketId, 1);
    if (a && b) return (a.price + b.price) / 2;
    return this.q('SELECT yes_price p FROM trades WHERE market_id=? ORDER BY id DESC LIMIT 1').get(marketId)?.p ?? null;
  }
  // 走势图数据：记录盘口中间价，价格没变就不重复记。
  samplePrices() {
    this.tx(() => {
      for (const m of this.q(`SELECT id FROM markets WHERE status='open'`).all()) {
        const p = this.mid(m.id), last = this.q('SELECT price FROM prices WHERE market_id=? ORDER BY at DESC LIMIT 1').get(m.id)?.price;
        if (p != null && p !== last) this.q('INSERT OR REPLACE INTO prices VALUES (?,?,?)').run(m.id, this.now(), p);
      }
    });
  }
  // 从 since 开始的走势，开头补上当时的价格；还在交易的事件补一个当前点。
  history(marketId, since = 0) {
    const m = this.market(marketId), before = this.q('SELECT price FROM prices WHERE market_id=? AND at<? ORDER BY at DESC LIMIT 1').get(marketId, since);
    const rows = this.q('SELECT at,price FROM prices WHERE market_id=? AND at>=? ORDER BY at').all(marketId, since).map((r) => [r.at, r.price]);
    if (before) rows.unshift([since, before.price]);
    const mid = m.status === 'open' ? this.mid(marketId) : null;
    if (mid != null) rows.push([this.now(), mid]);
    return rows;
  }
  // 收益 = 可用 + 冻结 + 持仓按现价估值 − 免费发放的积分。传 userId 时只算这一个人。
  profits(userId = null) {
    const own = userId ? [`user:${userId}:available`, `user:${userId}:reserved`] : [], ids = userId ? 'IN (?,?)' : `LIKE 'user:%'`;
    const map = new Map(), mids = new Map(), row = (id) => map.get(id) ?? map.set(id, { profit: 0, value: 0 }).get(id);
    for (const r of this.q(`SELECT id,balance FROM accounts WHERE id ${ids}`).all(...own)) row(r.id.slice(5, r.id.lastIndexOf(':'))).profit += r.balance;
    for (const r of this.q(`SELECT account,SUM(delta) s FROM ledger WHERE kind='grant' AND account ${ids} GROUP BY account`).all(...own)) row(r.account.slice(5, r.account.lastIndexOf(':'))).profit -= r.s;
    for (const p of this.q(`SELECT p.user_id,p.market_id,p.outcome,p.qty,m.status,m.snap_market FROM positions p JOIN markets m ON m.id=p.market_id WHERE p.qty>0 AND m.status<>'settled'${userId ? ' AND p.user_id=?' : ''}`).all(...(userId ? [userId] : []))) {
      if (!mids.has(p.market_id)) mids.set(p.market_id, (p.status === 'open' ? null : p.snap_market) ?? this.mid(p.market_id) ?? 50);
      const yes = mids.get(p.market_id), v = (p.outcome === 'yes' ? yes : 100 - yes) * p.qty, r = row(p.user_id); r.profit += v; r.value += v;
    }
    return map;
  }
  // 全量核对：返回问题列表，空数组表示账目一致。
  audit() {
    const bad = [];
    if ((this.q('SELECT SUM(balance) s FROM accounts').get().s ?? 0) !== 0) bad.push('账户合计不为 0');
    for (const r of this.q(`SELECT a.id FROM accounts a LEFT JOIN (SELECT account, SUM(delta) s FROM ledger GROUP BY account) l
      ON l.account=a.id WHERE a.balance<>COALESCE(l.s,0)`).all()) bad.push(`${r.id} 余额与流水不符`);
    for (const m of this.q(`SELECT id,status FROM markets`).all()) {
      const n = (o) => this.q('SELECT COALESCE(SUM(qty),0) s FROM positions WHERE market_id=? AND outcome=?').get(m.id, o).s;
      if (n('yes') !== n('no')) bad.push(`${m.id} 的「是」「否」份额不等`);
      if (this.balance(escrow(m.id)) !== (m.status === 'settled' ? 0 : n('yes') * PAYOUT)) bad.push(`${m.id} 托管积分不符`);
    }
    for (const u of this.q('SELECT id FROM users').all()) {
      const s = this.q(`SELECT COALESCE(SUM(price*remaining),0) s FROM orders WHERE user_id=? AND status='open' AND action='buy'`).get(u.id).s;
      if (this.balance(held(u.id)) !== s) bad.push(`${u.id} 冻结积分不符`);
    }
    for (const p of this.q(`SELECT p.* FROM positions p WHERE p.reserved <> (SELECT COALESCE(SUM(remaining),0) FROM orders o
      WHERE o.user_id=p.user_id AND o.market_id=p.market_id AND o.outcome=p.outcome AND o.action='sell' AND o.status='open')`).all()) bad.push(`${p.user_id} 冻结份额不符`);
    return bad;
  }
}
