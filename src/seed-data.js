const d = (s) => Date.parse(s);
// kalshi 字段是编写的模拟行情，界面上会标「模拟」。
export const EVENTS = [
  { id: 'fed-2027-03', category: '财经', closesAt: d('2027-03-17T17:00:00Z'), anchor: 34, polymarket: '6322991',
    title: '美联储 2027 年 3 月会议会维持利率不变吗？',
    rules: '以美联储会后声明公布的联邦基金利率目标区间上限为准。与会前相同，判「是」；上调或下调，判「否」，非标准幅度也算变化。若到下一次例行会议结束仍未发布声明，判「是」。',
    kalshi: { mid: 35, title: '美联储 2027 年 3 月会议维持利率', rules: '2027 年 3 月 17 日加息幅度为 0 个基点，判「是」。' } },
  { id: 'starship-refuel', category: '科技', closesAt: d('2027-06-30T23:00:00Z'), anchor: 41,
    title: '星舰会在 2027 年 6 月底前完成在轨加注演示吗？',
    rules: '两艘航天器在轨对接并完成推进剂转移，且由运营方或政府机构公开确认，判「是」。同一艘飞船内部的转移不算。',
    kalshi: { mid: 52, title: '星舰 2027 年 6 月底前完成在轨推进剂转移演示', rules: '完成任何形式的在轨推进剂转移，包括同一艘飞船的储箱之间，判「是」。' } },
  { id: 'own-dust-2027', category: '其他', closesAt: d('2027-03-31T15:00:00Z'), anchor: 28,
    title: '2027 年 3 月底前，北京会发布沙尘暴橙色预警吗？',
    rules: '以北京市气象台公开发布的预警为准。橙色或红色沙尘暴预警，判「是」。' },
];
// 多选项事件。anchor 是演示做市账号的初始参考价，polymarket 是对应市场的编号。
export const GROUPS = [
  { id: 'fed-2027-01', category: '财经', closesAt: d('2027-01-27T19:00:00Z'), exclusive: true,
    title: '美联储 2027 年 1 月会议会怎么调整利率？',
    rules: '以美联储 2027 年 1 月 26–27 日会议的声明为准，比较联邦基金利率目标区间上限与会前的差距。幅度不在选项里时，向上取整到最近的 25 个基点。若到下一次例行会议结束仍未发布声明，判「维持不变」。',
    options: [
      { key: 'cut50', label: '降息 50 个基点或更多', anchor: 2, polymarket: '3215010' }, { key: 'cut25', label: '降息 25 个基点', anchor: 2, polymarket: '3215011' },
      { key: 'hold', label: '维持不变', anchor: 11, polymarket: '3215012' }, { key: 'hike25', label: '加息 25 个基点', anchor: 88, polymarket: '3215013' },
      { key: 'hike50', label: '加息 50 个基点或更多', anchor: 2, polymarket: '3215014' }] },
];
