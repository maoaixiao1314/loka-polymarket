// LokaWorld 对接：调用其 /api/panel/run（多角色分别分析 → 互相质询 → 综合预测）。
// 只发送本站事件的题目、规则和截止时间，绝不发送任何平台的行情。
export const lokaConfig = () => ({ url: process.env.LOKA_URL?.replace(/\/+$/, ''), secret: process.env.LOKA_SECRET });
export const lokaReady = () => { const c = lokaConfig(); return !!(c.url && c.secret); };

export function buildTopic(m) {
  return `请估计下面这个事件最终被判定为「是」的概率。
事件：${m.title}${m.label ? `\n这是多选项事件中的一个选项，只判断「${m.label}」这个选项是否成立。` : ''}
判定规则：${m.rules}
截止时间：${new Date(m.closes_at).toISOString()}
要求：prediction.point_estimate 必须是 0 到 100 之间的数字，表示判定为「是」的概率；prediction.unit 必须是 "%"；prediction.rationale 说明主要依据。请根据事实独立判断，不要引用任何预测市场或博彩赔率。`;
}
export function parseForecast(body) {
  const d = body?.data, p = d?.prediction;
  if (!body?.success || !d) throw new Error(body?.error ? `LokaWorld：${body.error}` : 'LokaWorld 没有返回结果');
  if (typeof p?.point_estimate !== 'number' || !['%', '％', 'percent'].includes(String(p.unit).trim()) || p.point_estimate < 0 || p.point_estimate > 100)
    throw new Error('LokaWorld 完成了分析，但没有给出 0–100% 的概率');
  const text = (v) => (typeof v === 'string' ? v.trim() : '');
  return { probability: Math.round(p.point_estimate * 10) / 10,
    reasons: [text(p.rationale), ...(Array.isArray(d.key_findings) ? d.key_findings.map(text) : [])].filter(Boolean).slice(0, 5),
    roles: (Array.isArray(d.dimensions) ? d.dimensions : []).map((x) => ({ name: text(x.department), view: text(x.perspective) })).filter((x) => x.name && x.view).slice(0, 12) };
}
export async function runForecast(market, fetcher = fetch) {
  const { url, secret } = lokaConfig();
  const r = await fetcher(`${url}/api/panel/run`, { method: 'POST', signal: AbortSignal.timeout(20 * 60_000),
    headers: { 'Content-Type': 'application/json', 'X-Internal-Secret': secret },
    body: JSON.stringify({ topic: buildTopic(market), angle: 'market', focus: true, facts: true, hearing: true, lang: 'zh' }) });
  const body = await r.json().catch(() => null);
  if (!r.ok) throw new Error(r.status === 403 ? 'LokaWorld 拒绝了访问，请检查 LOKA_SECRET' : r.status === 503 ? 'LokaWorld 没有配置大模型密钥' : `LokaWorld 返回错误 ${r.status}`);
  return parseForecast(body);
}
