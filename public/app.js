const $ = (s, el = document) => el.querySelector(s);
const main = $('#main');
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const pts = (c) => (c / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (v) => (v == null ? '—' : `${Math.round(v * 10) / 10}%`);
const px = (c) => (c == null ? '—' : (c / 100).toFixed(Number.isInteger(Math.round(c * 10) / 10) ? 2 : 3));
const time = (t) => new Date(t).toLocaleString('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const OUT = { yes: '是', no: '否', void: '作废' };
const ACT = { buy: '买入', sell: '卖出' };
const STATUS = { open: '交易中', closed: '已截止，等待结果', proposed: '结果公示中', settled: '已结算' };
const LINK = { off: '跳转功能暂时关闭。', region: 'Polymarket 不对你所在的地区开放，或无法确认你的地区，所以不提供跳转。' };
const yn = (o) => `<span class="${o}">「${OUT[o]}」</span>`;

async function api(path, data) {
  const r = await fetch(`/api/${path}`, data ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : {});
  const j = await r.json().catch(() => ({ error: '服务器暂时没有响应' })); if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status }); return j;
}
let toastTimer;
function toast(m) { const t = $('#toast'); t.textContent = m; t.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 4500); }
// 页面内对话框：有 label 时返回输入内容，没有时返回 true；取消返回 null。
function ask({ title, note = '', label, max = 500, ok }) {
  return new Promise((done) => {
    const d = document.createElement('dialog');
    d.innerHTML = `<form class="stack"><h2>${esc(title)}</h2>${note ? `<p class="mute">${esc(note)}</p>` : ''}${label ? `<label class="field">${esc(label)}<input name="v" required maxlength="${max}" autocomplete="off"></label>` : ''}<div class="actions"><button class="btn primary">${esc(ok)}</button><button class="btn" type="button">取消</button></div></form>`;
    let out = null;
    $('form', d).onsubmit = (e) => { e.preventDefault(); out = label ? e.target.elements.v.value.trim() || null : true; d.close(); };
    $('[type=button]', d).onclick = () => d.close();
    d.onclose = () => { d.remove(); done(out); };
    document.body.append(d); d.showModal();
  });
}
// 内容没变就不重绘，避免轮询打断焦点。
const painted = new WeakMap();
function paint(el, html) { if (el && painted.get(el) !== html) { painted.set(el, html); el.innerHTML = html; } }

// ---- 概率刻度 ----
const W = 320, X = (p) => 10 + (p / 100) * (W - 20);
function mark(kind, x, y) {
  if (kind === 'loka') return `<path class="m-loka" d="M${x} ${y - 8}l8 8l-8 8l-8-8z"/>`;
  if (kind === 'own') return `<circle class="m-own" cx="${x}" cy="${y}" r="4"/>`;
  if (String(kind).includes('kalshi')) return `<rect class="m-ext" x="${x - 8}" y="${y - 8}" width="16" height="16"/>`;
  return `<circle class="m-ext" cx="${x}" cy="${y}" r="7"/>`;
}
const points = (m) => [...m.quotes.map((q) => ({ kind: q.source, name: q.name, p: (q.bid + q.ask) / 2 })),
  ...(m.own.mid == null ? [] : [{ kind: 'own', name: '本站', p: m.own.mid }]), ...(m.loka ? [{ kind: 'loka', name: 'LokaWorld', p: m.loka.probability }] : [])];
function ruler(ps, labels = true) {
  const y = labels ? 16 : 11, h = labels ? 44 : 22;
  return `<svg class="ruler" viewBox="0 0 ${W} ${h}" role="img" aria-label="${esc(ps.map((p) => `${p.name} ${pct(p.p)}`).join('，') || '暂无概率')}">
    <line class="axis" x1="10" x2="${W - 10}" y1="${y}" y2="${y}"/>${[0, 50, 100].map((v) => `<line class="axis" x1="${X(v)}" x2="${X(v)}" y1="${y - 4}" y2="${y + 4}"/>${labels ? `<text x="${X(v)}" y="42" text-anchor="${v === 0 ? 'start' : v === 100 ? 'end' : 'middle'}">${v}%</text>` : ''}`).join('')}
    ${ps.map((p) => mark(p.kind, X(p.p), y)).join('')}</svg>`;
}
const key = (k, n) => `<span><svg viewBox="0 0 18 18" aria-hidden="true">${mark(k, 9, 9)}</svg>${n}</span>`;

// ---- 公共部分 ----
let state = null;
function chrome(me) {
  $('#balance').textContent = me ? (me.role === 'admin' ? '裁决账号，不参与交易' : `可用 ${pts(me.available)} 积分`) : '';
  $('#nav-admin').hidden = me?.role !== 'admin';
  paint($('#who'), me ? `<a href="#/me">${esc(me.name)}</a><button class="btn" type="button" id="logout">退出</button>` : `<a class="btn" href="#/login">登录</a>${state?.signup.open ? '<a class="btn primary" href="#/register">注册</a>' : ''}`);
}
async function loadState() { state = await api('state'); chrome(state.me); }
$('#who').addEventListener('click', async (e) => {
  if (e.target.id !== 'logout') return;
  try { await api('logout', {}); await loadState(); location.hash = '#/'; open(); } catch (x) { toast(x.message); }
});

// ---- 登录、注册、改密码 ----
let back = '#/';
const field = (label, attrs, note = '') => `<label class="field">${label}<input ${attrs} required>${note ? `<span class="small mute">${note}</span>` : ''}</label>`;
// 提交后把错误写在表单里，成功才跳转。
function onSubmit(f, fn) {
  f.onsubmit = async (e) => {
    e.preventDefault(); const b = $('button', f), err = $('.error', f); b.disabled = true; err.textContent = '';
    try { await fn(Object.fromEntries(new FormData(f))); } catch (x) { err.textContent = x.message; } finally { b.disabled = false; }
  };
}
function authPage(kind) {
  const reg = kind === 'register';
  if (state.me) { location.hash = back; return async () => {}; }
  if (reg && !state.signup.open) { main.innerHTML = '<h1>注册</h1><p class="empty">目前没有开放注册。</p>'; return async () => {}; }
  main.innerHTML = `<form class="panel stack auth"><h1>${reg ? '注册' : '登录'}</h1>${field('用户名', `name="name" maxlength="20" autocomplete="username"`, reg ? '2 到 20 个字，会显示在你的申诉里' : '')}
    ${field('密码', `name="password" type="password" maxlength="128" autocomplete="${reg ? 'new-password' : 'current-password'}"${reg ? ' minlength="10"' : ''}`, reg ? '至少 10 个字符' : '')}
    ${reg ? field('再输入一次密码', 'name="again" type="password" maxlength="128" autocomplete="new-password"') : ''}${reg && state.signup.invite ? field('邀请码', 'name="invite" maxlength="100" autocomplete="off"') : ''}
    <p class="error" role="alert"></p><button class="btn primary wide">${reg ? '注册' : '登录'}</button>
    <p class="small mute">${reg ? '注册后获得 1,000 积分，没有现金价值。已有账号？<a href="#/login">去登录</a>' : `忘记密码请联系管理员重置。${state.signup.open ? '还没有账号？<a href="#/register">去注册</a>' : ''}`}</p></form>`;
  onSubmit($('form'), async (v) => {
    if (reg && v.password !== v.again) throw new Error('两次输入的密码不一致');
    await api(reg ? 'register' : 'login', v); await loadState(); location.hash = back; back = '#/';
  });
  $('input', main).focus(); return async () => {};
}
const passwordForm = `<form class="panel stack auth" id="pw">${field('当前密码', 'name="current" type="password" maxlength="128" autocomplete="current-password"')}${field('新密码', 'name="next" type="password" minlength="10" maxlength="128" autocomplete="new-password"', '至少 10 个字符')}${field('再输入一次新密码', 'name="again" type="password" maxlength="128" autocomplete="new-password"')}<p class="error" role="alert"></p><button class="btn primary">修改密码</button></form>`;
function bindPassword(done) {
  onSubmit($('#pw'), async (v) => { if (v.next !== v.again) throw new Error('两次输入的新密码不一致'); await api('password', v); $('#pw').reset(); await loadState(); toast('密码已修改，其他设备已退出登录'); done?.(); });
}
function mustChangePage() {
  main.innerHTML = `<h1>请设置新密码</h1><p class="mute section">管理员给你的是临时密码，设置新密码后才能继续使用。</p><div class="section">${passwordForm}</div>`;
  bindPassword(open); return async () => {};
}

// ---- 事件列表 ----
function listPage() {
  main.innerHTML = `<h1>本站事件</h1><div class="legend">${key('loka', 'LokaWorld')}${key('own', '本站盘口')}${key('polymarket', 'Polymarket')}${key('mock-kalshi', 'Kalshi（模拟）')}<span>右侧数字：AI 与本站相差的百分点</span></div><ul class="list" id="list"></ul>
    <section class="section"><div class="bar"><h2>Polymarket 热门</h2><label class="search">搜索 <input id="find" type="search" autocomplete="off"></label></div><p class="small mute" id="live-note"></p><ul class="list" id="live"></ul></section><section class="section" id="acc"></section>`;
  let live = null;
  const drawLive = () => {
    if (!live || !$('#live')) return; const k = $('#find').value.trim().toLowerCase(), rows = live.events.filter((e) => e.title.toLowerCase().includes(k));
    $('#live-note').textContent = !live.on ? '行情来源已在后台关闭。' : live.updatedAt ? `按 24 小时成交额排序，更新于 ${new Date(live.updatedAt).toLocaleTimeString('zh-CN')}${live.error ? '。最近一次更新失败，正在重试' : ''}` : live.error ? '暂时连不上 Polymarket，正在重试。' : '正在读取行情…';
    $('#live').hidden = !rows.length && !k;
    paint($('#live'), rows.map((e) => `<li><a class="row live" href="#/p/${esc(e.slug)}"><div><h3>${esc(e.title)}</h3><span class="small mute">24 小时成交 ${usd(e.volume24h)}${e.count > 1 ? ` · ${e.count} 个选项` : ''}</span></div><ul class="top">${e.top.map((t) => `<li><span>${esc(t.label)}</span><b>${pct(t.mid)}</b></li>`).join('')}</ul></a></li>`).join('') || '<li class="none">没有匹配的事件。榜单标题是英文，试试英文关键词。</li>');
  };
  $('#find').addEventListener('input', drawLive);
  return async () => {
    await Promise.all([loadState(), api('live').then((x) => { live = x; })]); if (!$('#list')) return; drawLive();
    paint($('#list'), state.markets.map((m) => {
      const gap = m.loka && m.own.mid != null ? Math.round(m.loka.probability - m.own.mid) : null;
      return `<li><a class="row" href="#/m/${esc(m.id)}"><div><h3>${esc(m.title)}</h3><span class="small mute">${esc(m.category)} · ${m.status === 'open' ? `${time(m.closesAt)} 截止` : STATUS[m.status]}${m.status === 'settled' ? `：${OUT[m.result]}` : ''} · 本站成交 ${m.volume.toLocaleString()} 份</span></div>
      ${ruler(points(m))}<div class="gap">${m.status !== 'open' ? '' : gap == null ? 'AI 未推演' : gap === 0 ? '<b>0</b>AI 与本站一致' : `<b>${gap > 0 ? '+' : '−'}${Math.abs(gap)}</b>AI ${gap > 0 ? '高于' : '低于'}本站`}</div></a></li>`; }).join(''));
    const a = state.accuracy;
    paint($('#acc'), `<h2>LokaWorld 准确率</h2>${a.rows.length ? `<p class="mute small">误差越小越准，0 为完全准确，0.25 相当于每次都猜 50%。目前只有 ${a.rows.length} 个已结算事件，样本少时不能说明准确率。</p>
      <div class="scroll"><table><thead><tr><th>已结算事件</th><th>结果</th><th class="num">LokaWorld</th><th class="num">本站截止价</th></tr></thead><tbody>${a.rows.map((r) => `<tr><td>${esc(r.title)}</td><td>${OUT[r.result]}</td><td class="num">${pct(r.snap_ai)}</td><td class="num">${pct(r.snap_market)}</td></tr>`).join('')}<tr><td><b>平均平方误差</b></td><td></td><td class="num"><b>${a.loka.toFixed(3)}</b></td><td class="num"><b>${a.market.toFixed(3)}</b></td></tr></tbody></table></div>`
      : '<p class="empty">事件结算后，这里会对比 LokaWorld 和市场价格谁更接近真实结果。</p>'}`);
  };
}

// ---- 事件详情 ----
function marketPage(id) {
  let d, venue = 'own', ext = null, side = 'yes', touched = false, clientId = crypto.randomUUID();
  main.innerHTML = `<div id="head" class="stack"></div><div class="detail"><div>
    <div id="status"></div><section id="cmp"></section><section class="section" id="loka"></section>
    <section class="section"><h2 id="book-title">订单簿</h2><div class="book" id="book"></div></section>
    <section class="section" id="mine"></section><section class="section" id="trades"></section><section class="section" id="rules"></section></div>
    <aside class="side"><div class="venues" id="venues"></div><div class="panel stack" id="jump" hidden></div><form class="panel stack" id="ticket" novalidate><h2>在本站下单</h2>
      <div class="seg" role="radiogroup" aria-label="方向"><label><input type="radio" name="action" value="buy" checked><span>买入</span></label><label><input type="radio" name="action" value="sell"><span>卖出</span></label></div>
      <div class="seg" role="radiogroup" aria-label="结果"><label><input type="radio" name="outcome" value="yes" checked><span>是</span></label><label><input type="radio" name="outcome" value="no"><span>否</span></label></div>
      <div class="pair"><label class="field">每份价格<input name="price" type="number" min="0.01" max="0.99" step="0.01" inputmode="decimal" required></label><label class="field">份数<input name="qty" type="number" min="1" max="100000" step="1" value="100" inputmode="numeric" required></label></div>
      <label class="check"><input type="checkbox" name="ioc">没成交的部分自动撤销</label>
      <dl id="preview"></dl><button class="btn primary wide" id="submit"></button><p class="small mute">猜中每份兑 1 积分，猜错为 0。</p></form></aside></div>`;
  const f = $('#ticket');
  const read = () => ({ action: f.elements.action.value, outcome: f.elements.outcome.value, price: Math.round(Number(f.price.value) * 100), qty: Number(f.qty.value), ioc: f.ioc.checked });
  const flip = (l) => l.map((x) => ({ price: 100 - x.price, qty: x.qty }));
  const pm = () => d?.quotes.find((q) => q.source === 'polymarket');
  const book = () => { const b = venue === 'own' ? d.book : ext ?? { bids: [], asks: [] }; return side === 'yes' ? b : { bids: flip(b.asks), asks: flip(b.bids) }; };
  function suggest() { if (touched || !d) return; const b = book(), v = read(); const p = v.action === 'buy' ? b.asks[0]?.price ?? b.bids[0]?.price : b.bids[0]?.price ?? b.asks[0]?.price; f.price.value = ((p ?? 50) / 100).toFixed(2); }
  function preview() {
    if (!d) return; const v = read(), ok = v.price >= 1 && v.price <= 99 && Number.isInteger(v.qty) && v.qty > 0, total = v.price * v.qty;
    const held = d.positions.find((p) => p.outcome === v.outcome), free = held ? held.qty - held.reserved : 0, open = d.status === 'open';
    paint($('#preview'), (v.action === 'buy' ? [['最多花费', ok ? pts(total) : '—'], ['猜中可得', ok ? pts(v.qty * 100) : '—'], ['可用积分', d.me ? pts(d.me.available) : '—']] : [['至少收回', ok ? pts(total) : '—'], [`可卖「${OUT[v.outcome]}」`, `${free} 份`]]).map(([a, b]) => `<div><dt>${a}</dt><dd>${b}</dd></div>`).join(''));
    const b = $('#submit'); b.textContent = !open ? '已停止交易' : !d.me ? '登录后下单' : d.me.role === 'admin' ? '管理员不能交易' : `${ACT[v.action]} ${ok ? v.qty : ''} 份「${OUT[v.outcome]}」`;
    b.disabled = !open || (!!d.me && (d.me.role === 'admin' || !ok));
  }
  function drawBook() {
    const b = book(), max = Math.max(1, ...b.bids.map((x) => x.qty), ...b.asks.map((x) => x.qty));
    $('#book-title').textContent = `「${OUT[side]}」的订单簿：${venue === 'own' ? '本站' : 'Polymarket'}`;
    const own = venue === 'own', cell = (x) => `<svg aria-hidden="true"><rect width="${(x.qty / max) * 100}%" height="100%"/></svg><span><b>${px(x.price)}</b></span><span>${x.qty.toLocaleString()} 份</span>`;
    const col = (l, c, t) => `<div class="${c}"><p class="small mute">${t}</p>${l.map((x) => (own ? `<button type="button" class="lvl" data-price="${x.price}" aria-label="使用价格 ${pts(x.price)}">${cell(x)}</button>` : `<div class="lvl">${cell(x)}</div>`)).join('') || `<p class="empty">${own || ext ? '暂无挂单' : '正在读取…'}</p>`}</div>`;
    paint($('#book'), col(b.bids, 'bid', '买单') + col(b.asks, 'ask', '卖单'));
  }
  function drawVenue() {
    const q = pm(); if (!q && venue !== 'own') { venue = 'own'; suggest(); }
    paint($('#venues'), q ? `<div class="seg" role="radiogroup" aria-label="选择订单簿"><label><input type="radio" name="venue" value="own"${venue === 'own' ? ' checked' : ''}><span>本站积分</span></label><label><input type="radio" name="venue" value="polymarket"${venue === 'polymarket' ? ' checked' : ''}><span>Polymarket</span></label></div>` : '');
    f.hidden = venue !== 'own'; $('#jump').hidden = venue === 'own';
    if (q) paint($('#jump'), `<h2>去 Polymarket 下单</h2><dl><div><dt>买「是」</dt><dd>${px(q.ask)} 美元</dd></div><div><dt>买「否」</dt><dd>${px(100 - q.bid)} 美元</dd></div></dl>
      ${q.url ? `<a class="btn primary wide" href="${esc(q.url)}" target="_blank" rel="noopener noreferrer nofollow">打开 Polymarket</a>` : `<p>${LINK[q.link]}</p>`}<p class="small mute">Polymarket 使用真实资金，交易和账户都在对方平台完成。新加坡、美国、英国、台湾等地不能开新仓，请先确认你所在地允许使用。</p>`);
  }
  async function loadExt() { const q = pm(); if (venue !== 'polymarket' || !q) return; ext = (await api(`live/book?id=${encodeURIComponent(q.listingId)}`)).book; }
  $('#venues').addEventListener('change', async (e) => { venue = e.target.value; ext = null; drawVenue(); drawBook(); try { await loadExt(); drawBook(); } catch (x) { toast(x.message); } });
  f.addEventListener('input', (e) => { clientId = crypto.randomUUID(); if (e.target.name === 'price') touched = true; if (['action', 'outcome'].includes(e.target.name)) { touched = false; side = read().outcome; drawBook(); suggest(); } preview(); });
  $('#book').addEventListener('click', (e) => { const b = e.target.closest('[data-price]'); if (b) { f.price.value = pts(+b.dataset.price); touched = true; clientId = crypto.randomUUID(); preview(); } });
  f.addEventListener('submit', async (e) => {
    e.preventDefault(); const b = $('#submit'); if (b.disabled) return; if (!d.me) { back = location.hash; location.hash = '#/login'; return; } b.disabled = true;
    try {
      const r = await api('orders', { ...read(), marketId: id, clientId }); clientId = crypto.randomUUID(); touched = false;
      const parts = []; if (r.filled) parts.push(`成交 ${r.filled} 份`); if (r.resting) parts.push(`挂单 ${r.resting} 份`); if (r.cancelled) parts.push(r.selfTrade ? `会与自己的挂单成交，已撤销 ${r.cancelled} 份` : `撤销 ${r.cancelled} 份`);
      toast(parts.join('，')); await refresh();
    } catch (x) { toast(x.message); } finally { preview(); }
  });
  async function refresh() {
    d = await api(`market?id=${encodeURIComponent(id)}`); if (!$('#cmp')) return; chrome(d.me);
    paint($('#head'), `<a class="small mute" href="#/">返回事件列表</a><h1>${esc(d.title)}</h1><p class="mute small">${esc(d.category)} · ${time(d.closesAt)} 截止 · 本站成交 ${d.volume.toLocaleString()} 份</p>`);
    paint($('#status'), d.status === 'open' ? '' : `<div class="panel status stack"><h2>${STATUS[d.status]}${d.result ? `：${OUT[d.result]}` : ''}</h2>${d.evidence ? `<p>依据：${esc(d.evidence)}</p>` : ''}${d.result === 'void' ? '<p class="small">作废事件的「是」和「否」每份各退 0.50 积分。</p>' : ''}${d.status === 'proposed' ? `<p class="small">申诉截止：${new Date(d.appealUntil).toLocaleTimeString('zh-CN')}</p>${d.appealed ? '<p>你的申诉已提交，等待管理员复核。</p>' : d.positions.length && Date.now() < d.appealUntil ? '<button class="btn" data-appeal>对结果提出申诉</button>' : ''}` : ''}</div><br>`);
    const rows = [...d.quotes.map((q) => ({ kind: q.source, name: q.name, p: (q.bid + q.ask) / 2, bid: q.bid, ask: q.ask })), { kind: 'own', name: '本站盘口', p: d.own.mid, bid: d.own.bid, ask: d.own.ask }, ...(d.loka ? [{ kind: 'loka', name: 'LokaWorld', p: d.loka.probability }] : [])];
    drawVenue(); await loadExt().catch(() => {}); if (!$('#cmp')) return;
    paint($('#cmp'), `<h2>「是」的概率对比</h2><div class="scroll"><table class="cmp"><thead><tr><th>来源</th><th>0–100%</th><th class="num">概率</th><th class="num">买价 / 卖价</th></tr></thead><tbody>${rows.map((r) => `<tr class="is-${r.kind}"><td>${r.name}</td><td>${ruler(r.p == null ? [] : [r], false)}</td><td class="num">${pct(r.p)}</td><td class="num">${r.kind === 'loka' ? '—' : `${px(r.bid)} / ${px(r.ask)}`}</td></tr>`).join('')}</tbody></table></div>`);
    paint($('#loka'), d.loka ? `<div class="panel loka"><h2>LokaWorld 为什么给出 ${pct(d.loka.probability)}</h2><ul>${d.loka.reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>${d.loka.roles?.length ? `<details><summary>各角色怎么看（${d.loka.roles.length}）</summary><dl class="roles">${d.loka.roles.map((r) => `<div><dt>${esc(r.name)}</dt><dd>${esc(r.view)}</dd></div>`).join('')}</dl></details>` : ''}<p class="small mute">AI 估计，可能出错，不构成下单建议。生成于 ${time(d.loka.generatedAt)}。</p></div>` : `<h2>LokaWorld 推演</h2><p class="empty">${d.lokaRun?.status === 'running' ? '正在推演，完成后会自动显示。' : '还没有推演这个事件。'}</p>`);
    drawBook();
    paint($('#mine'), !d.me ? '' : `<h2>我的持仓和挂单</h2>${d.positions.length || d.orders.length ? `<table><tbody>${d.positions.map((p) => `<tr><td>持有 ${yn(p.outcome)}</td><td class="num">${p.qty} 份${p.reserved ? `（${p.reserved} 份挂单中）` : ''}</td><td></td></tr>`).join('')}${d.orders.map((o) => `<tr><td>挂单：${ACT[o.action]} ${yn(o.outcome)}</td><td class="num">${pts(o.price)} × ${o.remaining} 份</td><td class="num"><button class="btn" data-cancel="${o.id}">撤单</button></td></tr>`).join('')}</tbody></table>` : '<p class="empty">还没有持仓或挂单。</p>'}`);
    paint($('#trades'), `<h2>最近成交</h2>${d.trades.length ? `<table><tbody>${d.trades.map((t) => `<tr><td>${new Date(t.at).toLocaleTimeString('zh-CN')}</td><td class="num">「是」${pts(t.price)}</td><td class="num">${t.qty} 份</td></tr>`).join('')}</tbody></table>` : '<p class="empty">还没有成交。</p>'}`);
    paint($('#rules'), `<h2>结算规则</h2><p>${esc(d.rules)}</p>${d.quotes.length ? `<p class="small mute">其他平台的规则可能不同，概率只供参考：</p><ul class="small">${d.quotes.map((q) => `<li>${q.name}：${esc(q.rules)}</li>`).join('')}</ul>` : ''}<p class="small mute">本站盘口里有平台的演示做市账号挂单，用来保证随时可以试单。</p>`);
    suggest(); preview();
  }
  main.onclick = async (e) => {
    const c = e.target.closest('[data-cancel]'), a = e.target.closest('[data-appeal]');
    try {
      if (c) { await api('cancel', { id: +c.dataset.cancel }); toast('已撤单'); await refresh(); }
      if (a) { const reason = await ask({ title: '对结果提出申诉', label: '为什么认为结果有误？', ok: '提交申诉' }); if (reason) { await api('appeal', { marketId: id, reason }); toast('申诉已提交'); await refresh(); } }
    } catch (x) { toast(x.message); }
  };
  return refresh;
}

// ---- 我的 ----
const LEDGER = { grant: '免费发放', trade: '成交', settle: '结算兑付' };
function mePage() {
  if (!state.me) { back = '#/me'; return authPage('login'); }
  main.innerHTML = `<h1>我的</h1><div id="body"></div><section class="section"><h2>修改密码</h2>${passwordForm}</section>`; bindPassword();
  return async () => {
    const d = await api('portfolio'); chrome(d.me); if (!$('#body')) return;
    const link = (x) => `<a href="#/m/${esc(x.market_id)}">${esc(x.title)}</a>`;
    paint($('#body'), `<p class="section">可用 <b>${pts(d.me.available)}</b> 积分，挂单冻结 <b>${pts(d.me.reserved)}</b> 积分</p>
    <section class="section"><h2>持仓</h2>${d.positions.length ? `<div class="scroll"><table><thead><tr><th>事件</th><th>持有</th><th class="num">份数</th><th class="num">按现价估值</th></tr></thead><tbody>${d.positions.map((p) => { const v = p.status === 'settled' ? (p.result === 'void' ? 50 : p.result === p.outcome ? 100 : 0) : p.mid == null ? null : p.outcome === 'yes' ? p.mid : 100 - p.mid; return `<tr><td>${link(p)}</td><td>${yn(p.outcome)}</td><td class="num">${p.qty}</td><td class="num">${v == null ? '—' : pts(v * p.qty)}${p.status === 'settled' ? '（已兑付）' : ''}</td></tr>`; }).join('')}</tbody></table></div>` : '<p class="empty">还没有持仓。去事件页下第一单。</p>'}</section>
    <section class="section"><h2>委托记录</h2>${d.orders.length ? `<div class="scroll"><table><thead><tr><th>事件</th><th>委托</th><th class="num">价格</th><th class="num">已成交</th><th>状态</th></tr></thead><tbody>${d.orders.map((o) => `<tr><td>${link(o)}</td><td>${ACT[o.action]} ${yn(o.outcome)}</td><td class="num">${pts(o.price)}</td><td class="num">${o.qty - o.remaining} / ${o.qty}</td><td>${{ open: '挂单中', filled: '全部成交', cancelled: '已撤销' }[o.status]}</td></tr>`).join('')}</tbody></table></div>` : '<p class="empty">还没有委托。</p>'}</section>
    <section class="section"><h2>积分流水</h2><table><tbody>${d.ledger.map((l) => `<tr><td>${LEDGER[l.kind] ?? l.kind}</td><td class="mute">${time(l.at)}</td><td class="num">${l.delta > 0 ? '+' : '−'}${pts(Math.abs(l.delta))}</td></tr>`).join('')}</tbody></table></section>`);
  };
}

// ---- 后台 ----
function adminPage() {
  if (!state.me) { back = '#/admin'; return authPage('login'); }
  if (state.me.role !== 'admin') { main.innerHTML = '<h1>后台</h1><p class="empty">只有管理员能打开这个页面。</p>'; return async () => {}; }
  main.innerHTML = `<h1>后台</h1><section class="section" id="audit"></section><section class="section" id="ai"></section><section class="section" id="res"></section><section class="section" id="match"></section><section class="section" id="src"></section>
    <section class="section"><div class="bar"><h2>用户</h2><label class="search">搜索 <input id="uq" type="search" maxlength="40" autocomplete="off"></label></div><div id="users"></div></section>
    <section class="section"><h2>新建本站事件</h2><form class="panel stack" id="new"><label class="field">标题<input name="title" maxlength="80" required placeholder="写成能回答「是」或「否」的问题"></label><label class="field">结算规则<textarea name="rules" rows="3" maxlength="1000" required placeholder="以什么来源为准，什么情况判「是」，什么情况作废"></textarea></label><label class="field">截止时间<input name="closesAt" type="datetime-local" required></label><button class="btn primary">创建事件</button></form></section><section class="section" id="log"></section>`;
  const drawUsers = async () => {
    const k = $('#uq').value, d = await api(`admin/users?q=${encodeURIComponent(k)}`); if ($('#uq')?.value !== k) return;
    paint($('#users'), `<p class="small mute">共 ${d.total} 个账号${d.users.length === 50 ? '，只显示最近注册的 50 个，可搜索用户名' : ''}。管理员账号只能在服务器上创建和重置。</p><div class="scroll"><table><thead><tr><th>用户名</th><th>注册时间</th><th class="num">积分</th><th>状态</th><th></th></tr></thead><tbody>${d.users.map((u) => `<tr><td>${esc(u.name)}</td><td class="mute">${time(u.createdAt)}</td><td class="num">${u.role === 'admin' ? '—' : pts(u.balance)}</td><td>${u.role === 'admin' ? '管理员' : u.disabled ? '<span class="tag on">已停用</span>' : u.mustChange ? '待改密码' : '正常'}</td><td class="num">${u.role === 'admin' ? '' : `<button class="btn" data-reset="${esc(u.id)}" data-name="${esc(u.name)}">重置密码</button> <button class="btn" data-disable="${esc(u.id)}" data-name="${esc(u.name)}" data-to="${u.disabled ? 0 : 1}">${u.disabled ? '恢复' : '停用'}</button>`}</td></tr>`).join('') || '<tr><td class="mute">没有找到</td></tr>'}</tbody></table></div>`);
  };
  let typing; $('#uq').addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(() => drawUsers().catch((x) => toast(x.message)), 250); });
  const refresh = async () => {
    const [d] = await Promise.all([api('admin'), drawUsers()]); if (!$('#audit')) return; chrome(d.me);
    paint($('#audit'), `<h2>账本核对</h2>${d.audit.length ? `<div class="panel status">发现问题：${esc(d.audit.join('；'))}</div>` : '<p>全部一致：积分总量、托管、冻结和持仓都对得上。</p>'}<p class="small mute">${d.backupError ? `最近一次备份失败：${esc(d.backupError)}` : d.backups.length ? `最近备份：${esc(d.backups[0])}（文件名为 UTC 时间）` : '还没有备份'}</p>`);
    paint($('#log'), `<h2>管理员操作记录</h2>${d.log.length ? `<div class="scroll"><table><tbody>${d.log.map((l) => `<tr><td class="mute">${time(l.at)}</td><td>${esc(l.name)}</td><td>${esc(l.action)}</td><td>${esc(l.detail)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="empty">还没有记录。</p>'}`);
    paint($('#ai'), `<h2>LokaWorld 推演</h2>${d.lokaReady ? '<p class="small mute">每次推演会调用多次大模型，产生费用。只发送题目和规则，不发送任何平台的行情。</p>' : '<div class="panel status">还没接通：启动前需要设置 LOKA_URL 和 LOKA_SECRET，步骤见 README。</div>'}
      <div class="scroll"><table><tbody>${d.markets.filter((m) => m.status === 'open').map((m) => `<tr><td>${esc(m.title)}</td><td class="mute">${m.run?.status === 'running' ? '推演中' : m.run?.status === 'failed' ? `失败：${esc(m.run.error)}` : m.probability == null ? '未推演' : `概率 ${pct(m.probability)}`}</td><td class="num"><button class="btn" data-ai="${esc(m.id)}"${!d.lokaReady || m.run?.status === 'running' ? ' disabled' : ''}>${m.probability == null ? '开始推演' : '重新推演'}</button></td></tr>`).join('')}</tbody></table></div>`);
    paint($('#res'), `<h2>录入结果和结算</h2><div class="panel">${d.markets.map((m) => { const ready = m.status === 'proposed' && d.now >= m.appealUntil && !m.appeals.length; return `<div class="item"><h3>${esc(m.title)}</h3><p class="small mute">${STATUS[m.status]}${m.result ? `：${OUT[m.result]}，依据：${esc(m.evidence)}` : ''}${m.status === 'proposed' ? `。申诉截止 ${new Date(m.appealUntil).toLocaleTimeString('zh-CN')}` : ''}</p>${m.appeals.map((a) => `<p>${esc(a.name)} 的申诉：${esc(a.reason)}</p>`).join('')}${m.status === 'settled' ? '' : `<div class="actions"><button class="btn" data-propose="${esc(m.id)}">${m.status === 'proposed' ? '重新录入结果' : '录入结果'}</button>${m.status === 'proposed' ? `<button class="btn primary" data-finalize="${esc(m.id)}"${ready ? '' : ' disabled'}>确认结算</button>` : ''}</div>`}</div>`; }).join('')}</div>`);
    paint($('#match'), `<h2>跨平台事件匹配</h2><p class="mute small">程序按标题找出候选。结算规则一致才合并，否则用户看到的概率没有可比性。</p><br><div class="panel">${d.matches.map((x) => `<div class="item"><h3>${esc(x.title)} <span class="tag${x.status === 'pending' ? ' on' : ''}">${{ pending: '待确认', approved: '已合并', rejected: '已拒绝' }[x.status]}</span></h3><div class="compare"><div><p class="small mute">本站规则</p>${esc(x.rules)}</div><div><p class="small mute">${x.sourceName}规则</p>${esc(x.listing.rules)}</div></div><div class="actions">${x.status !== 'approved' ? `<button class="btn" data-match="approved" data-m="${esc(x.market_id)}" data-l="${esc(x.listing_id)}">规则一致，合并</button>` : ''}${x.status !== 'rejected' ? `<button class="btn" data-match="rejected" data-m="${esc(x.market_id)}" data-l="${esc(x.listing_id)}">${x.status === 'approved' ? '取消合并' : '规则不同，拒绝'}</button>` : ''}<span class="small mute">标题相似度 ${Math.round(x.score * 100)}%</span></div></div>`).join('') || '<p class="empty">没有候选。</p>'}</div>`);
    paint($('#src'), `<h2>行情来源</h2><table><tbody>${d.sources.map((s) => `<tr><td>${s.name}</td><td class="mute">${s.locked ? `未开放：${s.why}` : s.enabled ? '已开启' : '已关闭'}</td><td class="num">${s.locked ? '' : `<button class="btn" data-source="${s.id}" data-on="${s.enabled ? 0 : 1}">${s.enabled ? '关闭' : '开启'}</button>`}</td></tr>`).join('')}<tr><td>跳转到 Polymarket 下单</td><td class="mute">${d.linkOn ? '已开启' : '已关闭'}</td><td class="num"><button class="btn" data-source="polymarket-link" data-on="${d.linkOn ? 0 : 1}">${d.linkOn ? '关闭' : '开启'}</button></td></tr></tbody></table>`);
  };
  main.onclick = async (e) => {
    const b = e.target.closest('button'); if (!b) return; const t = b.dataset;
    try {
      if (t.propose) {
        const item = b.closest('.item'); if ($('form', item)) return;
        const form = document.createElement('form'); form.className = 'stack section';
        form.innerHTML = `<label class="field">结果<select name="result"><option value="yes">是</option><option value="no">否</option><option value="void">作废（每份退 0.50）</option></select></label><label class="field">判定依据<textarea name="evidence" rows="2" required maxlength="500" placeholder="来源名称、日期和关键内容"></textarea></label><p class="small mute">提交后立即停止交易并撤销所有挂单，然后进入申诉期。</p><button class="btn primary">提交并公示</button>`;
        form.onsubmit = async (ev) => { ev.preventDefault(); try { await api('admin/propose', { marketId: t.propose, result: form.result.value, evidence: form.evidence.value }); painted.delete($('#res')); toast('结果已公示，进入申诉期'); form.remove(); await refresh(); } catch (x) { toast(x.message); } };
        item.append(form); form.result.focus(); return;
      }
      if (t.finalize) { if (!(await ask({ title: '确认结算', note: '结算后不能更改，积分会立即兑付。', ok: '确认结算' }))) return; await api('admin/finalize', { marketId: t.finalize }); toast('已结算，积分已兑付'); }
      else if (t.reset) {
        if (!(await ask({ title: `重置「${t.name}」的密码`, note: '对方会立即退出登录。临时密码只显示一次，请通过可靠的方式转交。', ok: '重置' }))) return;
        const { password } = await api('admin/reset-password', { userId: t.reset });
        const g = document.createElement('dialog'); g.innerHTML = `<form method="dialog" class="stack"><h2>临时密码</h2><p class="mute">「${esc(t.name)}」登录后必须改掉它。关闭后不会再显示。</p><p><code>${esc(password)}</code></p><button class="btn primary">我已记下</button></form>`;
        g.onclose = () => g.remove(); document.body.append(g); g.showModal();
      } else if (t.disable) {
        if (t.to === '1' && !(await ask({ title: `停用「${t.name}」`, note: '对方会立即退出登录，未成交的挂单会撤销。积分和持仓保留，可以随时恢复。', ok: '停用' }))) return;
        await api('admin/disable', { userId: t.disable, disabled: t.to === '1' }); toast(t.to === '1' ? '已停用' : '已恢复');
      }
      else if (t.ai) { await api('admin/forecast', { marketId: t.ai }); toast('已开始推演'); }
      else if (t.match) await api('admin/match', { marketId: t.m, listingId: t.l, status: t.match });
      else if (t.source) await api('admin/source', { id: t.source, enabled: t.on === '1' });
      else return;
      await refresh();
    } catch (x) { toast(x.message); }
  };
  $('#new').onsubmit = async (e) => {
    e.preventDefault(); const f = e.target;
    try { await api('admin/market', { title: f.elements.title.value, rules: f.rules.value, closesAt: new Date(f.closesAt.value).toISOString() }); f.reset(); toast('事件已创建'); await refresh(); } catch (x) { toast(x.message); }
  };
  // 正在填写结果时暂停刷新，避免表单被重绘。
  return async () => { if (!$('#res form')) await refresh(); };
}

// ---- Polymarket 事件 ----
const usd = (v) => (v >= 1e8 ? `${(v / 1e8).toFixed(1)} 亿美元` : v >= 1e4 ? `${(v / 1e4).toFixed(0)} 万美元` : `${Math.round(v)} 美元`);
function livePage(slug) {
  let d;
  main.innerHTML = '<div id="head" class="stack"></div><section class="section" id="opts"></section><section class="section" id="prules"></section>';
  main.onclick = async (e) => {
    const b = e.target.closest('[data-open]'); if (!b) return; const m = d.markets.find((x) => x.id === b.dataset.open);
    const g = document.createElement('dialog'); g.className = 'big';
    g.innerHTML = `<form class="stack"><h2>在本站开盘</h2><p class="mute">用户在本站用积分交易，结果由管理员裁决。规则要和 Polymarket 保持一致，概率才有可比性。</p><label class="field">标题<input name="title" maxlength="200" required></label><label class="field">结算规则<textarea name="rules" rows="9" maxlength="6000" required></textarea></label><div class="actions"><button class="btn primary">开盘</button><button class="btn" type="button">取消</button></div></form>`;
    const f = $('form', g); f.elements.title.value = m.title; f.elements.rules.value = m.rules;
    $('[type=button]', g).onclick = () => g.close(); g.onclose = () => g.remove();
    f.onsubmit = async (ev) => { ev.preventDefault(); try { const r = await api('admin/open', { listingId: m.id, title: f.elements.title.value, rules: f.elements.rules.value }); g.close(); toast('已在本站开盘'); location.hash = `#/m/${r.id}`; } catch (x) { toast(x.message); } };
    document.body.append(g); g.showModal();
  };
  return async () => {
    d = await api(`live/event?slug=${encodeURIComponent(slug)}`); chrome(d.me); if (!$('#opts')) return; const admin = d.me?.role === 'admin';
    paint($('#head'), `<a class="small mute" href="#/">返回事件列表</a><h1>${esc(d.title)}</h1><p class="mute small">Polymarket · 24 小时成交 ${usd(d.volume24h)}${d.closesAt ? ` · ${time(d.closesAt)} 截止` : ''} · 更新于 ${new Date(d.updatedAt).toLocaleTimeString('zh-CN')}</p>
      ${d.url ? `<div class="actions"><a class="btn primary" href="${esc(d.url)}" target="_blank" rel="noopener noreferrer nofollow">去 Polymarket 下单</a><span class="small mute">对方平台使用真实资金，部分地区不可用，请先确认你所在地允许使用。</span></div>` : `<p class="small mute">${LINK[d.link]}</p>`}`);
    paint($('#opts'), `<div class="scroll"><table class="cmp"><thead><tr><th>选项</th><th>0–100%</th><th class="num">概率</th><th class="num">买价 / 卖价</th><th></th></tr></thead><tbody>${d.markets.slice(0, 40).map((m) => `<tr><td>${esc(m.label)}${m.outcomes[0] === 'Yes' ? '' : `<br><span class="small mute">概率指 ${esc(m.outcomes[0])}</span>`}</td><td>${ruler([{ kind: 'polymarket', name: m.label, p: (m.bid + m.ask) / 2 }], false)}</td><td class="num">${pct((m.bid + m.ask) / 2)}</td><td class="num">${px(m.bid)} / ${px(m.ask)}</td><td class="num">${m.ownId ? `<a class="btn" href="#/m/${esc(m.ownId)}">本站盘口</a>` : admin && m.canOpen ? `<button class="btn" data-open="${esc(m.id)}">在本站开盘</button>` : ''}</td></tr>`).join('')}</tbody></table></div>${d.markets.length > 40 ? `<p class="small mute">只显示概率最高的 40 个选项，共 ${d.markets.length} 个。</p>` : ''}`);
    paint($('#prules'), `<h2>Polymarket 的结算规则</h2><p class="pre">${esc(d.markets[0].rules)}</p>`);
  };
}

let tick = null, seq = 0;
async function open() {
  const mine = ++seq; main.onclick = null;
  const [, page = '', id] = location.hash.split('/');
  document.querySelectorAll('[data-nav]').forEach((a) => (a.dataset.nav === (page === 'm' || page === 'p' ? '' : page) ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
  tick = state.me?.mustChange ? mustChangePage() : page === 'login' || page === 'register' ? authPage(page) : page === 'm' ? marketPage(decodeURIComponent(id ?? '')) : page === 'p' ? livePage(decodeURIComponent(id ?? '')) : page === 'me' ? mePage() : page === 'admin' ? adminPage() : listPage();
  try { await tick(); } catch (x) { if (mine === seq) { tick = null; main.innerHTML = `<h1>打不开这个页面</h1><p class="empty">${esc(x.message)}</p><a href="#/">返回事件列表</a>`; } }
}
addEventListener('hashchange', () => { scrollTo(0, 0); open(); main.focus({ preventScroll: true }); });
let busy = false;
setInterval(async () => { if (document.hidden || busy || !tick) return; busy = true; try { await tick(); } catch (x) { if (x.status === 401 || (x.status === 403 && state.me)) { await loadState().catch(() => {}); open(); } else toast(x.status ? x.message : '连接中断，正在重试'); } finally { busy = false; } }, 2500);
await loadState(); open();
