import { EVENTS } from './seed-data.js';
import { findCandidates, sources } from './sources.js';

export function seed(engine) {
  engine.tx(() => {
    if (engine.q('SELECT 1 FROM users LIMIT 1').get()) return;
    engine.addUser('ming', '小明');
    engine.addUser('hong', '小红');
    engine.addUser('admin', '管理员', 'admin', 0);
    engine.addUser('bot', '演示做市账号', 'bot', 100_000_000);
    for (const s of sources) engine.q('INSERT INTO source_switches VALUES (?,?)').run(s.id, s.locked ? 0 : 1);
    for (const e of EVENTS) engine.addMarket(e);
    findCandidates(engine);
    engine.q(`UPDATE matches SET status='approved' WHERE listing_id='mock-kalshi:fed-2027-03'`).run();
    for (const e of EVENTS) if (e.polymarket) engine.q(`INSERT INTO matches VALUES (?,'polymarket',?,1,'approved')`).run(e.id, `polymarket:${e.polymarket}`);
    engine.q(`INSERT INTO source_switches VALUES ('polymarket-link',1)`).run();
  });
}

// 演示做市账号：在参考价两侧各挂三档，只买「是」和「否」。用户在前端能看到它的存在。
export function quoteBot(engine) {
  for (const m of engine.q(`SELECT * FROM markets WHERE status='open' AND anchor IS NOT NULL AND closes_at>?`).all(engine.now())) {
    const mine = engine.q(`SELECT id,remaining,qty FROM orders WHERE user_id='bot' AND market_id=? AND status='open'`).all(m.id);
    if (mine.length === 6 && mine.every((o) => o.remaining === o.qty)) continue;
    engine.tx(() => {
      for (const o of mine) engine.release(o.id);
      for (let i = 1; i <= 3; i++) {
        const bid = m.anchor - i, ask = m.anchor + i;
        if (bid >= 1) engine.place({ userId: 'bot', marketId: m.id, action: 'buy', outcome: 'yes', price: bid, qty: i * 200 });
        if (ask <= 99) engine.place({ userId: 'bot', marketId: m.id, action: 'buy', outcome: 'no', price: 100 - ask, qty: i * 200 });
      }
    });
  }
}
