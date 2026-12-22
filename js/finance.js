// 纯函数：所有金额以「分」为整数计算，避免三人均摊的浮点误差。
export const CURRENCY_META = {
  CNY: { symbol: "¥", name: "人民币" },
  MYR: { symbol: "RM", name: "马来西亚林吉特" },
  THB: { symbol: "฿", name: "泰铢" },
  USD: { symbol: "$", name: "美元" },
  SGD: { symbol: "S$", name: "新加坡元" },
};

export const CATEGORIES = [
  { name: "交通", glyph: "行", color: "#2F7C86", soft: "#E7F2F3" },
  { name: "住宿", glyph: "住", color: "#C15D40", soft: "#FBEDE5" },
  { name: "餐饮", glyph: "餐", color: "#B77B22", soft: "#FBF2DF" },
  { name: "门票活动", glyph: "玩", color: "#7D5CA0", soft: "#F0EBF7" },
  { name: "购物", glyph: "购", color: "#B65070", soft: "#FAE9EF" },
  { name: "通讯", glyph: "讯", color: "#537690", soft: "#EAF1F6" },
  { name: "其他", glyph: "记", color: "#737B6F", soft: "#EEF0EB" },
];

export function currencyOf(code) {
  return CURRENCY_META[code] || { symbol: code + " ", name: code };
}

/** 把浮点金额转为整数分；先按有效小数位收敛，避免 0.1+0.2 的浮点噪音。 */
export function toCents(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100);
}

export function formatMoney(cents, currency = "CNY", options = {}) {
  const meta = currencyOf(currency);
  const abs = Math.abs(cents);
  const major = Math.floor(abs / 100).toLocaleString("zh-CN");
  const minor = String(abs % 100).padStart(2, "0");
  const sign = cents < 0 ? "-" : "";
  if (options.compact && minor === "00") return `${sign}${meta.symbol}${major}`;
  return `${sign}${meta.symbol}${major}.${minor}`;
}

export function formatCny(cents) {
  return formatMoney(cents, "CNY");
}

/**
 * 给一笔费用在参与分摊的人之间分到「分」，保证 shares 之和严格等于 totalCents。
 * 除不尽时，余下的 1 分按 splitBetween 的顺序依次分给前面的人。
 */
export function allocateShare(totalCents, splitBetween) {
  const ids = [...new Set(splitBetween || [])];
  if (!ids.length) return {};
  const total = Math.round(Number(totalCents) || 0);
  const base = Math.floor(total / ids.length);
  let remainder = total - base * ids.length;
  const shares = {};
  for (const id of ids) {
    shares[id] = base + (remainder > 0 ? 1 : 0);
    if (remainder > 0) remainder -= 1;
  }
  return shares;
}

/**
 * 计算账单：
 * paid[id] 为实际垫付（含为别人付的）；owed[id] 为应承担；net = paid - owed。
 * net > 0 表示别人应还给他；net < 0 表示他应还给别人。
 * settlement 是按最少转账次数得出的结清方案（贪心匹配最大债权/债务）。
 */
export function computeLedger(expenses, participants) {
  const people = participants || [];
  const paid = Object.fromEntries(people.map((p) => [p.id, 0]));
  const owed = Object.fromEntries(people.map((p) => [p.id, 0]));
  const totalByCurrency = {};
  let totalCnyCents = 0;
  const categoryTotals = {};

  for (const e of expenses || []) {
    const cents = Math.max(0, Math.round(Number(e.cnyCents) || 0));
    if (!cents) continue;
    totalCnyCents += cents;
    if (paid[e.payer] !== undefined) paid[e.payer] += cents;
    const split = (e.splitBetween || []).filter((id) => paid[id] !== undefined);
    const shares = allocateShare(cents, split.length ? split : people.map((p) => p.id));
    for (const [id, share] of Object.entries(shares)) owed[id] += share;
    totalByCurrency[e.currency] = totalByCurrency[e.currency] || { amount: 0, cents: 0 };
    totalByCurrency[e.currency].amount += Number(e.amount) || 0;
    totalByCurrency[e.currency].cents += Math.round((Number(e.amount) || 0) * 100);
    const cat = e.category || "其他";
    categoryTotals[cat] = (categoryTotals[cat] || 0) + cents;
  }

  const balances = people.map((p) => ({
    ...p,
    paidCents: paid[p.id] || 0,
    owedCents: owed[p.id] || 0,
    netCents: (paid[p.id] || 0) - (owed[p.id] || 0),
  }));
  const settlement = settleBalances(balances);
  return { totalCnyCents, totalByCurrency, categoryTotals, balances, settlement };
}

/** 返回 {from,to,amountCents}：from 应付给 to。 */
export function settleBalances(balances) {
  const debtors = balances.filter((b) => b.netCents < 0).map((b) => ({ id: b.id, cents: -b.netCents })).sort((a, b) => b.cents - a.cents);
  const creditors = balances.filter((b) => b.netCents > 0).map((b) => ({ id: b.id, cents: b.netCents })).sort((a, b) => b.cents - a.cents);
  const transfers = [];
  let i = 0, j = 0;
  // 每步至少清掉一个债务人或债权人，所以最多 n+m-1 笔。
  while (i < debtors.length && j < creditors.length) {
    const amount = Math.min(debtors[i].cents, creditors[j].cents);
    if (amount > 0) transfers.push({ from: debtors[i].id, to: creditors[j].id, amountCents: amount });
    debtors[i].cents -= amount;
    creditors[j].cents -= amount;
    if (debtors[i].cents === 0) i += 1;
    if (creditors[j].cents === 0) j += 1;
  }
  return transfers;
}

/** 供预览用：根据输入金额、汇率和分摊名单返回信息。 */
export function previewExpense({ amount, currency, rate, splitBetween }) {
  const n = Number(amount);
  const r = currency === "CNY" ? 1 : Number(rate);
  if (!Number.isFinite(n) || n <= 0 || !Number.isFinite(r) || r <= 0) return null;
  const cnyCents = Math.round(Number((n * r).toFixed(6)) * 100);
  const shares = allocateShare(cnyCents, splitBetween);
  return { cnyCents, shares };
}
