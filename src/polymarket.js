// Polymarket 官方公开接口（只读，不需要密钥）。只在内存里短时缓存，不落库、不抓网页。
const GAMMA = 'https://gamma-api.polymarket.com', CLOB = 'https://clob.polymarket.com';
const STALE_MS = 5 * 60_000;
const parse = (s) => { try { const v = JSON.parse(s); return Array.isArray(v) ? v : []; } catch { return []; } };
const cents = (v) => (typeof v === 'number' && v >= 0 && v <= 1 ? Math.round(v * 1000) / 10 : null);
const slugOk = (s) => typeof s === 'string' && /^[\w.-]+$/.test(s);

export function normalizeMarket(m, event) {
  const outcomes = parse(m.outcomes), tokens = parse(m.clobTokenIds), bid = cents(m.bestBid), ask = cents(m.bestAsk);
  const slug = event?.slug ?? m.events?.[0]?.slug, closesAt = Date.parse(m.endDate);
  if (!m.active || m.closed || !m.acceptingOrders || outcomes.length !== 2 || bid == null || ask == null || ask <= 0 || !slugOk(slug)) return null;
  return { id: `polymarket:${m.id}`, title: m.question, label: m.groupItemTitle || m.question, outcomes, tokens, bid, ask, rules: m.description ?? '',
    closesAt: Number.isFinite(closesAt) ? closesAt : null, volume24h: Number(m.volume24hr) || 0, url: `https://polymarket.com/event/${slug}` };
}
export function normalizeEvent(e) {
  if (!slugOk(e.slug)) return null;
  const markets = (e.markets ?? []).map((m) => normalizeMarket(m, e)).filter(Boolean).sort((a, b) => b.bid + b.ask - a.bid - a.ask);
  if (!markets.length) return null;
  return { slug: e.slug, title: e.title, volume24h: Number(e.volume24hr) || 0, closesAt: Date.parse(e.endDate) || Infinity, url: `https://polymarket.com/event/${e.slug}`, markets };
}

export class PolymarketSource {
  constructor(fetcher = fetch, now = Date.now) {
    Object.assign(this, { id: 'polymarket', name: 'Polymarket', mock: false, locked: false, get: fetcher, now, events: [], items: new Map(), books: new Map(), updatedAt: null, error: null });
  }
  tick() {}
  async json(url) {
    const r = await this.get(url, { signal: AbortSignal.timeout(15_000), headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json();
  }
  put(l) { this.items.set(l.id, { ...l, seenAt: this.now() }); }
  async refresh() {
    try {
      const j = await this.json(`${GAMMA}/events/keyset?limit=60&active=true&closed=false&order=volume24hr&ascending=false`);
      this.events = (j.events ?? []).map(normalizeEvent).filter((e) => e && !(e.closesAt < this.now()));
      for (const e of this.events) for (const m of e.markets) this.put(m);
      for (const [k, v] of this.items) if (this.now() - v.seenAt > STALE_MS) this.items.delete(k);
      this.updatedAt = this.now(); this.error = null;
    } catch (e) { this.error = e.message; }
  }
  // 已合并到本站事件的行情单独高频刷新，不受热门榜影响。
  async refreshPinned(ids) {
    const raw = ids.map((i) => i.split(':')[1]).filter((i) => /^\d+$/.test(i)); if (!raw.length) return;
    try {
      const list = await this.json(`${GAMMA}/markets?${raw.map((i) => `id=${i}`).join('&')}`);
      for (const m of list) { const l = normalizeMarket(m); if (l) this.put(l); else this.items.delete(`polymarket:${m.id}`); }
    } catch (e) { this.error = e.message; }
  }
  listing(id) { const l = this.items.get(id); return l && this.now() - l.seenAt < STALE_MS ? l : undefined; }
  listings() { return [...this.items.values()].filter((l) => this.now() - l.seenAt < STALE_MS); }
  async book(id) {
    const l = this.listing(id), token = l?.tokens[0]; if (!/^\d+$/.test(token ?? '')) return null;
    const hit = this.books.get(id); if (hit && this.now() - hit.at < 4000) return hit.book;
    const b = await this.json(`${CLOB}/book?token_id=${token}`);
    const side = (rows, dir) => (rows ?? []).map((x) => ({ price: cents(Number(x.price)), qty: Math.round(Number(x.size)) })).sort((x, y) => dir * (x.price - y.price)).slice(0, 6);
    const book = { bids: side(b.bids, -1), asks: side(b.asks, 1) };
    if (this.books.size > 200) this.books.clear();
    this.books.set(id, { at: this.now(), book }); return book;
  }
}
