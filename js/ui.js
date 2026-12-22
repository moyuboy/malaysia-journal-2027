// 无副作用展示工具 + 安全基础。业务控制器不重复定义这些规则。
export const LUNAR = Object.freeze({
  "2027-02-01": "腊月廿五", "2027-02-02": "腊月廿六", "2027-02-03": "腊月廿七", "2027-02-04": "腊月廿八",
  "2027-02-05": "除夕", "2027-02-06": "正月初一", "2027-02-07": "正月初二", "2027-02-08": "正月初三",
  "2027-02-09": "正月初四", "2027-02-10": "正月初五",
});
export const WEEKDAYS = Object.freeze(["周日", "周一", "周二", "周三", "周四", "周五", "周六"]);
export const ROUTE = Object.freeze(["上海", "槟城", "兰卡威", "吉隆坡", "上海"]);
export const CITY_THEMES = Object.freeze({
  "槟城": { color: "#9B452B", soft: "#F8EBE4", group: "#A45134" },
  "兰卡威": { color: "#115E5D", soft: "#E1F1ED", group: "#1B7B75" },
  "吉隆坡": { color: "#7D5718", soft: "#F9F0DA", group: "#91651E" },
  "上海": { color: "#355E70", soft: "#E7F0F4", group: "#3D6B7E" },
});
export const FALLBACK_THEME = Object.freeze({ color: "#365E5E", soft: "#E8F1EF", group: "#3E7070" });

export function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}
export function icon(name, cls = "") {
  return `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}

export function parseYmd(ymd) {
  const [y, m, d] = String(ymd || "").split("-").map(Number);
  const dt = new Date(0);
  dt.setFullYear(y || 2027, (m || 1) - 1, d || 1);
  dt.setHours(0, 0, 0, 0);
  return dt;
}
export function ymdOf(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
export function dateShort(ymd, { withYear = false } = {}) {
  const d = parseYmd(ymd);
  const prefix = withYear || d.getFullYear() !== new Date().getFullYear() ? `${d.getFullYear()}年` : "";
  return `${prefix}${d.getMonth() + 1}月${d.getDate()}日`;
}
export function weekdayOf(ymd) { return WEEKDAYS[parseYmd(ymd).getDay()]; }
export function initials(name) { return Array.from(String(name || "人").trim())[0] || "人"; }
// 城市名来自用户可编辑的行程数据，必须只认自有键：constructor/__proto__ 等原型属性不能命中主题。
export function getTheme(day) {
  const city = day?.city;
  return typeof city === "string" && Object.hasOwn(CITY_THEMES, city) ? CITY_THEMES[city] : FALLBACK_THEME;
}
export function getLunar(ymd) {
  return typeof ymd === "string" && Object.hasOwn(LUNAR, ymd) ? LUNAR[ymd] : "";
}
export function prefersReducedMotion() {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}
