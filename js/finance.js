// 账本领域纯函数：所有金额以「分」为整数计算；不含 DOM、不含网络，可独立单测。
export const CURRENCY_META = {
  CNY: { symbol: "¥", name: "人民币" },
  MYR: { symbol: "RM", name: "马来西亚林吉特" },
  THB: { symbol: "฿", name: "泰铢" },
  USD: { symbol: "$", name: "美元" },
  SGD: { symbol: "S$", name: "新加坡元" },
};

// color 同时承担浅底上的文字颜色，均满足 >= 4.5:1 对比度；soft 为浅色底。
export const CATEGORIES = [
  { name: "交通", glyph: "行", color: "#1F646D", soft: "#E7F2F3" },
  { name: "住宿", glyph: "住", color: "#A34429", soft: "#FBEDE5" },
  { name: "餐饮", glyph: "餐", color: "#8C5D15", soft: "#FBF2DF" },
  { name: "门票活动", glyph: "玩", color: "#694888", soft: "#F0EBF7" },
  { name: "购物", glyph: "购", color: "#9C3D5B", soft: "#FAE9EF" },
  { name: "通讯", glyph: "讯", color: "#415F79", soft: "#EAF1F6" },
  { name: "其他", glyph: "记", color: "#515B50", soft: "#EEF0EB" },
];

const ALLOWED_CURRENCIES = Object.keys(CURRENCY_META);
const ALLOWED_CATEGORIES = CATEGORIES.map((c) => c.name);

export function currencyOf(code) {
  return Object.hasOwn(CURRENCY_META, code) ? CURRENCY_META[code] : { symbol: String(code) + " ", name: String(code) };
}

export function toCents(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round((n + Number.EPSILON) * 100) : 0;
}

export function formatMoney(cents, currency = "CNY", options = {}) {
  const meta = currencyOf(currency);
  const safe = Number.isSafeInteger(cents) ? cents : Math.round(Number(cents) || 0);
  const abs = Math.abs(safe);
  const major = Math.floor(abs / 100).toLocaleString("zh-CN");
  const minor = String(abs % 100).padStart(2, "0");
  const sign = safe < 0 ? "-" : "";
  if (options.compact && minor === "00") return `${sign}${meta.symbol}${major}`;
  return `${sign}${meta.symbol}${major}.${minor}`;
}

export function formatCny(cents) { return formatMoney(cents, "CNY"); }

export function allocateShare(totalCents, splitBetween) {
  const ids = [...new Set(splitBetween || [])];
  if (!ids.length) return {};
  const total = Number.isSafeInteger(totalCents) ? totalCents : 0;
  const base = Math.floor(total / ids.length);
  let remainder = total - base * ids.length;
  const shares = Object.create(null);
  for (const id of ids) {
    shares[id] = base + (remainder > 0 ? 1 : 0);
    if (remainder > 0) remainder -= 1;
  }
  return shares;
}

export function computeLedger(expenses, participants) {
  const people = participants || [];
  const validIds = new Set(people.map((p) => p.id));
  const paid = Object.create(null);
  const owed = Object.create(null);
  for (const p of people) { paid[p.id] = 0; owed[p.id] = 0; }
  const totalByCurrency = Object.create(null);
  const categoryTotals = Object.create(null);
  let totalCnyCents = 0;

  for (const e of expenses || []) {
    const cents = Math.max(0, Math.round(Number(e.cnyCents) || 0));
    if (!Number.isSafeInteger(cents) || !cents) continue;
    totalCnyCents += cents;
    if (Object.hasOwn(paid, e.payer)) paid[e.payer] += cents;
    const split = [...new Set((Array.isArray(e.splitBetween) ? e.splitBetween : []).filter((id) => validIds.has(id)))];
    const effectiveSplit = split.length ? split : people.map((p) => p.id);
    const shares = allocateShare(cents, effectiveSplit);
    for (const [id, share] of Object.entries(shares)) owed[id] = (owed[id] || 0) + share;
    if (e.currency) {
      const cur = totalByCurrency[e.currency] || { cents: 0 };
      cur.cents += Math.round((Number(e.amount) || 0) * 100);
      totalByCurrency[e.currency] = cur;
    }
    const cat = e.category || "其他";
    categoryTotals[cat] = (categoryTotals[cat] || 0) + cents;
  }

  const balances = people.map((p) => ({ ...p, paidCents: paid[p.id] || 0, owedCents: owed[p.id] || 0, netCents: (paid[p.id] || 0) - (owed[p.id] || 0) }));
  return { totalCnyCents, totalByCurrency, categoryTotals, balances, settlement: settleBalances(balances) };
}

export function settleBalances(balances) {
  const debtors = balances.filter((b) => b.netCents < 0).map((b) => ({ id: b.id, cents: -b.netCents })).sort((a, b) => b.cents - a.cents);
  const creditors = balances.filter((b) => b.netCents > 0).map((b) => ({ id: b.id, cents: b.netCents })).sort((a, b) => b.cents - a.cents);
  const transfers = [];
  let i = 0, j = 0;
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

export function decimalPlaces(value) {
  const s = String(value);
  if (s.includes("e") || s.includes("E")) return 10;
  const dot = s.indexOf(".");
  return dot === -1 ? 0 : s.length - dot - 1;
}

/** 已通过格式校验的十进制数 → 放大 10^places 的 BigInt；不使用二进制浮点数。 */
export function decimalToScaledBigInt(value, places) {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(String(value));
  if (!m) throw new RangeError("不是有效的非负十进制数");
  const fraction = m[2] || "";
  if (fraction.length > places) throw new RangeError("小数位数超过定点精度");
  return BigInt(m[1] + fraction.padEnd(places, "0"));
}

/**
 * 与后端完全一致的金额/汇率校验与计算（预览与提交共用，不会“预览¥0.00、提交却400”）。
 * 返回 { ok, error, amount, amountCents, cnyCents, rate, shares }。
 */
export function validateExpenseInput({ amount, currency, rate, splitBetween }) {
  if (!ALLOWED_CURRENCIES.includes(currency)) return { ok: false, error: "请选择支持的币种" };
  const rawAmount = typeof amount === "string" && /^\d+(\.\d+)?$/.test(amount) ? Number(amount) : amount;
  const a = typeof rawAmount === "number" ? rawAmount : NaN;
  if (!Number.isFinite(a) || a <= 0) return { ok: false, error: "请输入正确的金额（大于 0）" };
  if (a > 1_000_000) return { ok: false, error: "单笔金额不能超过 1,000,000" };
  if (decimalPlaces(amount) > 2) return { ok: false, error: "金额最多保留 2 位小数" };
  const amountCentsBig = decimalToScaledBigInt(typeof rawAmount === "string" ? rawAmount : String(rawAmount), 2);
  const amountCents = Number(amountCentsBig);
  if (!Number.isSafeInteger(amountCents) || amountCents < 1) return { ok: false, error: "金额至少为 0.01" };

  let r = 1;
  if (currency !== "CNY") {
    if (decimalPlaces(rate) > 4) return { ok: false, error: "汇率最多保留 4 位小数" };
    const rv = typeof rate === "string" && /^\d+(\.\d+)?$/.test(rate) ? Number(rate) : rate;
    r = typeof rv === "number" ? rv : NaN;
    if (!Number.isFinite(r) || r <= 0) return { ok: false, error: "请输入正确的汇率（大于 0）" };
    if (r > 1000) return { ok: false, error: "汇率数值超出合理范围（上限 1000）" };
  }
  // 金额是整数分、汇率最多四位小数：用整数乘除再做半分向上，避免 150×1.63 被浮点误差舍成 244。
  const rateUnits = currency === "CNY" ? 10000n : decimalToScaledBigInt(typeof rate === "string" ? rate : String(rate), 4);
  const cnyCents = currency === "CNY" ? amountCents : Number((amountCentsBig * rateUnits + 5000n) / 10000n);
  if (!Number.isSafeInteger(cnyCents) || cnyCents < 1) return { ok: false, error: "折算后不足 1 分，请调整金额或汇率" };
  const split = [...new Set(splitBetween || [])];
  if (!split.length) return { ok: false, error: "请至少选择一位分摊人", cnyCents };
  return { ok: true, amount: amountCents / 100, amountCents, cnyCents, rate: r, shares: allocateShare(cnyCents, split) };
}

/** 兼容导出：测试与外部使用的预览接口。 */
export function previewExpense({ amount, currency, rate, splitBetween }) {
  const v = validateExpenseInput({ amount, currency, rate, splitBetween });
  return v.ok ? { cnyCents: v.cnyCents, shares: v.shares } : null;
}

/** 校验日期是否真实存在（拒绝 2027-02-29 这类自动进位日期）。 */
export function isValidCalendarDate(ymd) {
  if (typeof ymd !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return false;
  const [y, m, d] = ymd.split("-").map(Number);
  if (y < 2020 || y > 2100) return false;
  const dt = new Date(0);
  dt.setUTCFullYear(y, m - 1, d); dt.setUTCHours(0, 0, 0, 0);
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * 行程「当天安排」解析：严格校验行数与行内时间，不静默截断。
 * 支持 08:30｜早餐 / 8:05 | 地铁 / 7:30 - 出门；无分隔符的行作为纯文字提醒（不强行填时间）。
 */
export function parseScheduleInput(text) {
  const lines = String(text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > 30) return { ok: false, error: `当天安排最多 30 条（当前 ${lines.length} 条），请先合并删减后再保存` };
  const items = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length > 200) return { ok: false, error: `第 ${i + 1} 行内容太长，请压缩到一行以内` };
    // 一旦包含时间分隔意图（｜ 或 |），就必须是合法时间。
    if (line.includes("｜") || line.includes("|") || /^(\d{1,2}[:：]\d{1,2})\s*[-—]\s*/.test(line)) {
      const m = /^(\d{1,2})[:：](\d{1,2})\s*(?:[｜|]|\s*[-—])\s*(.+)$/.exec(line);
      if (!m) return { ok: false, error: `第 ${i + 1} 行格式不对，建议写成「08:30｜安排内容」` };
      const hh = Number(m[1]), mm = Number(m[2]);
      if (hh > 23 || mm > 59) return { ok: false, error: `第 ${i + 1} 行的时间「${m[1]}:${m[2]}」无效，请在 00:00–23:59 之间` };
      const content = m[3].trim();
      if (!content) return { ok: false, error: `第 ${i + 1} 行只有时间、没有安排内容` };
      if (Array.from(content).length > 180) return { ok: false, error: `第 ${i + 1} 行安排内容超过 180 字，请精简` };
      items.push({ time: `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`, text: content });
    } else {
      if (Array.from(line).length > 180) return { ok: false, error: `第 ${i + 1} 行超过 180 字，请精简` };
      items.push({ time: "", text: line });
    }
  }
  return { ok: true, items };
}
