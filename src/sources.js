// 行情来源适配器。每个来源实现 listings()，返回统一格式：
// { id, title, rules, closesAt, bid, ask }，bid/ask 是「是」的买卖价（分）。
// Polymarket 走官方公开接口。Kalshi 真实行情在取得书面授权前保持 locked，没有联网代码。
import { EVENTS } from './seed-data.js';
import { PolymarketSource } from './polymarket.js';

const clamp = (x) => Math.max(2, Math.min(97, x));

class MockSource {
  constructor(id, name, key) {
    Object.assign(this, { id, name, mock: true, locked: false });
    this.items = EVENTS.filter((e) => e[key]).map((e) => ({ id: `${id}:${e.id}`, closesAt: e.closesAt, base: e[key].mid, mid: e[key].mid, title: e[key].title, rules: e[key].rules }));
  }
  tick() { for (const i of this.items) if (Math.random() < 0.3) i.mid = Math.max(i.base - 3, Math.min(i.base + 3, i.mid + (Math.random() < 0.5 ? -1 : 1))); }
  listing(id) { return this.listings().find((l) => l.id === id); }
  listings() { return this.items.map(({ base, mid, ...i }) => ({ ...i, bid: clamp(mid), ask: clamp(mid) + 1 })); }
}
class LockedSource {
  constructor(id, name, why) { Object.assign(this, { id, name, why, mock: false, locked: true }); }
  tick() {}
  listing() {}
  listings() { return []; }
}
export const polymarket = new PolymarketSource();
export const sources = [
  polymarket,
  new MockSource('mock-kalshi', 'Kalshi（模拟）', 'kalshi'),
  new LockedSource('kalshi', 'Kalshi 真实行情', '待取得数据许可'),
];

// 同事件候选：按双字片段的重合度打分，只负责筛选，是否合并由人工确认。
const grams = (s) => {
  const t = s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''); const g = new Set();
  for (let i = 0; i < t.length - 1; i++) g.add(t.slice(i, i + 2));
  return g;
};
export function similarity(a, b) {
  const x = grams(a), y = grams(b); if (!x.size || !y.size) return 0;
  let n = 0; for (const g of x) if (y.has(g)) n++;
  return (2 * n) / (x.size + y.size);
}
export function findCandidates(engine) {
  const markets = engine.q(`SELECT id,title FROM markets WHERE status='open' AND group_id IS NULL`).all();
  for (const s of sources.filter((x) => x.mock)) for (const l of s.listings()) for (const m of markets) {
    const score = similarity(m.title, l.title);
    if (score >= 0.45) engine.q('INSERT OR IGNORE INTO matches (market_id,source,listing_id,score) VALUES (?,?,?,?)').run(m.id, s.id, l.id, score);
  }
}
