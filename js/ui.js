// 无副作用的展示工具：HTML 转义、图标、日期与主题。业务控制器不重复定义这些规则。
import { CATEGORIES } from "./finance.js";

export const LUNAR = Object.freeze({
  "2027-02-01": "腊月廿五", "2027-02-02": "腊月廿六", "2027-02-03": "腊月廿七", "2027-02-04": "腊月廿八",
  "2027-02-05": "除夕", "2027-02-06": "正月初一", "2027-02-07": "正月初二", "2027-02-08": "正月初三",
  "2027-02-09": "正月初四", "2027-02-10": "正月初五",
});
export const WEEKDAYS = Object.freeze(["周日", "周一", "周二", "周三", "周四", "周五", "周六"]);
export const ROUTE = Object.freeze(["上海", "槟城", "兰卡威", "吉隆坡", "上海"]);
export const CITY_THEMES = Object.freeze({
  "槟城": { color: "#B55C3E", soft: "#F8EBE4", group: "#C36A4C" },
  "兰卡威": { color: "#137977", soft: "#E1F1ED", group: "#2A9189" },
  "吉隆坡": { color: "#A57828", soft: "#F9F0DA", group: "#BA8937" },
  "上海": { color: "#436E80", soft: "#E7F0F4", group: "#527E92" },
});
export const FALLBACK_THEME = Object.freeze({ color: "#426F70", soft: "#E8F1EF", group: "#478382" });

export function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}
export function icon(name, cls = "") {
  return `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}
export function parseYmd(ymd) {
  const [y, m, d] = String(ymd || "").split("-").map(Number);
  return new Date(y || 2027, (m || 1) - 1, d || 1);
}
export function ymdOf(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
export function dateShort(ymd) {
  const d = parseYmd(ymd);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}
export function weekdayOf(ymd) { return WEEKDAYS[parseYmd(ymd).getDay()]; }
export function initials(name) { return Array.from(String(name || "人").trim())[0] || "人"; }
export function getTheme(day) { return CITY_THEMES[day?.city] || FALLBACK_THEME; }
export function getCategory(name) { return CATEGORIES.find((c) => c.name === name) || CATEGORIES[CATEGORIES.length - 1]; }
