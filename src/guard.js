// 限流、真实 IP 和地区判断。计数只在内存里，重启后清零。
import { isIPv6 } from 'node:net';

export class Limiter {
  constructor(now = Date.now) { this.now = now; this.hits = new Map(); }
  // 返回 true 表示还在额度内，并记一次。
  take(key, max, ms) {
    const now = this.now(), h = this.hits.get(key);
    if (!h || h.until <= now) { this.hits.set(key, { n: 1, until: now + ms }); return true; }
    return ++h.n <= max;
  }
  // 退回一次，用于先占名额、后来没办成的操作。
  giveBack(key) { const h = this.hits.get(key); if (h && h.n > 0) h.n--; }
  clear(key) { this.hits.delete(key); }
  sweep() { const now = this.now(); for (const [k, h] of this.hits) if (h.until <= now) this.hits.delete(k); }
}

// 同一户的 IPv6 地址可以随意更换后半段，按前 64 位计。
export function ipKey(ip) {
  const v = String(ip ?? '').replace(/^::ffff:(?=\d+\.)/, '');
  if (!isIPv6(v)) return v || 'unknown';
  const [head, tail] = v.split('::'), a = head ? head.split(':') : [], b = tail ? tail.split(':') : [];
  const full = v.includes('::') ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b] : a;
  return full.slice(0, 4).map((x) => parseInt(x, 16).toString(16)).join(':');
}
// 反向代理会把真实来源追加在 X-Forwarded-For 最后；只在明确配置了代理时才相信这些请求头。
export function clientIp(req, { proxy, cloudflare }) {
  if (cloudflare && req.headers['cf-connecting-ip']) return ipKey(req.headers['cf-connecting-ip'].trim());
  if (proxy) { const last = String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim(); if (last) return ipKey(last); }
  return ipKey(req.socket.remoteAddress);
}

// Polymarket 官方文档列出的受限地区（2026-12-25 核对）：docs.polymarket.com/api-reference/geoblock
// 加拿大、乌克兰、马耳他只限制部分省份或品类，这里无法细分，按整个国家处理。
const BLOCKED = 'IR SY CU KP UA AR AU BY BE BI BR CA CF CD ET FR DE IQ IT LB LY MM NZ NI PL RU SG SO SK SI SS SD TW TH GB US UM VE YE ZW IE JP MT NL KR';
export const blockedCountries = (extra = '') => new Set(`${BLOCKED} ${extra}`.toUpperCase().split(/[\s,]+/).filter(Boolean));
// 判断不出地区（包括 Tor）时按受限处理。
export function linkRegionOk(country, blocked) { return /^[A-Z]{2}$/.test(country ?? '') && country !== 'XX' && !blocked.has(country); }
