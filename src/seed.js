import { EVENTS, GROUPS } from './seed-data.js';
import { findCandidates, sources } from './sources.js';
import { RuleError } from './engine.js';

export function seed(engine) {
  engine.tx(() => {
    if (engine.q(`SELECT 1 FROM users WHERE id='bot'`).get()) return;
    engine.addUser('bot', '演示做市账号', 'bot', 100_000_000);
    for (const s of sources) engine.q('INSERT INTO source_switches VALUES (?,?)').run(s.id, s.locked ? 0 : 1);
    for (const e of EVENTS) engine.addMarket(e);
    findCandidates(engine);
    engine.q(`UPDATE matches SET status='approved' WHERE listing_id='mock-kalshi:fed-2027-03'`).run();
    for (const e of EVENTS) if (e.polymarket) engine.q(`INSERT INTO matches VALUES (?,'polymarket',?,1,'approved')`).run(e.id, `polymarket:${e.polymarket}`);
    engine.q(`INSERT INTO source_switches VALUES ('polymarket-link',1)`).run();
  });
  // 后来新增的多选项事件：旧数据库也会补上，已过截止时间的跳过。
  for (const g of GROUPS) {
    if (g.closesAt <= engine.now() || engine.q('SELECT 1 FROM groups WHERE id=?').get(g.id)) continue;
    engine.tx(() => {
      engine.addGroup({ ...g, options: g.options.map((o) => ({ id: `${g.id}-${o.key}`, label: o.label, anchor: o.anchor })) });
      for (const o of g.options) engine.q(`INSERT INTO matches VALUES (?,'polymarket',?,1,'approved')`).run(`${g.id}-${o.key}`, `polymarket:${o.polymarket}`);
    });
  }
}

// 演示做市账号：在参考价两侧各挂三档，只买「是」和「否」。用户在前端能看到它的存在。
export function quoteBot(engine) {
  for (const m of engine.q(`SELECT * FROM markets WHERE status='open' AND anchor IS NOT NULL AND closes_at>?`).all(engine.now())) {
    const mine = engine.q(`SELECT id,remaining,qty FROM orders WHERE user_id='bot' AND market_id=? AND status='open'`).all(m.id);
    const levels = [1, 2, 3].reduce((n, i) => n + (m.anchor - i >= 1) + (m.anchor + i <= 99), 0);
    if (mine.length === levels && mine.every((o) => o.remaining === o.qty)) continue;
    try { engine.tx(() => {
      for (const o of mine) engine.release(o.id);
      for (let i = 1; i <= 3; i++) {
        const bid = m.anchor - i, ask = m.anchor + i;
        if (bid >= 1) engine.place({ userId: 'bot', marketId: m.id, action: 'buy', outcome: 'yes', price: bid, qty: i * 200 });
        if (ask <= 99) engine.place({ userId: 'bot', marketId: m.id, action: 'buy', outcome: 'no', price: 100 - ask, qty: i * 200 });
      }
    }); } catch (e) { if (!(e instanceof RuleError)) throw e; console.error(`做市账号无法在 ${m.id} 挂单：${e.message}`); }
  }
}
