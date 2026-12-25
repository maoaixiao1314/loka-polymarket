// 本站分类，以及 Polymarket 标签到本站分类的对应关系。靠前的优先。
export const CATEGORIES = ['政治', '国际', '财经', '加密', '科技', '体育', '文化', '其他'];
const RULES = [
  ['体育', ['sports', 'esports']], ['加密', ['crypto', 'crypto-prices']], ['文化', ['pop-culture', 'movies', 'music', 'culture']],
  ['科技', ['tech', 'ai', 'science', 'big-tech']], ['政治', ['elections', 'global-elections', 'us-presidential-election']], ['国际', ['geopolitics', 'middle-east', 'ukraine']],
  ['财经', ['finance', 'economy', 'business', 'fed', 'economic-policy']], ['政治', ['politics']], ['国际', ['world']],
];
export const categoryOf = (tags) => RULES.find(([, slugs]) => slugs.some((s) => tags.includes(s)))?.[0] ?? '其他';
