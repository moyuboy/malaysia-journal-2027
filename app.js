import {
  CATEGORIES, CURRENCY_META, currencyOf, formatMoney, formatCny,
  computeLedger, validateExpenseInput, isValidCalendarDate, parseScheduleInput,
} from "./js/finance.js?v=20261225d";
import {
  esc, icon, parseYmd, dateShort, weekdayOf, initials, getTheme, getLunar, prefersReducedMotion,
} from "./js/ui.js?v=20261225d";
import {
  MOODS, moodOf, ymdLocal, isValidYmd, listTripDates, tripPhase, compareTripsForHome,
  getNextFlight, getPendingStays, getDayView, daysBetween, tripStats,
} from "./js/v2-model.js?v=20261225d";
import { createApiClient } from "./js/api.js?v=20261225d";
import { daySnapshot, expenseSnapshot, noteSnapshot, peopleSnapshot, photoMetaSnapshot } from "./js/conflict.js?v=20261225d";
import { attachStableScheduleIds, scheduleCheckinImpact } from "./js/schedule-identity.js?v=20261225d";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const API_BASE = (window.TRIP_CONFIG && window.TRIP_CONFIG.apiBase) || "";
const TOKEN_KEY = "my2027journal.token";
const MEMBER_KEY = "my2027journal.member";
const MAX_FILES_PER_BATCH = 20;
const HOME_HASH = "#/trips";
const LEGACY_TRIP_ID = "malaysia2027";
const TRIP_TABS = ["overview", "itinerary", "days", "ledger", "photos"];
const APP_BUILD = "20261225d"; // 与 index.html 的 ?v=、sw.js 的 VERSION 同步递增（见 README）

const api = createApiClient({ baseUrl: API_BASE, getToken: () => token });

/* ---------------- 会话与状态（每个字段尽量单一职责） ---------------- */
/** 新标签页优先用 sessionStorage；浏览器重启/新会话则回退 localStorage，兑现「记住设备，免重发链接」。 */
function readStoredToken() {
  try { return sessionStorage.getItem(TOKEN_KEY) || localStorage.getItem(TOKEN_KEY) || ""; } catch (_) { return ""; }
}
let token = window.__BOOT_TOKEN__ || readStoredToken();
if (window.__BOOT_TOKEN__) { try { delete window.__BOOT_TOKEN__; } catch (_) {} }

let space = null;                 // { id, name, rev }
let tripList = [];                // 总站 summaries
let tripListSignature = "";
let activeTripId = "";            // 仅子行程页有值
let state = null;                 // { trip } 当前 trip 的最新快照
let currentRev = 0;               // 仅当前 trip 的 rev
let route = { name: "home" };     // { name:"home" } | { name:"trip", tripId, tab, date }
let viewEpoch = 0;                // 切换 trip / 回总站 / 重登时自增，所有异步回调必须比对
let bootSeq = 0;
let lastRenderedTab = "";
let lastRenderedTrip = "";
let homeNotice = "";

let cityFilter = "全部";
let ledgerFilters = { category: "全部", payer: "全部" };
let scrollByTab = { overview: 0, itinerary: 0, days: 0, ledger: 0, photos: 0 };
let photoGroupMode = "day";
let selectedCategory = "餐饮";
let isMutating = false;
let creatingTrip = false;
let syncTimer = null;
let syncInFlight = false;
let pollAbort = null;
let lastSyncNoticeAt = 0;
let calendarWarned = false;

let dialogSeq = 0;
const dialogSession = new Map(); // dialogId -> sessionToken（每次打开 +1；关闭 +1 使在飞请求失效）

let selectedFiles = [];
let pickUrls = [];
let uploadBusy = false;
let uploadAbort = null;
let selectedPhotosForRetry = null; // 本批次失败/未完成文件队列
let rateCache = {}; // 本次记账弹窗内按币种暂存的汇率，防止切走再切回被覆盖
let rateCacheLastCode = ""; // 汇率输入框当前值对应的币种，切币种时据此回存旧汇率

let editingDayId = null;
let editingExpenseId = null;
let editingPhotoId = null;
let editingDaySchedule = [];
let lastTrigger = null; // 记录触发弹窗的 DOM 目标，关闭后恢复焦点
let lastTriggerKey = null; // 触发入口的稳定标识（哪条账/哪一天/哪张照片），重绘后据此找回新节点
let restoreFocusTimer = null;
const dialogBases = new Map(); // dialogId -> 打开时的可编辑内容快照
const conflictOverrides = new Map(); // dialogId -> 用户明确确认覆盖的远端内容快照

// 每日小记草稿：key = `${tripId}:${date}` → { note, mood, dirty }。只存在当前页面内存，切换 trip/日期不污染。
const drafts = new Map();
let dailyNotice = "";
let lastDailyStripKey = "";

// 设备本地署名身份（不是 token、不是登录、不是权限）
let activeMemberId = readStoredMember();
function readStoredMember() { try { return localStorage.getItem(MEMBER_KEY) || ""; } catch (_) { return ""; } }
let memberResolver = null;

// 签名 URL 缓存：{ url, fetchedAt }；有效期按后端 600s 提前 120s 过期。切换 trip 时清空。
const photoUrls = new Map();
const photoRetryCount = new Map();
let mediaObserver = null;
let photoRenderSignature = "";
let activeMediaRequests = 0;
const mediaQueue = [];
const PHOTO_RETRY_LIMIT = 2; // 失败后最多自动重试 2 次（首次 + 2 次重试 = 3 次尝试）
const PHOTO_RETRY_DELAY_MS = 800;

let confirmResolver = null;
let lockBodyScrollY = null;

/* ---------------- 时间与展示工具 ---------------- */
const pad2 = (n) => String(n).padStart(2, "0");
/** 测试钩子：window.__TRIP_NOW__ 可传 Date / 毫秒 / ISO 字符串；默认真实本地时间。 */
function nowDate() {
  const raw = window.__TRIP_NOW__;
  if (raw !== undefined && raw !== null && raw !== "") {
    try { const d = raw instanceof Date ? raw : new Date(raw); if (!Number.isNaN(d.getTime())) return d; } catch (_) {}
  }
  return new Date();
}
function todayYmd() { return ymdLocal(nowDate()); }
function ymdParts(ymd) { return [Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)), Number(ymd.slice(8, 10))]; }
function addDaysYmd(ymd, n) {
  if (!isValidYmd(ymd)) return "";
  const dt = new Date(Date.UTC(...ymdParts(ymd)));
  dt.setUTCDate(dt.getUTCDate() + n);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}
function fmtDot(ymd) {
  if (!isValidYmd(ymd)) return "";
  const [y, m, d] = ymdParts(ymd);
  return `${y}.${pad2(m)}.${pad2(d)}`;
}
function fmtMd(ymd) {
  if (!isValidYmd(ymd)) return "";
  const [, m, d] = ymdParts(ymd);
  return `${m}月${d}日`;
}
function fmtSlash(ymd) {
  if (!isValidYmd(ymd)) return "";
  const [, m, d] = ymdParts(ymd);
  return `${m}/${d}`;
}
function fmtCnyShort(cents) { return formatMoney(Number.isFinite(cents) ? cents : 0, "CNY", { compact: true }); }
function fmtLocalTime(iso) {
  const d = new Date(iso || "");
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function fmtClock(iso) {
  const d = new Date(iso || "");
  if (Number.isNaN(d.getTime())) return "";
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function tripTotalDays(trip) {
  const n = daysBetween(trip?.startDate, trip?.endDate);
  return n == null ? 0 : n + 1;
}
function tripRangeText(trip) {
  const start = trip?.startDate, end = trip?.endDate;
  if (!isValidYmd(start) || !isValidYmd(end)) return "日期待定";
  const a = parseYmd(start), b = parseYmd(end);
  const sameYear = a.getFullYear() === b.getFullYear();
  const left = `${a.getFullYear()}.${pad2(a.getMonth() + 1)}.${pad2(a.getDate())}`;
  const right = sameYear ? `${pad2(b.getMonth() + 1)}.${pad2(b.getDate())}` : `${b.getFullYear()}.${pad2(b.getMonth() + 1)}.${pad2(b.getDate())}`;
  return `${left} – ${right}`;
}

const PHASE_LABEL = { upcoming: "计划中", active: "进行中", completed: "已完成", archived: "已归档" };
function phaseInfo(trip) {
  const today = todayYmd();
  const phase = tripPhase(trip, today);
  const total = tripTotalDays(trip);
  let detail = "";
  if (phase === "upcoming") detail = `距出发 ${Math.max(0, daysBetween(today, trip.startDate) ?? 0)} 天`;
  else if (phase === "active") detail = `第 ${Math.max(1, (daysBetween(trip.startDate, today) ?? 0) + 1)} 天 / 共 ${total} 天`;
  else if (phase === "completed") detail = total > 0 ? `共 ${total} 天 · 已珍藏` : "已完成";
  else detail = "已归档 · 只读";
  return { phase, label: PHASE_LABEL[phase] || "旅行", detail, today, total };
}
function statsOf(trip) { return tripStats(trip || {}); }
function isMalaysiaTrip(trip) {
  return trip?.id === LEGACY_TRIP_ID || /马来西亚/.test(String(trip?.destination || ""));
}
function routeStops(trip, limit = 6) {
  const days = Array.isArray(trip?.days) ? trip.days.slice().sort((a, b) => String(a.date).localeCompare(String(b.date))) : [];
  const stops = [];
  for (const day of days) {
    const city = String(day?.city || "").trim();
    if (city && stops[stops.length - 1] !== city) stops.push(city);
  }
  if (stops.length > limit) return [...stops.slice(0, limit), "…"];
  return stops;
}
function routeLineHtml(trip, { limit = 6, light = false } = {}) {
  let stops = routeStops(trip, limit);
  if (!stops.length) {
    const dest = String(trip?.destination || "").trim();
    if (!dest) return "";
    stops = [dest];
  }
  return `<div class="route-line${light ? " route-line-light" : ""}" aria-label="旅行路线">${stops.map((s) => `<span class="route-stop"><span class="stop-dot"></span>${esc(s)}</span>`).join("")}</div>`;
}

/* ---------------- 基础工具 ---------------- */
const PERSON_TEXT_COLORS = { me: "#A84324", sister: "#0E5E5B", companion: "#7C5414" };
function getPerson(id) {
  const p = (state?.trip?.participants || []).find((x) => x.id === id) || { id, name: "成员", color: "#647772", soft: "#EDF1EE" };
  return { ...p, textColor: PERSON_TEXT_COLORS[id] || "#35524D" };
}
function getCategory(name) {
  return CATEGORIES.find((c) => c.name === name) || { name: name || "其他", glyph: "记", color: "#515B50", soft: "#EEF0EB" };
}
function getPeopleLabel() {
  const ps = state?.trip?.participants || [];
  return ps.length === 2 ? `${ps[0].name}和${ps[1].name}` : "我们";
}
function isArchived() { return state?.trip?.status === "archived"; }
function isMobileViewport() { return window.matchMedia("(max-width: 720px)").matches; }
function isStandaloneMode() {
  try { return navigator.standalone === true || window.matchMedia("(display-mode: standalone)").matches === true; } catch (_) { return false; }
}
/**
 * 主屏幕 Web App 的本地存储与 Safari 分离，首次在 Web App 中打开时读不到 Safari 里的邀请 token。
 * 允许粘贴完整邀请链接（#k= / #invite=）或 20–200 位 URL 安全 token；这里只提取，不记录、不放进地址栏。
 */
function extractInviteToken(raw) {
  let text = String(raw == null ? "" : raw).replace(/[\u200B-\u200D\uFEFF]/g, "").trim();
  if (!text) return "";
  const urlMatch = text.match(/https?:\/\/[^\s<>"']+/i);
  if (urlMatch) {
    try { text = new URL(urlMatch[0]).hash || ""; } catch (_) { return ""; }
  }
  const m = /(?:^|[#&])(?:k|invite)=([A-Za-z0-9_%-]{20,300})/.exec(text);
  let candidate = m ? m[1] : text;
  try { candidate = decodeURIComponent(candidate); } catch (_) { /* keep raw; validation below decides */ }
  return /^[A-Za-z0-9_-]{20,200}$/.test(candidate) ? candidate : "";
}
/** 只在主屏幕 Web App 没有可用 token 时展示邀请关联表单；普通 Safari / 桌面不显示。 */
function setGateImport(visible, error = "") {
  const form = $("#gateImportForm");
  if (!form) return;
  form.classList.toggle("hidden", !visible);
  $("#gate")?.classList.toggle("has-import", !!visible);
  const input = $("#gateInviteInput");
  const err = $("#gateInviteError");
  if (err) { err.textContent = error; err.classList.toggle("hidden", !error); }
  if (input) {
    input.setAttribute("aria-invalid", error ? "true" : "false");
    if (!visible) input.value = "";
  }
}
function prefersMotionSafeBehavior() { return prefersReducedMotion() || isMobileViewport() ? "auto" : "smooth"; }
/** 弹窗打开后浏览器自动聚焦输入框时，不应顺带滚动整张页面（iOS Safari 尤其敏感）。 */
function focusQuietly(el) { if (!el) return; try { el.focus({ preventScroll: true }); } catch (_) { el.focus(); } }

/**
 * 弹窗内的报错必须用内联提示：普通 fixed toast 在 <dialog> 的 top layer 下会被完全遮挡。
 * 无弹窗打开时走全局 toast，且全局 toast 自动避开底部导航安全区。
 */
function notify(message, type = "success", dialogId = null) {
  const activeDialog = dialogId ? document.getElementById(dialogId) : $$("dialog[open]").filter((d) => d.id !== "confirmDialog").pop();
  const mapped = activeDialog ? ({ dayDialog: "#dayAlert", expenseDialog: "#expenseAlert", peopleDialog: "#peopleAlert", shareDialog: "#shareAlert", photoUploadDialog: "#photoAlert", photoViewDialog: "#photoViewAlert", newTripDialog: "#newTripAlert" })[activeDialog.id] : null;
  const alertEl = mapped ? $(mapped) : null;
  if (alertEl) {
    alertEl.textContent = message;
    alertEl.classList.remove("hidden");
    alertEl.classList.toggle("alert-success", type === "success");
    alertEl.setAttribute("role", type === "error" ? "alert" : "status");
    alertEl.scrollIntoView({ block: "nearest", behavior: prefersMotionSafeBehavior() });
  }
  if (!alertEl || type === "success") {
    const el = $("#toast");
    el.textContent = message;
    el.className = "toast show" + (type === "error" ? " error" : "");
    clearTimeout(notify._t);
    notify._t = setTimeout(() => { el.className = "toast"; }, type === "error" ? 4200 : 2800);
  }
}
function clearAlert(dialogId) {
  const map = { dayDialog: "#dayAlert", expenseDialog: "#expenseAlert", peopleDialog: "#peopleAlert", shareDialog: "#shareAlert", photoUploadDialog: "#photoAlert", photoViewDialog: "#photoViewAlert", newTripDialog: "#newTripAlert" };
  const sel = map[dialogId];
  const el = sel ? $(sel) : null;
  if (el) { el.textContent = ""; el.classList.add("hidden"); el.classList.remove("alert-success"); el.setAttribute("role", "alert"); }
}

function setSync(mode, customText = "") {
  const pill = $("#syncPill"), text = $("#syncText");
  if (!pill || !text) return;
  pill.classList.remove("offline", "syncing", "error");
  const map = { syncing: ["syncing", "保存中"], error: ["error", "未保存"], offline: ["offline", "离线"], synced: ["", "已同步"] };
  const [cls, label] = map[mode] || ["", mode];
  if (cls) pill.classList.add(cls);
  text.textContent = customText || label;
}

function lockBody() {
  $("#shell")?.setAttribute("inert", "");
  if (lockBodyScrollY === null) {
    lockBodyScrollY = window.scrollY;
    document.body.classList.add("modal-open");
    document.body.style.top = `-${lockBodyScrollY}px`;
  }
}
function unlockBody() {
  $("#shell")?.removeAttribute("inert");
  if (lockBodyScrollY !== null) {
    const y = lockBodyScrollY;
    lockBodyScrollY = null;
    document.body.classList.remove("modal-open");
    document.body.style.top = "";
    scrollToInstant(y);
  }
}
function syncModalLockClass() {
  const anyOpen = $$("dialog[open]").length > 0;
  if (anyOpen) lockBody(); else unlockBody();
}

/* ---------------- 弹窗会话生命周期 ---------------- */
function openDialog(id, trigger = null) {
  const d = document.getElementById(id);
  if (!d) return 0;
  if (trigger) lastTrigger = trigger;
  else {
    const active = document.activeElement;
    if (active && active !== document.body) lastTrigger = active;
  }
  lastTriggerKey = describeFocusTrigger(lastTrigger);
  const s = ++dialogSeq;
  dialogSession.set(id, s);
  clearAlert(id);
  if (!d.open) { lockBody(); d.showModal(); }
  syncModalLockClass();
  return s;
}
function closeDialog(id, { force = false } = {}) {
  const d = document.getElementById(id);
  if (!d || !d.open) return true;
  if (id === "memberDialog") { // 轻选择没有脏数据，直接关闭并让等待方得到"未选择"
    dialogSession.set(id, ++dialogSeq);
    d.close();
    syncModalLockClass();
    return true;
  }
  if (!force && isDialogDirty(id)) {
    askConfirm("放弃未保存的修改？", "当前弹窗里的改动还没有保存，关闭后这些输入会丢失。", "放弃修改").then((ok) => { if (ok) closeDialog(id, { force: true }); });
    return false;
  }
  dialogSession.set(id, ++dialogSeq); // 使挂在旧会话上的 await 回调失效，绝不误关新弹窗。
  d.close();
  syncModalLockClass();
  return true;
}
function isCurrentDialogSession(id, session, expectedTargetId = undefined) {
  const d = document.getElementById(id);
  return d?.open && dialogSession.get(id) === session && (expectedTargetId === undefined || currentTargetIdFor(id) === expectedTargetId);
}
function currentTargetIdFor(id) {
  if (id === "dayDialog") return editingDayId;
  if (id === "expenseDialog") return editingExpenseId;
  if (id === "photoViewDialog") return editingPhotoId;
  return null;
}
/** 触发入口的稳定描述：列表重绘后仍能按数据 id 找回「同一条账 / 同一天 / 同一张照片」的新入口。 */
function describeFocusTrigger(el) {
  const ds = el?.dataset;
  if (!ds) return null;
  if (ds.editExpense) return { kind: "expense", id: ds.editExpense };
  if (ds.editDay) return { kind: "day", id: ds.editDay, mobile: el.classList?.contains("mobile-edit") === true };
  if (ds.photoId) return { kind: "photo", id: ds.photoId };
  if (el.id) return { kind: "id", id: el.id };
  return null;
}
function isVisibleFocusTarget(el) {
  return Boolean(el && document.contains(el) && el.getClientRects().length > 0);
}
function findFocusTargetByKey(key) {
  if (!key?.id) return null;
  let candidates = [];
  if (key.kind === "expense") candidates = $$(".expense-row[data-edit-expense]").filter((el) => el.dataset.editExpense === key.id);
  else if (key.kind === "day") candidates = $$("[data-edit-day]").filter((el) => el.dataset.editDay === key.id);
  else if (key.kind === "photo") candidates = $$("[data-photo-id]").filter((el) => el.dataset.photoId === key.id);
  else if (key.kind === "id") { const el = document.getElementById(key.id); candidates = el ? [el] : []; }
  if (key.kind === "day") {
    const sameRole = candidates.find((el) => el.classList.contains("mobile-edit") === key.mobile && isVisibleFocusTarget(el));
    if (sameRole) return sameRole;
  }
  return candidates.find(isVisibleFocusTarget) || null;
}
function restoreFocusSoon() {
  clearTimeout(restoreFocusTimer);
  const scheduledToken = token;
  restoreFocusTimer = setTimeout(() => {
    restoreFocusTimer = null;
    if (scheduledToken !== token || $$("dialog[open]").length) return;
    if (!state || $("#shell")?.classList.contains("hidden")) return; // 会话已失效时不和邀请门抢焦点
    // 1) 原触发节点还在且可见（页头按钮 / FAB / 未被重绘的条目）：直接还原。
    if (isVisibleFocusTarget(lastTrigger)) { lastTrigger.focus({ preventScroll: true }); return; }
    // 2) 原节点被列表重绘替换：按数据 id 找「同一条」的新编辑入口，而不是随便挑第一个。
    const keyed = findFocusTargetByKey(lastTriggerKey);
    if (keyed) { keyed.focus({ preventScroll: true }); return; }
    // 3) 原条目已被删除或入口已消失：才回退到当前可见的第一个编辑入口 / 标题 / 主区域。
    const fallback = $$(".day-edit, .mobile-edit, .expense-row[data-edit-expense], .photo-card[data-photo-id]").find(isVisibleFocusTarget)
      || $$(".section-heading h2").find(isVisibleFocusTarget) || $("#main") || document.body;
    if (fallback) {
      if (fallback !== document.body) fallback.setAttribute("tabindex", "-1");
      fallback.focus({ preventScroll: true });
    }
  }, 30);
}
function isDialogDirty(id) {
  if (id === "photoUploadDialog") {
    if (uploadBusy) return true;
    return selectedFiles.length > 0;
  }
  const dialog = document.getElementById(id);
  return dialog?.dataset.dirty === "1";
}
function markDirty(e) {
  const dialog = e.target.closest("dialog");
  if (dialog) dialog.dataset.dirty = "1";
}
function markClean(dialogId) { const d = document.getElementById(dialogId); if (d) d.dataset.dirty = "0"; }

/* ---------------- 署名身份（仅本机，不是权限） ---------------- */
function validMemberId(id) { return (state?.trip?.participants || []).some((p) => p.id === id) ? id : ""; }
function currentMemberId() { return validMemberId(activeMemberId); }
function setMember(id) {
  activeMemberId = validMemberId(id) || "";
  try { if (activeMemberId) localStorage.setItem(MEMBER_KEY, activeMemberId); } catch (_) {}
}
function renderMemberChoices() {
  const host = $("#memberChoices");
  if (!host) return;
  const ps = state?.trip?.participants || [];
  host.innerHTML = ps.map((p) => `<button type="button" class="member-choice" data-pick-member="${esc(p.id)}" style="--person:${esc(p.color || "#176c69")};--person-soft:${esc(p.soft || "#E6F4F2")}"><span class="avatar" aria-hidden="true" style="background:${esc(p.color || "#176c69")}">${esc(initials(p.name))}</span><span><b>我是 ${esc(p.name)}</b><small>以这个身份在打卡、账本、小记和照片上署名</small></span>${icon("arrow")}</button>`).join("");
}
function ensureMember() {
  const existing = currentMemberId();
  if (existing) { if (existing !== activeMemberId) setMember(existing); return Promise.resolve(existing); }
  const ps = state?.trip?.participants || [];
  if (!ps.length) return Promise.resolve(null);
  if (ps.length === 1) { setMember(ps[0].id); renderMemberSwitch(); return Promise.resolve(ps[0].id); }
  if (memberResolver) { const prev = memberResolver; memberResolver = null; prev(null); }
  renderMemberChoices();
  return new Promise((resolve) => {
    memberResolver = resolve;
    openDialog("memberDialog", document.activeElement);
    setTimeout(() => focusQuietly($("#memberChoices button")), 40);
  });
}
function resolveMemberPick(id) {
  const resolver = memberResolver;
  memberResolver = null;
  if (id) { setMember(id); renderMemberSwitch(); }
  if ($("#memberDialog")?.open) closeDialog("memberDialog", { force: true });
  if (resolver) resolver(id || null);
}
function renderMemberSwitch() {
  const host = $("#memberSwitch");
  if (!host) return;
  const ps = state?.trip?.participants || [];
  if (!ps.length) { host.innerHTML = `<span class="member-note">没有成员资料</span>`; return; }
  host.innerHTML = `<span class="member-label">我是</span>` + ps.map((p) => {
    const active = activeMemberId === p.id && validMemberId(p.id) === p.id;
    return `<button type="button" class="member-pill${active ? " active" : ""}" data-member-id="${esc(p.id)}" aria-pressed="${active}" title="只是本机署名，不是权限"><span class="avatar" aria-hidden="true" style="background:${esc(p.color || "#176c69")}">${esc(initials(p.name))}</span><span>${esc(p.name)}</span></button>`;
  }).join("") + `<span class="member-note">仅本机署名，不是权限</span>`;
}

/* ---------------- 鉴权与启动（带代次保护，防旧 token 迟到 401 清新 token） ---------------- */
function clearLocalTokenIfMatches(expected) {
  try {
    if (localStorage.getItem(TOKEN_KEY) === expected) localStorage.removeItem(TOKEN_KEY);
    if (sessionStorage.getItem(TOKEN_KEY) === expected) sessionStorage.removeItem(TOKEN_KEY);
  } catch (_) {}
}
function persistToken(value) {
  try { sessionStorage.setItem(TOKEN_KEY, value); } catch (_) {}
  try { localStorage.setItem(TOKEN_KEY, value); } catch (_) {}
}
function closeAllDialogsForce() {
  if (confirmResolver) { const r = confirmResolver; confirmResolver = null; r(false); }
  if (memberResolver) { const r = memberResolver; memberResolver = null; r(null); }
  for (const d of $$("dialog[open]")) { dialogSession.set(d.id, ++dialogSeq); d.close(); }
  syncModalLockClass();
}
/** 清空所有与当前 trip/会话绑定的 DOM、图片缓存、上传与渲染签名。切换 trip / 回总站 / 失效时调用。 */
function clearSensitiveCache() {
  photoUrls.clear();
  photoRetryCount.clear();
  dialogBases.clear();
  conflictOverrides.clear();
  for (const img of $$("img[data-photo-src]")) clearPhotoRetryTimer(img);
  clearMediaQueue();
  clearPhotoPick();
  editingDayId = editingExpenseId = editingPhotoId = null;
  editingDaySchedule = [];
  lastTrigger = lastTriggerKey = null;
  if (uploadAbort) { try { uploadAbort.abort(); } catch (_) {} }
  uploadAbort = null;
  uploadBusy = false;
  const shareInput = $("#shareLinkInput"); if (shareInput) shareInput.value = "";
  const viewImg = $("#photoViewImg"); if (viewImg) viewImg.removeAttribute("src");
  for (const id of ["daysList", "ledgerContent", "photoContent", "overviewContent", "dailyContent", "homeContent"]) {
    const el = document.getElementById(id); if (el) el.innerHTML = "";
  }
  // 渲染签名记录的是「上一次画出来的 DOM」；DOM 被清空后必须一并作废，否则同一份数据重新登录时会被跳过渲染。
  daysSignature = ledgerSignature = "";
  photoRenderSignature = "";
  cityFilter = "全部";
  ledgerFilters = { category: "全部", payer: "全部" };
  photoGroupMode = "day";
  lastRenderedTab = "";
  lastRenderedTrip = "";
  lastDailyStripKey = "";
  dailyNotice = "";
}
/** 离开/切换 trip 时重置全部作用域状态（不改 viewEpoch，由调用方先自增）。 */
function resetTripScopedState() {
  clearTimeout(syncTimer);
  pollAbort?.abort();
  pollAbort = null;
  syncInFlight = false;
  isMutating = false;
  creatingTrip = false;
  closeAllDialogsForce();
  clearSensitiveCache();
  state = null;
  currentRev = 0;
  scrollByTab = { overview: 0, itinerary: 0, days: 0, ledger: 0, photos: 0 };
  lastSyncNoticeAt = 0;
  dailyNotice = "";
}

function onAuthLost(fromToken) {
  clearLocalTokenIfMatches(fromToken || token);
  bootSeq += 1; // 使在飞的 boot / poll 全部作废
  viewEpoch += 1;
  resetTripScopedState();
  token = "";
  tripList = [];
  tripListSignature = "";
  space = null;
  activeTripId = "";
  route = { name: "home" };
  drafts.clear();
  homeNotice = "";
  showGate("这个私人链接已失效或已被重新生成。请让对方打开分享弹窗，把最新链接发给你。", "invalid");
}

function showShell() {
  $("#gate").classList.add("hidden");
  $("#shell").classList.remove("hidden");
}

function showGate(message, kind = "idle") {
  closeAllDialogsForce();
  unlockBody();
  $("#shell").classList.add("hidden");
  $("#gate").classList.remove("hidden");
  $("#gateMessage").textContent = message;
  const standalone = isStandaloneMode();
  setGateImport(standalone && (kind === "idle" || kind === "invalid"));
  const action = $("#gateAction");
  action.innerHTML = "";
  if (kind === "loading") {
    action.innerHTML = `<span class="gate-loader" aria-label="正在打开"></span>`;
  } else if (kind === "retry") {
    const b = document.createElement("button"); b.type = "button"; b.className = "btn btn-ink"; b.textContent = "重新连接";
    b.addEventListener("click", () => boot({ force: true })); action.appendChild(b);
  } else if (kind === "invalid") {
    if (!standalone) {
      const b = document.createElement("button"); b.type = "button"; b.className = "btn btn-line"; b.textContent = "打开新的邀请链接";
      b.addEventListener("click", () => { window.location.href = window.location.pathname + window.location.search; }); action.appendChild(b);
    }
  }
}

function applyTripList(data) {
  const nextTrips = Array.isArray(data?.trips) ? data.trips : [];
  const nextSpace = data?.space && typeof data.space === "object" ? data.space : space;
  const sig = JSON.stringify([nextTrips, nextSpace?.id, nextSpace?.rev]);
  const changed = sig !== tripListSignature;
  tripListSignature = sig;
  tripList = nextTrips;
  space = nextSpace;
  return changed;
}
function syncSummaryFromState() {
  const trip = state?.trip, id = activeTripId;
  if (!trip || !id) return;
  const idx = tripList.findIndex((t) => t.id === id);
  const prev = idx >= 0 ? tripList[idx] : {};
  const stats = tripStats(trip);
  const summary = {
    ...prev,
    id, title: trip.title || prev.title || "未命名旅行", subtitle: trip.subtitle || "", destination: trip.destination || prev.destination || "",
    startDate: trip.startDate || prev.startDate || "", endDate: trip.endDate || prev.endDate || "",
    status: trip.status || "active", archivedAt: trip.archivedAt || null,
    flights: Array.isArray(trip.flights) ? trip.flights : [], stays: Array.isArray(trip.stays) ? trip.stays : [],
    stats, rev: typeof currentRev === "number" ? currentRev : prev.rev || 0,
    updatedAt: trip.updatedAt || prev.updatedAt || "", createdAt: trip.createdAt || prev.createdAt || "",
  };
  if (idx >= 0) tripList[idx] = summary; else tripList.push(summary);
  tripListSignature = JSON.stringify([tripList, space?.id, space?.rev]);
}

async function boot({ force = false } = {}) {
  clearTimeout(syncTimer);
  pollAbort?.abort();
  const seq = ++bootSeq;
  // 支持通过链接 #k= 现场切换邀请码（即使之前已有 token）；token 只落本地，不进路由。
  const m = /^#(?:k|invite)=([^&]+)$/.exec(location.hash || "");
  if (m) {
    try { token = decodeURIComponent(m[1]); } catch (_) { token = m[1]; }
    persistToken(token);
    replaceHash(HOME_HASH);
  }
  if (!token) {
    showGate(isStandaloneMode()
      ? "这个主屏幕入口还没有关联邀请。粘贴原邀请链接，就能继续打开你们的手记。"
      : "打开你们专属的邀请链接，就能一起写下每一趟旅行。");
    return;
  }
  try { localStorage.setItem(TOKEN_KEY, token); } catch (_) {} // 首次打开后记住设备，免每次重发链接
  if (!tripList.length && !state) showGate("正在打开只属于你们的旅行手记…", "loading");
  setSync("syncing", "连接中");
  viewEpoch += 1;
  resetTripScopedState();
  activeTripId = "";
  route = { name: "home" };
  homeNotice = "";
  try {
    const { data, reqToken } = await api.listTrips();
    if (seq !== bootSeq || reqToken !== token) return; // 过期响应直接丢弃
    applyTripList(data);
    showShell();
    await applyHashRoute();
    schedulePoll();
  } catch (err) {
    if (seq !== bootSeq) return;
    if (err.status === 401) { onAuthLost(token); return; }
    setSync("offline");
    if (!tripList.length) showGate(err.message || "暂时连不上这本手记，检查网络后再试一次。", "retry");
  }
}

function schedulePoll(ms) {
  clearTimeout(syncTimer);
  if (!token) return;
  const delay = ms !== undefined ? ms : (route.name === "home" ? 12000 : 3500);
  syncTimer = setTimeout(() => { poll(); }, delay);
}
async function poll() {
  if (!token || syncInFlight) return;
  if (document.hidden || isMutating || uploadBusy || creatingTrip) { schedulePoll(2000); return; }
  const epoch = viewEpoch;
  const pollToken = token;
  syncInFlight = true;
  const controller = new AbortController();
  pollAbort = controller;
  try {
    if (route.name === "home") {
      const { data, reqToken } = await api.listTrips({ signal: controller.signal });
      if (epoch !== viewEpoch || reqToken !== token || pollToken !== token) return;
      if (applyTripList(data) && route.name === "home") renderHome();
      setSync("synced");
    } else if (route.name === "trip" && state) {
      const tripId = activeTripId;
      const { data, reqToken } = await api.getTripState(tripId, { signal: controller.signal });
      if (epoch !== viewEpoch || reqToken !== token || tripId !== activeTripId) return;
      if (data.rev > currentRev) applyState(data, { remote: true });
      else setSync("synced");
    }
  } catch (err) {
    if (err?.code === "ABORTED" || err?.name === "AbortError") return;
    if (epoch !== viewEpoch) return;
    if (err.status === 401) { onAuthLost(pollToken); return; }
    if (err.status === 404 && route.name === "trip") { goHomeWithNotice("没有找到这趟旅行。它可能已被移除，或者不在这把邀请钥匙的范围内。"); return; }
    setSync("offline");
  } finally {
    if (epoch === viewEpoch) {
      syncInFlight = false;
      pollAbort = null;
      schedulePoll();
    }
  }
}

/**
 * 统一 mutation 执行器：返回 { ok, data } 或 null（调用者据此决定是否关弹窗）。
 * 所有请求都显式带当前 tripId；切 trip / 回总站后旧响应一律丢弃。
 */
async function mutate(op, payload, successMessage, dialogId = null) {
  if (!state || !activeTripId) return null;
  if (isArchived()) { notify("这趟旅行已归档，恢复后才能修改。", "error", dialogId); return null; }
  if (isMutating) { notify("正在保存上一条，请稍等一秒", "error", dialogId); return null; }
  const epoch = viewEpoch;
  const tripId = activeTripId;
  const reqToken = token;
  isMutating = true;
  setSync("syncing");
  try {
    const { data } = await api.mutate(tripId, currentRev, op, payload);
    if (epoch !== viewEpoch || tripId !== activeTripId || reqToken !== token) return null;
    applyState(data, { silent: true });
    setSync("synced");
    if (successMessage) notify(successMessage, "success", dialogId);
    return data;
  } catch (err) {
    if (epoch !== viewEpoch) return null;
    if (err.status === 401) { onAuthLost(reqToken); return null; }
    if (err.status === 409) {
      const msg = err.code === "TRIP_ARCHIVED" ? "这趟旅行已归档，恢复后才能修改。" : "对方刚更新了内容，已载入最新版本。请对照后再保存。";
      await refreshAfterConflict(dialogId);
      if (epoch !== viewEpoch) return null;
      if (route.name === "trip" && route.tab === "days") {
        // 冲突后明确展示远端已保存的小记正文（只读对照），本地草稿仍原样留在输入框里。
        const remoteView = getDayView(state.trip, route.date);
        const remoteNote = savedNoteOf(remoteView);
        const remoteMood = moodOf(savedMoodOf(remoteView));
        if (remoteView.log) {
          const preview = remoteNote ? `「${remoteNote.length > 90 ? `${remoteNote.slice(0, 90)}…` : remoteNote}」` : "（正文为空）";
          dailyNotice = `${msg} 远端已保存：${preview}${remoteMood ? ` · 心情「${remoteMood.label}」` : ""}。你的草稿还在，请对照后再决定是否保存。`;
        } else {
          dailyNotice = `${msg} 远端还没有小记。你的草稿还在，请确认后再保存。`;
        }
        renderDaily();
      }
      notify(msg, "error", dialogId);
      return null;
    }
    setSync("error");
    notify(err.message || "保存失败，请重试", "error", dialogId);
    return null;
  } finally {
    if (epoch === viewEpoch) isMutating = false;
  }
}

async function refreshAfterConflict(dialogId) {
  const epoch = viewEpoch, tripId = activeTripId, reqToken = token;
  try {
    const { data, reqToken: returned } = await api.getTripState(tripId);
    if (epoch !== viewEpoch || tripId !== activeTripId || returned !== token || reqToken !== token) return;
    applyState(data, { silent: true });
    reconcileOpenDialogReferences();
    setSync("synced");
  } catch (err) {
    if (epoch !== viewEpoch) return;
    if (err.status === 401) onAuthLost(reqToken);
    else setSync("offline");
  }
}

function applyState(payload, { silent = true, remote = false, noRender = false, forTripId = "" } = {}) {
  if (!payload?.trip) return false;
  if (route.name !== "trip") return false;
  if (forTripId && forTripId !== activeTripId) return false;
  state = { trip: payload.trip };
  currentRev = payload.rev;
  syncSummaryFromState();
  if (!noRender) renderAll();
  if (!silent) setSync("synced");
  if (remote) {
    reconcileOpenDialogReferences(); // 弹窗打开时若关联对象被对方删除，安全回退并提示。
    const now = Date.now();
    if (now - lastSyncNoticeAt > 30000) { lastSyncNoticeAt = now; notify("对方更新了内容，已同步"); }
  }
  return true;
}

function reconcileOpenDialogReferences() {
  if (!state) return;
  const allDates = new Set(listTripDates(state.trip));
  for (const selId of ["#photoDay", "#photoMetaDay"]) {
    const sel = $(selId);
    if (sel && sel.closest("dialog")?.open && sel.value && !allDates.has(sel.value)) {
      populatePhotoDaySelect(sel, "");
      notify("原归属日期已不在旅行里，已改为「不指定日期」，请确认后保存", "error", sel.closest("dialog").id);
    }
  }
  if ($("#dayDialog").open && editingDayId && !state.trip.days.some((d) => d.id === editingDayId)) {
    notify("这条行程刚被另一方删除，保存前请确认要作为新行程添加还是取消。", "error", "dayDialog");
    $("#deleteDayBtn").classList.add("hidden");
  }
  if ($("#expenseDialog").open && editingExpenseId && !state.trip.expenses.some((e) => e.id === editingExpenseId)) {
    notify("这笔账目刚被另一方删除，保存前请确认要作为新账目记一笔还是取消。", "error", "expenseDialog");
    $("#deleteExpenseBtn").classList.add("hidden");
  }
  refreshOpenDialogConflicts();
}

const DIALOG_CONFLICT_INFO = {
  dayDialog: { label: "这一天的安排", confirm: "覆盖这一天", note: "直接保存会覆盖对方刚修改的标题、时间线或提醒。" },
  expenseDialog: { label: "这笔账目", confirm: "覆盖这笔账", note: "直接保存会覆盖对方刚修改的金额、类别、日期或说明。" },
  photoViewDialog: { label: "这张照片的备注", confirm: "覆盖照片备注", note: "直接保存会覆盖对方刚修改的日期、地点或备注。" },
  peopleDialog: { label: "共享成员称呼", confirm: "覆盖称呼", note: "直接保存会覆盖对方刚修改的称呼。" },
};
const DIALOG_FORMS = { dayDialog: "dayForm", expenseDialog: "expenseForm", photoViewDialog: "photoMetaForm", peopleDialog: "peopleForm" };

/** 当前远端实体指纹；目标已删除时返回空串，交给原有的「已删除、另存为新记录」流程。 */
function dialogEntitySnapshot(dialogId) {
  const trip = state?.trip;
  if (!trip) return "";
  if (dialogId === "dayDialog") return editingDayId ? daySnapshot(trip.days?.find((day) => day.id === editingDayId)) : "";
  if (dialogId === "expenseDialog") return editingExpenseId ? expenseSnapshot(trip.expenses?.find((expense) => expense.id === editingExpenseId)) : "";
  if (dialogId === "photoViewDialog") return editingPhotoId ? photoMetaSnapshot(trip.photos?.find((photo) => photo.id === editingPhotoId)) : "";
  if (dialogId === "peopleDialog") return peopleSnapshot(trip.participants);
  return "";
}
function dialogHasConflict(dialogId) {
  const base = dialogBases.get(dialogId);
  const current = dialogEntitySnapshot(dialogId);
  return Boolean(base && current && current !== base && conflictOverrides.get(dialogId) !== current);
}
function conflictHostFor(dialogId) {
  const form = document.getElementById(DIALOG_FORMS[dialogId] || "");
  if (!form) return null;
  let host = form.querySelector(".conflict-panel");
  if (!host) {
    host = document.createElement("div");
    host.className = "conflict-panel hidden";
    host.setAttribute("role", "alert");
    const alertEl = form.querySelector(".modal-alert");
    if (alertEl) form.insertBefore(host, alertEl); else form.querySelector(".modal-foot")?.before(host);
  }
  return host;
}
function hideDialogConflict(dialogId) {
  const host = conflictHostFor(dialogId);
  if (host) { host.classList.add("hidden"); host.replaceChildren(); delete host.dataset.for; }
}
/** 轮询/保存时更新冲突条；同一远端版本只画一次，避免轮询反复重建按钮、打断键盘焦点。 */
function refreshDialogConflict(dialogId) {
  if (!dialogHasConflict(dialogId)) { hideDialogConflict(dialogId); return; }
  const host = conflictHostFor(dialogId);
  const current = dialogEntitySnapshot(dialogId);
  if (!host || host.dataset.for === current) return;
  const info = DIALOG_CONFLICT_INFO[dialogId];
  host.dataset.for = current;
  host.innerHTML = `<p><b>${esc(info.label)}已被另一位成员修改。</b> ${esc(info.note)}</p><div class="conflict-actions"><button type="button" class="btn btn-ink btn-small" data-conflict-action="reload" data-conflict-dialog="${dialogId}">载入最新版本</button><button type="button" class="btn btn-line btn-small" data-conflict-action="overwrite" data-conflict-dialog="${dialogId}">${esc(info.confirm)}</button></div>`;
  host.classList.remove("hidden");
}
function refreshOpenDialogConflicts() {
  for (const id of Object.keys(DIALOG_CONFLICT_INFO)) {
    if (document.getElementById(id)?.open) refreshDialogConflict(id); else hideDialogConflict(id);
  }
}
function reloadDialogFromLatest(dialogId) {
  const key = dialogId === "dayDialog" ? editingDayId : dialogId === "expenseDialog" ? editingExpenseId : dialogId === "photoViewDialog" ? editingPhotoId : null;
  if (dialogId === "peopleDialog") { closeDialog(dialogId, { force: true }); openPeopleModal(); return; }
  if (!key) return;
  closeDialog(dialogId, { force: true });
  if (dialogId === "dayDialog") openDayModal(key);
  else if (dialogId === "expenseDialog") openExpenseModal(key);
  else if (dialogId === "photoViewDialog") void openPhotoView(key);
}
async function handleDialogConflictAction(dialogId, action) {
  if (!state || !Object.hasOwn(DIALOG_CONFLICT_INFO, dialogId)) return;
  const snapshot = dialogEntitySnapshot(dialogId);
  if (!snapshot) return;
  if (action === "reload") { reloadDialogFromLatest(dialogId); return; }
  if (action !== "overwrite" || !dialogHasConflict(dialogId)) return;
  const ok = await askConfirm("用我的版本覆盖？", `${DIALOG_CONFLICT_INFO[dialogId].label}刚被另一位成员修改。确认后，对方的新修改会被你当前表单里的内容替换。`, DIALOG_CONFLICT_INFO[dialogId].confirm);
  if (!ok || !state || dialogEntitySnapshot(dialogId) !== snapshot) { refreshDialogConflict(dialogId); return; }
  conflictOverrides.set(dialogId, snapshot);
  refreshDialogConflict(dialogId);
  document.getElementById(DIALOG_FORMS[dialogId])?.requestSubmit();
}

/* ---------------- 路由：只读写 location.hash，地址始终是 pathname + search + hash ---------------- */
function replaceHash(hash) {
  const h = hash.startsWith("#") ? hash : `#${hash}`;
  history.replaceState(null, "", location.pathname + location.search + h);
}
function tripHash(tripId, tab = "overview", date = "") {
  const id = encodeURIComponent(String(tripId || ""));
  if (tab === "days") return date ? `#/trip/${id}/days/${encodeURIComponent(date)}` : `#/trip/${id}/days`;
  return `#/trip/${id}/${tab}`;
}
function parseRouteFromHash(rawHash = location.hash) {
  const raw = String(rawHash || "").replace(/^#\/?/, "");
  if (raw === "" || raw === "/" || raw === "trips" || raw === "home") return { name: "home" };
  let seg;
  try { seg = raw.split("/").filter(Boolean).map((s) => decodeURIComponent(s)); } catch (_) { return { redirect: HOME_HASH }; }
  if (seg.length === 1 && ["itinerary", "ledger", "photos"].includes(seg[0])) {
    return { redirect: tripHash(LEGACY_TRIP_ID, seg[0]) };
  }
  if (seg[0] === "trip" && seg[1]) {
    const tripId = seg[1];
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/.test(tripId)) return { redirect: HOME_HASH };
    // 子行程默认落点：/trip/:id 统一 replace 到 /overview（不能用 push，避免后退键被中间态卡住）。
    if (seg.length === 2) return { redirect: tripHash(tripId, "overview") };
    const tab = seg[2] || "overview";
    if (tab === "days") {
      if (seg.length > 4) return { redirect: HOME_HASH };
      return { name: "trip", tripId, tab: "days", date: seg[3] || "" };
    }
    if (!["overview", "itinerary", "ledger", "photos"].includes(tab) || seg.length > 3) return { redirect: HOME_HASH };
    return { name: "trip", tripId, tab, date: "" };
  }
  return { redirect: HOME_HASH };
}
function defaultDayFor(trip) {
  const dates = listTripDates(trip);
  if (!dates.length) return "";
  const today = todayYmd();
  if (tripPhase(trip, today) === "active" && dates.includes(today)) return today;
  return dates[0];
}
function normalizeDaysRoute() {
  if (route.name !== "trip" || route.tab !== "days" || route.date) return true;
  if (!state?.trip) return true;
  const d = defaultDayFor(state.trip);
  if (!d) return true;
  route = { ...route, date: d };
  replaceHash(tripHash(route.tripId, "days", d));
  return true;
}

function showView(name) {
  $("#view-home")?.classList.toggle("hidden", name !== "home");
  $("#view-trip")?.classList.toggle("hidden", name !== "trip");
}
function showHome() {
  showView("home");
  document.title = "我的旅行 · 私人旅行手记";
}
function showTrip() {
  showView("trip");
}

function goHomeWithNotice(message) {
  viewEpoch += 1;
  resetTripScopedState();
  activeTripId = "";
  route = { name: "home" };
  homeNotice = message || "";
  replaceHash(HOME_HASH);
  showHome();
  renderHome();
  schedulePoll();
}

async function applyHashRoute({ initial = false } = {}) {
  if (!token) return;
  let r = parseRouteFromHash();
  if (r.redirect) {
    replaceHash(r.redirect);
    r = parseRouteFromHash();
    if (r.redirect) r = { name: "home" };
  }
  if (r.name === "home") {
    // 已认证但没有 hash / 旧 #home / #/ 等统一归一为 #/trips（只改 hash，保留 pathname + search）。
    if (location.hash !== HOME_HASH) replaceHash(HOME_HASH);
    if (route.name === "trip" || activeTripId) {
      viewEpoch += 1;
      resetTripScopedState();
      activeTripId = "";
    }
    route = { name: "home" };
    showHome();
    renderHome();
    schedulePoll();
    if (!initial) void poll(); // 回到总站立刻拉一次最新列表
    return;
  }
  if (activeTripId !== r.tripId) { await loadTrip(r); return; }
  if (!state) return; // 同一 trip 的状态还在加载，loadTrip 完成后会按最新 hash 落地
  const prevKey = tripRenderKey();
  route = r;
  normalizeDaysRoute();
  if (tripRenderKey() !== prevKey) dailyNotice = "";
  renderTripRoute();
}

function tripRenderKey() { return `${activeTripId}|${route.tab}|${route.date || ""}`; }

async function loadTrip(r) {
  const epoch = ++viewEpoch;
  resetTripScopedState();
  activeTripId = r.tripId;
  route = r;
  homeNotice = "";
  showTrip();
  showTripLoading();
  try {
    const { data, reqToken } = await api.getTripState(r.tripId);
    if (epoch !== viewEpoch || reqToken !== token || activeTripId !== r.tripId) return;
    if (!data?.trip) throw new Error("服务返回了非预期的数据格式");
    state = { trip: data.trip };
    currentRev = data.rev;
    syncSummaryFromState();
    const cur = parseRouteFromHash();
    if (cur.redirect) { replaceHash(cur.redirect); }
    const effective = parseRouteFromHash();
    if (effective.name !== "trip" || effective.tripId !== r.tripId) {
      // 加载途中地址已经变化：按最新地址重新落地（状态已就绪但不会误用旧 trip）。
      await applyHashRoute();
      return;
    }
    route = { ...effective, tab: effective.tab };
    normalizeDaysRoute();
    dailyNotice = "";
    renderAll();
    renderTripRoute({ fromLoad: true });
    setSync("synced");
    schedulePoll();
  } catch (err) {
    if (epoch !== viewEpoch) return;
    if (err.status === 401) { onAuthLost(token); return; }
    if (err.status === 404) { goHomeWithNotice("没有找到这趟旅行。它可能已被移除，或者不在这把邀请钥匙的范围内。"); return; }
    setSync("offline");
    showTripLoadError(err.message || "暂时打不开这趟旅行，检查网络后再试一次。");
  }
}

function showTripLoading() {
  renderTripHeader();
  for (const p of $$("#tripPanels > .trip-panel")) p.classList.add("hidden");
  const slot = $("#tripState");
  slot.classList.remove("hidden");
  slot.innerHTML = `<div class="trip-state-card"><span class="gate-loader" aria-hidden="true"></span><p>正在翻开这趟旅行…</p></div>`;
  updateFab(null);
}
function showTripLoadError(message) {
  renderTripHeader();
  for (const p of $$("#tripPanels > .trip-panel")) p.classList.add("hidden");
  const slot = $("#tripState");
  slot.classList.remove("hidden");
  slot.innerHTML = `<div class="trip-state-card"><div class="empty-icon">${icon("route")}</div><h2>暂时打不开这趟旅行</h2><p>${esc(message || "检查网络后再试一次。")}</p><div class="trip-state-actions"><button type="button" class="btn btn-ink" data-action="retry-trip">重新连接</button><a class="btn btn-line" href="#/trips">回到总站</a></div></div>`;
  updateFab(null);
}

/* ---------------- 子行程壳：头部、切换器、成员、Tab ---------------- */
function currentTripHeaderData() {
  if (state?.trip) return { ...state.trip, id: activeTripId };
  const found = tripList.find((t) => t.id === activeTripId);
  return found || { id: activeTripId, title: "正在翻开这趟旅行…", destination: "", startDate: "", endDate: "", status: "active" };
}
function renderTripHeader() {
  if (!activeTripId) return;
  const t = currentTripHeaderData();
  const title = t.title || "未命名旅行";
  const crumb = $("#crumbTrip"); if (crumb) crumb.textContent = title;
  const titleEl = $("#tripShellTitle"); if (titleEl) titleEl.textContent = title;
  const eyebrow = $("#tripShellEyebrow");
  if (eyebrow) eyebrow.textContent = `MY TRAVEL JOURNAL${t.destination ? ` · ${t.destination}` : ""}`;
  const meta = $("#tripShellMeta");
  if (meta) {
    const total = tripTotalDays(t);
    const dates = tripRangeText(t);
    const people = state ? getPeopleLabel() : "";
    meta.textContent = [isValidYmd(t.startDate) && isValidYmd(t.endDate) ? `${dates} · ${total} 天 ${Math.max(0, total - 1)} 晚` : (t.destination || ""), people].filter(Boolean).join(" · ");
  }
  const pill = $("#tripStatusPill");
  if (pill) {
    if (state && isValidYmd(t.startDate) && isValidYmd(t.endDate)) {
      const info = phaseInfo(t);
      pill.className = `status-chip phase-${info.phase}`;
      pill.textContent = `${info.label} · ${info.detail}`;
    } else { pill.className = "status-chip"; pill.textContent = ""; }
  }
  // 切换器：只列未归档 + 当前（归档态仍能打开自己）
  const select = $("#tripSwitcher");
  if (select) {
    const opts = (tripList || []).filter((x) => x && (x.status !== "archived" || x.id === activeTripId));
    if (!opts.some((x) => x.id === activeTripId)) opts.unshift(t);
    select.innerHTML = opts.length
      ? opts.map((x) => `<option value="${esc(x.id)}" ${x.id === activeTripId ? "selected" : ""}>${esc(x.title || "未命名旅行")}${isValidYmd(x.startDate) ? ` · ${esc(fmtDot(x.startDate))}` : ""}</option>`).join("")
      : `<option value="">还没有旅行</option>`;
    select.disabled = opts.length <= 1;
  }
  // 面包屑/返回：#/trips 已是静态 href
  // Tabs（桌面 + 手机底部同一份数据）
  for (const a of $$("[data-trip-tab]")) {
    const tab = a.dataset.tripTab;
    if (!TRIP_TABS.includes(tab)) continue;
    a.setAttribute("href", tab === "days" ? tripHash(activeTripId, "days") : tripHash(activeTripId, tab));
    const active = route.name === "trip" && route.tab === tab;
    a.classList.toggle("active", active);
    if (active) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  }
  renderMemberSwitch();
  const banner = $("#archivedBanner");
  if (banner) {
    if (state?.trip?.status === "archived") {
      banner.classList.remove("hidden");
      banner.innerHTML = `<span>${icon("archive")} 这趟旅行已归档，默认只读。恢复后可以继续记录、编辑与上传。</span><button type="button" class="btn btn-line btn-small" data-action="restore-trip">恢复这趟旅行</button>`;
    } else { banner.classList.add("hidden"); banner.innerHTML = ""; }
  }
  const peopleLbl = $("#peopleMetaLabel"); if (peopleLbl) peopleLbl.textContent = "改称呼";
}

function updateFab(tab) {
  const fab = $("#fabAdd"), lbl = $("#fabLabel");
  if (!fab || !lbl) return;
  const conf = { itinerary: ["加一天", "添加一天行程"], ledger: ["记一笔", "记一笔花费"], photos: ["传照片", "上传照片"] }[tab];
  if (!conf || isArchived() || !state) { fab.classList.add("hidden"); return; }
  fab.classList.remove("hidden");
  lbl.textContent = conf[0];
  fab.title = conf[1];
  fab.removeAttribute("aria-label");
  fab.dataset.tab = tab;
}

function scrollToInstant(y) {
  const root = document.documentElement;
  const prev = root.style.scrollBehavior;
  root.style.scrollBehavior = "auto";
  window.scrollTo(0, Math.max(0, y));
  root.style.scrollBehavior = prev;
}

function renderTripRoute({ fromLoad = false } = {}) {
  if (!state || route.name !== "trip") return;
  normalizeDaysRoute();
  const tab = route.tab;
  $("#tripState")?.classList.add("hidden");
  for (const p of $$("#tripPanels > .trip-panel")) p.classList.toggle("hidden", p.id !== `tripPanel-${tab}`);
  renderTripHeader();
  updateFab(tab);
  const sameTrip = lastRenderedTrip === activeTripId;
  if (!fromLoad && sameTrip && lastRenderedTab && lastRenderedTab !== tab) scrollByTab[lastRenderedTab] = window.scrollY;
  const tabChanged = lastRenderedTab !== tab || !sameTrip;
  lastRenderedTab = tab;
  lastRenderedTrip = activeTripId;
  if (fromLoad || !sameTrip) {
    scrollByTab = { overview: 0, itinerary: 0, days: 0, ledger: 0, photos: 0 };
    scrollToInstant(0);
  } else if (tabChanged) {
    const y = scrollByTab[tab] || 0;
    scrollToInstant(y);
    requestAnimationFrame(() => { if (route.name === "trip" && route.tab === tab) scrollToInstant(y); });
  }
  if (tab === "overview") renderOverview();
  else if (tab === "days") renderDaily();
  else if (tab === "itinerary") renderDays();
  else if (tab === "ledger") renderLedger();
  else if (tab === "photos") renderPhotosIfNeeded();
  observeAndHydratePhotos();
  const tabLabel = { overview: "总览", itinerary: "行程", days: "每日安排", ledger: "账本", photos: "相册" }[tab] || "";
  document.title = `${state.trip.title || "旅行"} · ${tabLabel} · 私人旅行手记`;
}

/* ---------------- 页面渲染（按内容签名减少无谓 DOM 重建与图片请求） ---------------- */
let daysSignature = "", ledgerSignature = "";
function renderAll() {
  if (!state || route.name !== "trip") return;
  const t = state.trip;
  renderTripHeader();
  updateFab(route.tab);
  const dSig = JSON.stringify([activeTripId, t.days, cityFilter, t.startDate, t.endDate]);
  if (dSig !== daysSignature) { daysSignature = dSig; renderDays(); }
  const lSig = JSON.stringify([activeTripId, t.expenses, t.participants, ledgerFilters, t.rates]);
  if (lSig !== ledgerSignature) { ledgerSignature = lSig; renderLedger(); }
  renderPhotosIfNeeded();
  if (route.tab === "overview") renderOverview();
  else if (route.tab === "days") renderDaily();
  observeAndHydratePhotos();
  if (t.status === "archived" && !calendarWarned) { calendarWarned = true; }
}

/* ---------------- 总站（我的旅行） ---------------- */
function malaysiaArtSvg() {
  return `<svg class="trip-art-svg" viewBox="0 0 480 420" preserveAspectRatio="xMidYMid slice" role="img" aria-label="南洋海岛、日落与帆船的插画">
    <rect width="480" height="420" fill="url(#v2sky)"/>
    <circle cx="328" cy="150" r="92" fill="#fff2d6" opacity=".3"/>
    <circle cx="328" cy="150" r="60" fill="#ff8658"/>
    <circle cx="328" cy="150" r="47" fill="#ffa36d" opacity=".5"/>
    <path d="M0 252c90-22 170-12 240-14 80-3 150-18 240-3v185H0Z" fill="url(#v2sea)"/>
    <path d="M0 262c36-42 76-70 122-94 22 33 34 62 62 96Z" fill="#195e60"/>
    <path d="M0 268c28-27 54-50 88-75 22 30 42 52 74 75Z" fill="url(#v2hill)"/>
    <path d="M56 220c6-24 12-43 18-44 8-1 11 26 20 46" fill="none" stroke="#74bd9f" stroke-width="3" opacity=".55" stroke-linecap="round"/>
    <g fill="none" stroke="#f8f0d7" stroke-width="2.2" opacity=".36" stroke-linecap="round">
      <path d="M34 310c34-12 64-11 92 0s63 11 92 0M250 336c38-15 72-13 104 0s68 10 90-1M74 372c30-9 60-7 88 3s54 6 80-2M254 392c24-7 47-6 62 0"/>
    </g>
    <path d="M292 341c5-32 18-70 37-99 3-5 7-5 10 0 20 31 30 68 38 102-21 4-62 4-85-3Z" fill="#15595a"/>
    <path d="M320 302c19-30 22-30 42-3M333 324c17-22 29-21 44-2" fill="none" stroke="#3e9282" stroke-width="4" opacity=".55" stroke-linecap="round"/>
    <g transform="translate(203 222)">
      <path d="M55 0v112" stroke="#33251e" stroke-width="2.8" stroke-linecap="round"/>
      <path d="M58 8c24 20 39 47 47 82-23-9-40-22-50-40Z" fill="#fff6e3"/>
      <path d="M53 26c-20 21-35 41-42 65 21-5 37-18 45-36Z" fill="#f27351"/>
      <path d="M4 113h106c-10 18-25 26-45 26H47c-17-1-31-10-43-26Z" fill="#082f38"/>
      <path d="M22 113h82" stroke="#f7d9a0" stroke-width="3"/>
    </g>
    <g fill="none" stroke="#fff3d6" stroke-width="2" stroke-linecap="round" opacity=".85">
      <path d="M366 84c8-8 14-8 21 0 7-8 14-8 21 0M398 60c5-5 9-5 14 0 5-5 10-5 15 0"/>
    </g>
    <path d="M0 392c58 6 102 16 160 12 73-5 115-24 176-20 54 4 94 18 144 6v30H0Z" fill="#082f38" opacity=".85"/>
  </svg>`;
}
function genericCoverHtml(trip) {
  const ch = Array.from(String(trip?.title || trip?.destination || "旅").trim())[0] || "旅";
  return `<div class="cover-generic" aria-hidden="true"><span class="cover-generic-orb"></span><span class="cover-generic-char">${esc(ch)}</span><small>${esc(trip?.destination || "新的旅程")}</small></div>`;
}
function miniCoverHtml(trip) {
  if (isMalaysiaTrip(trip)) return `<span class="mini-cover mini-cover-my" aria-hidden="true"><i class="mini-sun"></i><i class="mini-sea"></i><i class="mini-sail"></i></span>`;
  const ch = Array.from(String(trip?.title || trip?.destination || "旅").trim())[0] || "旅";
  return `<span class="mini-cover mini-cover-generic" aria-hidden="true">${esc(ch)}</span>`;
}

function nextFlightHtml(trip, phase, now) {
  if (!(phase === "upcoming" || phase === "active")) return "";
  const flights = Array.isArray(trip.flights) ? trip.flights : [];
  if (!flights.length) return "";
  const next = getNextFlight(trip, now);
  if (!next) return `<div class="feature-line"><span class="line-icon">${icon("plane")}</span><span><small>航班</small><b>行程内航班已飞完</b></span></div>`;
  const f = next.flight;
  const stateText = next.state === "inflight" ? `飞行中 · ${esc(f.arrTime || "")} 抵达` : `${esc(fmtSlash(f.depDate))} ${esc(f.depTime || "")} 起飞`;
  return `<div class="feature-line"><span class="line-icon">${icon("plane")}</span><span><small>${next.state === "inflight" ? "下一程 · 飞行中" : "下一程航班"}</small><b>${esc(f.flightNo || "航班")} · ${esc(f.from || "")} → ${esc(f.to || "")}</b><em>${stateText} · ${f.status === "tbc" ? "待确认" : "已出票"}</em></span></div>`;
}
function pendingStaysHtml(trip, phase) {
  if (!(phase === "upcoming" || phase === "active")) return "";
  const stays = getPendingStays(trip, todayYmd());
  if (!stays.length) return "";
  const cities = [...new Set(stays.map((s) => s.city).filter(Boolean))];
  return `<div class="feature-line pending"><span class="line-icon">${icon("bed")}</span><span><small>住宿</small><b>住宿待定（${stays.length}段）</b><em>${esc(cities.length ? `${cities.join("、")} · 还没预订` : "还没预订")}</em></span></div>`;
}
function statsSummary(trip) {
  const stats = statsOf(trip);
  const count = Number(stats.expenseCount) || 0;
  return { ...stats, expenseCount: count, photoCount: Number(stats.photoCount) || 0, money: count > 0 ? fmtCnyShort(Number(stats.totalCnyCents) || 0) : "未记账" };
}

function featuredCardHtml(trip) {
  const info = phaseInfo(trip);
  const stats = statsSummary(trip);
  const id = trip.id;
  const now = nowDate();
  const total = info.total;
  const dayNo = info.phase === "active" ? Math.max(1, (daysBetween(trip.startDate, info.today) ?? 0) + 1) : 0;
  const pct = info.phase === "active" && total ? Math.min(100, Math.round((dayNo / total) * 100)) : 0;
  const flightLine = nextFlightHtml(trip, info.phase, now);
  const stayLine = pendingStaysHtml(trip, info.phase);
  const art = isMalaysiaTrip(trip) ? malaysiaArtSvg() : genericCoverHtml(trip);
  return `<article class="home-feature ${isMalaysiaTrip(trip) ? "home-feature-my" : "home-feature-generic"}" data-trip-card="${esc(id)}">
    <div class="home-feature-main">
      <div class="home-feature-copy">
        <div class="feature-top"><span class="status-chip phase-${info.phase}">${esc(info.label)}</span><span class="feature-destination">${esc(trip.destination || "")}</span></div>
        <h2 class="feature-title">${esc(trip.title || "未命名旅行")}</h2>
        ${trip.subtitle ? `<p class="feature-sub">${esc(trip.subtitle)}</p>` : ""}
        <p class="feature-meta">${icon("calendar")}<span>${esc(tripRangeText(trip))} · ${total} 天 ${Math.max(0, total - 1)} 晚</span></p>
        ${routeLineHtml(trip)}
        <p class="feature-count">${esc(info.detail)}</p>
        ${info.phase === "active" ? `<div class="feature-progress" role="progressbar" aria-label="旅行进度" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${dayNo}"><span style="width:${pct}%"></span></div><div class="feature-progress-meta"><span>第 ${dayNo} 天</span><span>${dayNo} / ${total}</span></div>` : ""}
        <div class="feature-actions">
          <a class="btn btn-coral" href="${tripHash(id, "overview")}">进入子行程 ${icon("arrow")}</a>
          <a class="btn btn-cover-ghost" href="${tripHash(id, "days")}">查看每日</a>
        </div>
      </div>
      <div class="home-feature-art">${art}</div>
    </div>
    <div class="home-feature-foot">
      ${flightLine || stayLine ? `<div class="feature-lines">${flightLine}${stayLine}</div>` : ""}
      <div class="feature-stats">
        <div class="fstat"><span class="fstat-icon">${icon("wallet")}</span><span><small>总花费</small><b>${esc(stats.money)}</b><em>${stats.expenseCount > 0 ? `${stats.expenseCount} 笔` : "还没记账"}</em></span></div>
        <div class="fstat"><span class="fstat-icon">${icon("camera")}</span><span><small>照片</small><b>${stats.photoCount} 张</b><em>${stats.photoCount > 0 ? "已收入相册" : "相册待记录"}</em></span></div>
      </div>
    </div>
  </article>`;
}

function tripCardHtml(trip, archived = false) {
  const info = phaseInfo(trip);
  const stats = statsSummary(trip);
  const id = trip.id;
  const flightLine = archived ? "" : nextFlightHtml(trip, info.phase, nowDate());
  const stayLine = archived ? "" : pendingStaysHtml(trip, info.phase);
  return `<article class="trip-card${archived ? " is-archived" : ""}" data-trip-card="${esc(id)}">
    ${miniCoverHtml(trip)}
    <div class="trip-card-body">
      <div class="trip-card-top"><span class="status-chip phase-${info.phase} small">${esc(info.label)}</span><span class="trip-card-dest">${esc(trip.destination || "")}</span></div>
      <h3><a href="${tripHash(id, "overview")}">${esc(trip.title || "未命名旅行")}</a></h3>
      <p class="trip-card-meta">${esc(tripRangeText(trip))} · ${info.total} 天 ${Math.max(0, info.total - 1)} 晚</p>
      <p class="trip-card-detail">${esc(info.detail)}</p>
      ${flightLine || stayLine ? `<div class="trip-card-lines">${flightLine}${stayLine}</div>` : ""}
      <div class="trip-card-stats"><span>${icon("wallet")} ${esc(stats.money)}${stats.expenseCount > 0 ? ` · ${stats.expenseCount} 笔` : ""}</span><span>${icon("camera")} 照片 ${stats.photoCount} 张</span></div>
      <div class="trip-card-actions">
        <a class="btn btn-ink btn-small" href="${tripHash(id, "overview")}">${archived ? "回看这趟" : "打开行程"}</a>
        <a class="btn btn-line btn-small" href="${tripHash(id, "days")}">每日</a>
        ${archived
          ? `<button type="button" class="btn btn-text btn-small trip-archive-btn" data-action="restore-trip" data-trip-id="${esc(id)}">恢复</button>`
          : `<button type="button" class="btn btn-text btn-small trip-archive-btn" data-action="archive-trip" data-trip-id="${esc(id)}">归档</button>`}
      </div>
    </div>
  </article>`;
}

function emptyHomeHtml() {
  return `<div class="home-empty">
    <div class="empty-icon">${icon("sparkle")}</div>
    <h2>还没有旅行</h2>
    <p>以后每趟旅行都会出现在这里。先定下名字和日期，把下一次出发收进来。</p>
    <button type="button" class="btn btn-coral" data-action="new-trip">${icon("plus")}新建第一趟旅行</button>
  </div>`;
}

function renderHome() {
  const host = $("#homeContent"); if (!host) return;
  document.title = "我的旅行 · 私人旅行手记";
  const notice = homeNotice
    ? `<div class="home-notice" role="status"><span>${esc(homeNotice)}</span><button type="button" class="icon-btn" data-action="dismiss-notice" aria-label="关闭提示">${icon("close")}</button></div>`
    : "";
  const all = (tripList || []).filter((t) => t && typeof t === "object");
  if (!all.length) { host.innerHTML = notice + emptyHomeHtml(); return; }
  const today = todayYmd();
  const sorted = all.slice().sort((a, b) => compareTripsForHome(a, b, today));
  const live = sorted.filter((t) => t.status !== "archived");
  const archived = sorted.filter((t) => t.status === "archived");
  const [featured, ...others] = live;
  let html = notice;
  if (featured) {
    html += `<section class="home-current" aria-label="现在最值得打开的一趟旅行">${featuredCardHtml(featured)}</section>`;
  } else {
    html += `<div class="home-none-live empty-state"><h3>此刻没有正在筹划的旅行</h3><p>点右上角「新建一趟旅行」，或者把下面已归档的旅行恢复回来。</p></div>`;
  }
  if (others.length) {
    html += `<section class="home-others" aria-label="其他旅行"><div class="home-list-head"><h2>其他旅程</h2><span>走过的，和还没抵达的，都留一个位置。</span></div><div class="trip-cards">${others.map((t) => tripCardHtml(t)).join("")}</div></section>`;
  }
  html += `<section class="home-new-cta" aria-label="新建旅行"><button type="button" class="new-trip-slot" data-action="new-trip"><span class="new-trip-plus">${icon("plus")}</span><span class="new-trip-copy"><small>NEW JOURNEY</small><b>新建一趟旅行</b><em>下一个想去的地方，也收进同一本手记。</em></span>${icon("arrow")}</button></section>`;
  if (archived.length) {
    html += `<details class="archived-trips"><summary><span class="archived-summary-main">${icon("archive")} 已归档的旅行</span><span class="archived-count">${archived.length} 趟</span></summary><div class="trip-cards">${archived.map((t) => tripCardHtml(t, true)).join("")}</div></details>`;
  }
  host.innerHTML = html;
}

/* ---------------- 总览 ---------------- */
function overviewCoverHtml(t) {
  const info = phaseInfo(t);
  const id = activeTripId;
  const dayNo = info.phase === "active" ? Math.max(1, (daysBetween(t.startDate, info.today) ?? 0) + 1) : 0;
  const cta = info.phase === "active"
    ? `<a class="btn btn-coral" href="${tripHash(id, "days")}">打开今天 · 第 ${dayNo} 天 ${icon("arrow")}</a>`
    : info.phase === "upcoming"
      ? `<a class="btn btn-coral" href="${tripHash(id, "itinerary")}">查看行前行程 ${icon("arrow")}</a>`
      : `<a class="btn btn-coral" href="${tripHash(id, "days")}">翻看每日手记 ${icon("arrow")}</a>`;
  const art = isMalaysiaTrip(t) ? malaysiaArtSvg() : genericCoverHtml(t);
  const pct = info.phase === "active" && info.total ? Math.min(100, Math.round((dayNo / info.total) * 100)) : 0;
  return `<section class="trip-cover ${isMalaysiaTrip(t) ? "trip-cover-my" : "trip-cover-generic"}">
    <div class="trip-cover-copy">
      <div class="cover-eyebrow"><span class="status-chip phase-${info.phase}">${esc(info.label)}</span><span>${esc(info.detail)}</span></div>
      <div class="eyebrow cover-kicker">${esc(t.destination || "MY JOURNEY")}</div>
      <h2>${esc(t.title || "未命名旅行")}</h2>
      ${t.subtitle ? `<p class="trip-cover-sub">${esc(t.subtitle)}</p>` : ""}
      ${t.intro ? `<p class="trip-cover-intro">${esc(t.intro)}</p>` : ""}
      <div class="trip-cover-meta">${icon("calendar")}<span>${esc(tripRangeText(t))} · ${info.total} 天 ${Math.max(0, info.total - 1)} 晚 · ${esc(getPeopleLabel())}</span></div>
      ${routeLineHtml(t, { light: true })}
      ${info.phase === "active" ? `<div class="feature-progress" role="progressbar" aria-label="旅行进度" aria-valuemin="0" aria-valuemax="${info.total}" aria-valuenow="${dayNo}"><span style="width:${pct}%"></span></div>` : ""}
      <div class="trip-cover-actions">${cta}<a class="btn btn-cover-ghost" href="${tripHash(id, "itinerary")}">看完整行程</a></div>
      ${info.phase !== "archived" ? `<button type="button" class="btn btn-text btn-small cover-archive-btn" data-action="archive-trip">${icon("archive")}归档这趟旅行</button>` : ""}
    </div>
    <div class="trip-cover-art">${art}</div>
  </section>`;
}

function overviewQuickLinksHtml(t) {
  const info = phaseInfo(t);
  const stats = statsSummary(t);
  const id = activeTripId;
  const days = Array.isArray(t.days) ? t.days : [];
  const todayView = info.phase === "active" || info.phase === "completed" || info.phase === "archived" ? getDayView(t, info.today) : null;
  const todayDay = info.phase === "active" ? getDayView(t, info.today) : null;
  const dailySub = info.phase === "active"
    ? (todayDay?.day ? `${todayDay.day.city} · ${todayDay.day.title}` : "今天没有计划，也能写小记")
    : info.phase === "upcoming" ? `出发前预览 · ${fmtMd(t.startDate)} 起` : `共 ${info.total} 天 · 一天一页`;
  return `<div class="quick-links" aria-label="快捷入口">
    <a class="quick-link" data-quick="days" href="${tripHash(id, "days")}"><span class="quick-icon">${icon("sun")}</span><span class="quick-copy"><small>每日安排</small><b>一天一页</b><em>${esc(dailySub)}</em></span>${icon("chevron")}</a>
    <a class="quick-link" data-quick="itinerary" href="${tripHash(id, "itinerary")}"><span class="quick-icon">${icon("route")}</span><span class="quick-copy"><small>行程</small><b>${days.length ? `${days.length} 天计划` : "还没写计划"}</b><em>${days.length ? "点一天，进入每日页" : "把想去的地方写成一天一天"}</em></span>${icon("chevron")}</a>
    <a class="quick-link" data-quick="ledger" href="${tripHash(id, "ledger")}"><span class="quick-icon">${icon("wallet")}</span><span class="quick-copy"><small>账本</small><b>${esc(stats.money)}</b><em>${stats.expenseCount > 0 ? `${stats.expenseCount} 笔 · 自动算清分摊` : "还没有花费，记下第一笔"}</em></span>${icon("chevron")}</a>
    <a class="quick-link" data-quick="photos" href="${tripHash(id, "photos")}"><span class="quick-icon">${icon("camera")}</span><span class="quick-copy"><small>相册</small><b>${stats.photoCount} 张照片</b><em>${stats.photoCount > 0 ? "按日期或地点翻看" : "把第一帧光收进来"}</em></span>${icon("chevron")}</a>
  </div>`;
}

function overviewTodayCardHtml(t) {
  const info = phaseInfo(t);
  const id = activeTripId;
  if (info.phase === "active") {
    const today = info.today;
    const view = getDayView(t, today);
    const dayNo = Math.max(1, (daysBetween(t.startDate, today) ?? 0) + 1);
    const items = view.items.slice(0, 5);
    const progressPct = view.progress.total ? Math.round(((view.progress.total - view.progress.pending) / view.progress.total) * 100) : 0;
    return `<section class="ov-card ov-today" aria-label="今天">
      <div class="ov-card-head"><div><div class="eyebrow">TODAY · 第 ${dayNo} 天</div><h3>${view.day ? esc(view.day.title) : "今天没有单独的计划"}</h3></div><span class="ov-date">${esc(fmtMd(today))} · ${esc(weekdayOf(today))}</span></div>
      <p class="ov-mode-line">每日模式已开启 · 一天一页</p>
      ${view.day ? `<p class="ov-today-sub">${esc([view.day.city, view.day.route].filter(Boolean).join(" · "))}</p>` : `<p class="ov-today-sub">空白的一天也能写小记、记一笔花费、放一张照片。</p>`}
      ${items.length ? `<div class="ov-today-progress"><div class="progress-track"><span style="width:${progressPct}%"></span></div><span>${view.progress.total - view.progress.pending} / ${view.progress.total} 已处理 · 已完成 ${view.progress.done}</span></div>
        <ol class="ov-today-list">${items.map((it) => `<li class="ov-today-item status-${it.status}"><time>${esc(it.time || "--:--")}</time><span class="today-dot" aria-hidden="true">${it.status === "done" ? "✓" : it.status === "skipped" ? "↷" : it.status === "postponed" ? "⏱" : ""}</span><span>${esc(it.text)}</span></li>`).join("")}</ol>`
        : `<p class="ov-empty-line">这一天还没有时间线安排。</p>`}
      <div class="ov-actions"><a class="btn btn-ink btn-small" href="${tripHash(id, "days", today)}">进入今天的每日页 ${icon("arrow")}</a><a class="btn btn-text btn-small" href="${tripHash(id, "itinerary")}">看整趟行程</a></div>
    </section>`;
  }
  if (info.phase === "upcoming") {
    const daysToGo = Math.max(0, daysBetween(info.today, t.startDate) ?? 0);
    const next = getNextFlight(t, nowDate());
    const pending = getPendingStays(t, info.today);
    const flights = Array.isArray(t.flights) ? t.flights : [];
    return `<section class="ov-card ov-today ov-prep" aria-label="行前">
      <div class="ov-card-head"><div><div class="eyebrow">BEFORE WE GO · 行前</div><h3>距离出发，还有 ${daysToGo} 天</h3></div><span class="ov-date">${esc(fmtMd(t.startDate))} 出发</span></div>
      ${next ? `<div class="ov-next-flight"><span class="line-icon">${icon("plane")}</span><span><small>第一程航班 · ${esc(fmtSlash(next.flight.depDate))} ${esc(next.flight.depTime || "")}</small><b>${esc(next.flight.flightNo || "航班")} · ${esc(next.flight.from || "")} → ${esc(next.flight.to || "")}</b></span></div>` : flights.length ? `<p class="ov-empty-line">航班信息已记录，共 ${flights.length} 程。</p>` : `<p class="ov-empty-line">还没有登记航班；出发前记得再来核对一次。</p>`}
      ${pending.length ? `<p class="ov-prep-line">${icon("bed")} 还有 <b>住宿待定（${pending.length}段）</b>：${esc([...new Set(pending.map((s) => s.city).filter(Boolean))].join("、"))}</p>` : ""}
      <p class="ov-empty-line">行前可以先把行程一天一天写好；到了日子，每日模式会自动开启。</p>
      <div class="ov-actions"><a class="btn btn-ink btn-small" href="${tripHash(id, "itinerary")}">去写行程 ${icon("arrow")}</a><a class="btn btn-text btn-small" href="${tripHash(id, "days")}">每日模式预览</a></div>
    </section>`;
  }
  if (info.phase === "completed") {
    const stats = statsSummary(t);
    return `<section class="ov-card ov-today ov-done" aria-label="已完成">
      <div class="ov-card-head"><div><div class="eyebrow">AFTER THE JOURNEY · 已回来</div><h3>这一趟，已经收进手记</h3></div><span class="ov-date">${esc(tripRangeText(t))}</span></div>
      <p class="ov-empty-line">共 ${info.total} 天 · ${stats.expenseCount} 笔花费 · ${stats.photoCount} 张照片。过去的日子仍可补记小记和照片。</p>
      <div class="ov-actions"><a class="btn btn-ink btn-small" href="${tripHash(id, "days")}">翻看每日手记 ${icon("arrow")}</a><a class="btn btn-text btn-small" href="${tripHash(id, "photos")}">打开相册</a></div>
    </section>`;
  }
  return `<section class="ov-card ov-today ov-archived" aria-label="已归档">
    <div class="ov-card-head"><div><div class="eyebrow">ARCHIVED · 已归档</div><h3>这趟旅行被好好收起来了</h3></div><span class="ov-date">${esc(tripRangeText(t))}</span></div>
    <p class="ov-empty-line">归档期间默认只读，照片和小记仍可翻看。点上方「恢复这趟旅行」继续记录。</p>
  </section>`;
}

function overviewFlightsHtml(t) {
  const flights = Array.isArray(t.flights) ? t.flights.slice().sort((a, b) => `${a.depDate || ""} ${a.depTime || ""}`.localeCompare(`${b.depDate || ""} ${b.depTime || ""}`)) : [];
  if (!flights.length) return "";
  return `<section class="ov-card ov-flights" aria-label="航班列表">
    <div class="ov-card-head"><h3>${icon("plane")} 航班</h3><span class="ov-count">${flights.length} 程</span></div>
    <ul class="flight-list">${flights.map((f) => `<li class="flight-item">
      <div class="flight-date"><b>${esc(fmtSlash(f.depDate))}</b><small>${esc(fmtMd(f.depDate))}</small></div>
      <div class="flight-main"><div class="flight-no">${esc(f.flightNo || "航班")}</div><div class="flight-route">${esc(f.from || "")} → ${esc(f.to || "")}</div></div>
      <div class="flight-time"><b>${esc(f.depTime || "")}</b><span>→ ${esc(f.arrTime || "")}${f.arrDate && f.arrDate !== f.depDate ? ` <small>次日</small>` : ""}</span></div>
      <span class="mini-status ${f.status === "confirmed" ? "is-ok" : ""}">${f.status === "confirmed" ? "已出票" : "待确认"}</span>
    </li>`).join("")}</ul>
  </section>`;
}
function overviewStaysHtml(t, info) {
  if (info.phase === "completed" || info.phase === "archived") return "";
  const stays = Array.isArray(t.stays) ? t.stays.slice().sort((a, b) => String(a.checkIn || "").localeCompare(String(b.checkIn || ""))) : [];
  if (!stays.length) return "";
  const pendingCount = stays.filter((s) => s.status === "pending").length;
  return `<section class="ov-card ov-stays" aria-label="住宿">
    <div class="ov-card-head"><h3>${icon("bed")} 住宿</h3>${pendingCount ? `<span class="ov-count pending">住宿待定（${pendingCount}段）</span>` : `<span class="ov-count">${stays.length} 段</span>`}</div>
    <ul class="stay-list">${stays.map((s) => `<li class="stay-item"><div><b>${esc(s.city || "未定城市")}</b><span>${esc(s.name || (s.status === "pending" ? "酒店待定" : "住宿"))}</span></div><div class="stay-side"><small>${esc(fmtSlash(s.checkIn))} → ${esc(fmtSlash(s.checkOut))}</small><span class="mini-status ${s.status === "pending" ? "is-pending" : "is-ok"}">${s.status === "pending" ? "待定" : "已预订"}</span></div></li>`).join("")}</ul>
  </section>`;
}

function overviewRecentExpensesHtml(t) {
  const stats = statsSummary(t);
  const all = Array.isArray(t.expenses) ? t.expenses : [];
  const recent = all.slice().sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || String(b.createdAt || "").localeCompare(String(a.createdAt || ""))).slice(0, 3);
  return `<section class="ov-card ov-expenses" aria-label="花费概况">
    <div class="ov-card-head"><h3>${icon("wallet")} 花费概况</h3><span class="ov-count">${stats.expenseCount > 0 ? `共 ${stats.expenseCount} 笔` : "还没记账"}</span></div>
    <div class="ov-total-line"><strong>${esc(stats.money)}</strong><small>${stats.expenseCount > 0 ? "折算为人民币 · 与账本同源" : "记下第一笔后自动汇总"}</small></div>
    ${recent.length ? `<ul class="ov-expense-list">${recent.map((e) => `<li><span class="ov-exp-cat" style="--cat:${getCategory(e.category).color};--cat-soft:${getCategory(e.category).soft}">${esc(getCategory(e.category).glyph)}</span><span class="ov-exp-main"><b>${esc(e.title)}</b><small>${esc(fmtMd(e.date))} · ${esc(getPerson(e.payer).name)}付</small></span><strong>${esc(formatMoney(Math.round(Number(e.amount) * 100), e.currency))}</strong></li>`).join("")}</ul>` : `<p class="ov-empty-line">这趟旅行还没有花费记录。</p>`}
    <div class="ov-actions"><a class="btn btn-text btn-small" href="${tripHash(activeTripId, "ledger")}">打开账本 ${icon("arrow")}</a>${isArchived() ? "" : `<button type="button" class="btn btn-line btn-small" data-action="add-expense">记一笔</button>`}</div>
  </section>`;
}

function photoThumbHtml(photo, cls = "") {
  const ratio = photo.width && photo.height ? `${photo.width} / ${photo.height}` : "4 / 3";
  return `<button type="button" class="${cls || "ov-photo"}" data-photo-id="${esc(photo.id)}" title="点开查看或修改备注" aria-label="${esc(photo.caption || "旅行照片")}">
    <span class="photo-image-wrap" style="aspect-ratio:${ratio}"><span class="photo-placeholder">${icon("image")}</span><img data-photo-src="${esc(photo.id)}" alt="${esc(photo.caption || "旅行照片")}" loading="lazy" decoding="async"><span class="photo-fail hidden">加载失败 · 点此重试</span></span>
  </button>`;
}
function overviewRecentPhotosHtml(t) {
  const photos = (Array.isArray(t.photos) ? t.photos : []).slice().sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""))).slice(0, 4);
  return `<section class="ov-card ov-photos" aria-label="最近照片">
    <div class="ov-card-head"><h3>${icon("camera")} 最近照片</h3><span class="ov-count">${(t.photos || []).length} 张</span></div>
    ${photos.length ? `<div class="ov-photo-grid">${photos.map((p) => photoThumbHtml(p, "ov-photo")).join("")}</div>` : `<p class="ov-empty-line">相册还空着。第一张照片，会记住这一天的光。</p>`}
    <div class="ov-actions"><a class="btn btn-text btn-small" href="${tripHash(activeTripId, "photos")}">打开相册 ${icon("arrow")}</a></div>
  </section>`;
}

function renderOverview() {
  const host = $("#overviewContent"); if (!host || !state) return;
  const t = state.trip;
  const flightHtml = overviewFlightsHtml(t);
  const stayHtml = overviewStaysHtml(t, phaseInfo(t));
  const middle = flightHtml || stayHtml ? `<div class="overview-grid overview-grid-2">${flightHtml}${stayHtml}</div>` : "";
  host.innerHTML = `<div class="overview-wrap">
    ${overviewCoverHtml(t)}
    ${overviewQuickLinksHtml(t)}
    ${overviewTodayCardHtml(t)}
    ${middle}
    <div class="overview-grid overview-grid-2">${overviewRecentExpensesHtml(t)}${overviewRecentPhotosHtml(t)}</div>
  </div>`;
}

/* ---------------- 每日模式：一天一页 ---------------- */
function canWriteDate(date) {
  if (!state || isArchived()) return false;
  const today = todayYmd();
  if (!isValidYmd(date) || !today) return false;
  const trip = state.trip;
  if (!isValidYmd(trip.startDate) || !isValidYmd(trip.endDate)) return false;
  if (date < trip.startDate || date > trip.endDate) return false;
  return date <= today; // 过去可补记，今天可写；未来只读预览
}
function currentDailyView() {
  if (!state || route.name !== "trip" || route.tab !== "days") return null;
  if (!isValidYmd(route.date)) return null;
  if (!listTripDates(state.trip).includes(route.date)) return null;
  return getDayView(state.trip, route.date);
}
function dailyDraftKey(tripId, date) { return `${tripId}:${date}`; }
function savedNoteOf(view) { return typeof view?.log?.note === "string" ? view.log.note : ""; }
function savedMoodOf(view) { return typeof view?.log?.mood === "string" ? view.log.mood : ""; }
function dailyDraftFor(view) {
  const key = dailyDraftKey(activeTripId, view.date);
  let d = drafts.get(key);
  if (!d || typeof d !== "object") d = { note: "", mood: "", dirty: false, base: noteSnapshot(view.log) };
  if (typeof d.base !== "string") d.base = noteSnapshot(view.log);
  // 远端恰好变成本地草稿时没有分歧，直接视为已同步；否则未保存的草稿保留原基线，供冲突对照。
  if (d.dirty && noteSnapshot(d) === noteSnapshot(view.log)) d.dirty = false;
  if (!d.dirty) { d.note = savedNoteOf(view); d.mood = savedMoodOf(view); d.base = noteSnapshot(view.log); delete d.overwriteFor; }
  if (typeof d.note !== "string") d.note = "";
  if (typeof d.mood !== "string") d.mood = "";
  drafts.set(key, d);
  return d;
}
function dailyIsDirty(d, view) { return d.note !== savedNoteOf(view) || d.mood !== savedMoodOf(view); }
function dailyHasConflict(d, view) {
  const current = noteSnapshot(view.log);
  return Boolean(d.dirty && d.base !== current && d.overwriteFor !== current);
}
function handleDailyConflictAction(action) {
  const view = currentDailyView();
  if (!view) return;
  const d = dailyDraftFor(view);
  if (action === "reload") {
    d.note = savedNoteOf(view); d.mood = savedMoodOf(view); d.dirty = false; d.base = noteSnapshot(view.log); delete d.overwriteFor;
    dailyNotice = "已载入远端最新小记。";
    renderDaily();
    return;
  }
  if (action !== "overwrite" || !dailyHasConflict(d, view)) return;
  const target = noteSnapshot(view.log);
  const tripId = activeTripId, date = view.date, epoch = viewEpoch, key = dailyDraftKey(tripId, date);
  askConfirm("用我的版本覆盖？", "对方刚更新了这一天的正文或心情。确认后，对方的新小记会被你当前输入框里的草稿替换。", "覆盖远端小记").then((ok) => {
    if (!ok || !state || epoch !== viewEpoch || activeTripId !== tripId || route.name !== "trip" || route.tab !== "days" || route.date !== date) return;
    const latestView = getDayView(state.trip, date);
    const latestDraft = drafts.get(key) || dailyDraftFor(latestView);
    if (noteSnapshot(latestView.log) !== target) { renderDaily(); return; }
    latestDraft.overwriteFor = target;
    void saveDailyNote();
  });
}
function logAttribution(log) {
  if (!log) return "";
  const parts = [];
  if (log.createdBy) parts.push(`${getPerson(log.createdBy).name} 记`);
  if (log.updatedBy && log.updatedBy !== log.createdBy) parts.push(`${getPerson(log.updatedBy).name} 更新`);
  const at = fmtLocalTime(log.updatedAt || log.createdAt);
  if (at) parts.push(at);
  return parts.join(" · ");
}
function dailyDateStripHtml(dates, date, today) {
  if (!dates.length) return "";
  const sel = parseYmd(date);
  const monthLabel = `${sel.getFullYear()} 年 ${sel.getMonth() + 1} 月`;
  const pills = dates.map((d) => {
    const rel = d < today ? "past" : d === today ? "today" : "future";
    const relLabel = rel === "today" ? "今天" : rel === "past" ? "过去" : "未来";
    const active = d === date;
    return `<a class="daily-date ${rel}${active ? " is-active" : ""}${rel === "today" ? " is-today" : ""}" href="${tripHash(activeTripId, "days", d)}"${active ? ' aria-current="date"' : ""}><small>${esc(weekdayOf(d))}</small><b>${esc(d.slice(8, 10))}</b><span>${relLabel}</span><span class="sr-only">${esc(fmtMd(d))} · 打开这一天的每日页</span></a>`;
  }).join("");
  return `<div class="daily-strip-head"><span class="daily-strip-hint">共 ${dates.length} 天 · 左右滑动选择</span><span class="daily-month-label">${esc(monthLabel)}</span></div>
    <nav class="daily-strip" aria-label="选择日期（左右滑动）">${pills}</nav>`;
}

function dailyTimelineHtml(view, date, writable) {
  const prog = view.progress || { total: 0, done: 0, skipped: 0, postponed: 0, pending: 0 };
  const handled = prog.total - prog.pending;
  const pct = prog.total ? Math.round((handled / prog.total) * 100) : 0;
  const STATUS_LABEL = { done: "已完成", skipped: "已跳过", postponed: "已延后" };
  const itemsHtml = view.items.map((it) => {
    const status = it.status || "pending";
    const statusLabel = STATUS_LABEL[status] || "待打卡";
    const byName = it.by ? getPerson(it.by).name : "";
    let lateText = "";
    if (it.checkin && it.at) {
      const atDate = new Date(it.at);
      if (!Number.isNaN(atDate.getTime()) && ymdLocal(atDate) !== date) lateText = ` · 补记于 ${fmtLocalTime(it.at)}`;
    }
    const stateLine = it.checkin ? `${esc(byName)} · ${statusLabel}${lateText ? ` · ${esc(lateText.replace(/^ · /, ""))}` : ""}` : "待打卡";
    const canAct = writable && Boolean(it.itemId);
    return `<li class="daily-item status-${status}" data-daily-item="${esc(it.itemId)}">
      <time class="daily-time" datetime="${esc(date)}T${esc(it.time || "00:00")}">${esc(it.time || "--:--")}</time>
      <span class="daily-dot" aria-hidden="true">${status === "done" ? "✓" : status === "skipped" ? "↷" : status === "postponed" ? "⏱" : ""}</span>
      <div class="daily-item-main">
        <p class="daily-item-text">${esc(it.text)}</p>
        <p class="daily-item-state">${stateLine}</p>
        ${canAct ? `<div class="checkin-actions" role="group" aria-label="打卡状态：${esc(it.text)}">
          <button type="button" class="checkin-btn done${status === "done" ? " is-on" : ""}" data-checkin-action="done" data-item-id="${esc(it.itemId)}" aria-pressed="${status === "done"}">✓ 完成</button>
          <button type="button" class="checkin-btn skip${status === "skipped" ? " is-on" : ""}" data-checkin-action="skipped" data-item-id="${esc(it.itemId)}" aria-pressed="${status === "skipped"}">↷ 跳过</button>
          <button type="button" class="checkin-btn postpone${status === "postponed" ? " is-on" : ""}" data-checkin-action="postponed" data-item-id="${esc(it.itemId)}" aria-pressed="${status === "postponed"}">⏱ 延后</button>
          ${it.checkin ? `<button type="button" class="checkin-btn clear" data-checkin-action="clear" data-item-id="${esc(it.itemId)}">× 撤销</button>` : ""}
        </div>` : ""}
      </div>
    </li>`;
  }).join("");
  let emptyHtml = `<p class="daily-empty-line">这一天还没有时间线安排。${writable ? "可以把今天想做的事写进小记，或者为它补一条计划。" : ""}</p>`;
  if (writable && !view.day) emptyHtml += `<button type="button" class="btn btn-line btn-small daily-add-plan" data-daily-action="add-plan">${icon("plus")}为这一天写计划</button>`;
  return `<section class="daily-block daily-timeline-block" aria-label="当天安排与打卡" data-progress-done="${prog.done}" data-progress-total="${prog.total}">
    <div class="daily-block-head"><h4>今天的脚步</h4><span class="daily-progress-label">${prog.total ? `已完成 ${prog.done} / ${prog.total}` : "还没有安排"}</span></div>
    ${prog.total ? `<div class="daily-progress-row"><div class="progress-track" role="progressbar" aria-label="当天打卡进度" aria-valuemin="0" aria-valuemax="${prog.total}" aria-valuenow="${handled}"><span style="width:${pct}%"></span></div><span>${handled} / ${prog.total} 已处理</span></div><p class="daily-progress-breakdown">完成 ${prog.done} · 跳过 ${prog.skipped} · 延后 ${prog.postponed}${prog.pending ? ` · 待打卡 ${prog.pending}` : ""}</p>` : ""}
    ${view.items.length ? `<ol class="daily-timeline">${itemsHtml}</ol>` : emptyHtml}
  </section>`;
}

function dailyExpensesHtml(view, writable) {
  const items = view.expenses.map((e) => {
    const c = getCategory(e.category);
    const original = formatMoney(Math.round(Number(e.amount) * 100), e.currency || "CNY");
    const foreign = e.currency && e.currency !== "CNY";
    return `<li class="daily-expense-item"><span class="ov-exp-cat" style="--cat:${c.color};--cat-soft:${c.soft}">${esc(c.glyph)}</span><span class="ov-exp-main"><b>${esc(e.title)}</b><small>${esc(getPerson(e.payer).name)}付${e.createdBy && e.createdBy !== e.payer ? ` · ${esc(getPerson(e.createdBy).name)}记` : ""}${foreign ? ` · ${esc(original)}` : ""}${e.note ? ` · ${esc(e.note)}` : ""}</small></span><strong>${esc(formatCny(e.cnyCents || 0))}</strong></li>`;
  }).join("");
  return `<section class="daily-block daily-spend-block" aria-label="当日花费">
    <div class="daily-block-head"><h4>${icon("wallet")} 当日花费</h4><span class="daily-spend-total">${view.expenses.length ? fmtCnyShort(view.expenseTotalCnyCents) : "未记账"}</span></div>
    ${view.expenses.length ? `<ul class="daily-expense-list">${items}</ul>` : `<p class="daily-empty-line">当天还没有花费。账本里的每一笔，会按日期出现在这里。</p>`}
    <div class="daily-block-actions"><a class="link-quiet" href="${tripHash(activeTripId, "ledger")}">去账本看全部 ${icon("arrow")}</a>${writable ? `<button type="button" class="btn btn-line btn-small" data-daily-action="add-expense">${icon("plus")}记一笔</button>` : ""}</div>
  </section>`;
}

function dailyPhotosHtml(view, writable, date) {
  const photos = Array.isArray(view.photos) ? view.photos : [];
  return `<section class="daily-block daily-photos-block" aria-label="当日照片">
    <div class="daily-block-head"><h4>${icon("camera")} 当日照片</h4><span class="ov-count">${photos.length} 张</span></div>
    ${photos.length ? `<div class="daily-photo-grid">${photos.map((p) => photoThumbHtml(p, "daily-photo")).join("")}</div>` : `<p class="daily-empty-line">今天还没有照片。第一张，会记住这一天的光。</p>`}
    <div class="daily-block-actions"><a class="link-quiet" href="${tripHash(activeTripId, "photos")}">打开相册 ${icon("arrow")}</a>${writable ? `<button type="button" class="btn btn-line btn-small" data-daily-action="add-photo">${icon("plus")}加照片</button>` : ""}</div>
    <span class="sr-only">上传时日期会默认归到 ${esc(date)}。</span>
  </section>`;
}

function dailyNoteHtml(view, draft, writable, archived, rel, hasConflict = false) {
  const charCount = Array.from(draft.note).length;
  const remoteMoodLabel = moodOf(savedMoodOf(view))?.label || "";
  const moods = MOODS.map((m) => `<button type="button" class="mood-chip${draft.mood === m.id ? " active" : ""}" data-mood="${esc(m.id)}" aria-pressed="${draft.mood === m.id}" ${writable ? "" : "disabled"}><span aria-hidden="true">${esc(m.emoji)}</span>${esc(m.label)}</button>`).join("");
  const placeholder = writable ? "今天最想记住的是什么？" : archived ? "已归档 · 只读" : "出发前预览，到了那天再来写。";
  return `<section class="daily-block daily-note-block" aria-label="小记与心情">
    <div class="daily-block-head"><h4>${icon("note")} 小记 · 心情</h4><span id="dailyNoteStatus" class="daily-note-status">${view.log ? esc(logAttribution(view.log)) : "还没写"}</span></div>
    ${hasConflict ? `<div class="daily-conflict" role="alert"><p><b>这一天的小记已被另一位成员修改。</b>你的草稿还在输入框里，尚未覆盖对方。先看清对方当前保存的版本，再决定载入或覆盖。</p><div class="conflict-remote"><small>对方当前版本${remoteMoodLabel ? ` · 心情「${esc(remoteMoodLabel)}」` : ""}</small><div>${savedNoteOf(view) ? esc(savedNoteOf(view)) : "（对方正文为空）"}</div></div><div class="conflict-actions"><button type="button" class="btn btn-ink btn-small" data-daily-conflict="reload">载入对方版本</button><button type="button" class="btn btn-line btn-small" data-daily-conflict="overwrite">用我的版本保存</button></div></div>` : ""}
    <label class="sr-only" for="dailyNote">当天的小记</label>
    <textarea id="dailyNote" class="daily-note-input" maxlength="2000" rows="5" placeholder="${placeholder}" aria-describedby="dailyNoteCount" ${writable ? "" : "disabled"}>${esc(draft.note)}</textarea>
    <div class="daily-note-meta"><span id="dailyNoteCount" class="daily-note-count">${charCount} / 2000</span><span class="daily-note-saved" id="dailyNoteSaved">${draft.dirty ? "" : (moodOf(draft.mood) ? `心情 · ${esc(moodOf(draft.mood).label)}` : "")}</span></div>
    <div class="mood-row" role="group" aria-label="今天的心情">${moods}</div>
    <div class="daily-note-actions">
      ${writable ? `<button type="button" class="btn btn-ink btn-small" id="dailySaveNote"${draft.dirty ? "" : " disabled"}>保存小记</button>` : ""}
      <span id="dailyDraftHint" class="daily-draft-hint" role="status">${draft.dirty ? "有未保存的修改" : ""}</span>
    </div>
    ${dailyNotice ? `<p class="daily-notice" role="status">${esc(dailyNotice)}</p>` : ""}
  </section>`;
}

function renderDaily() {
  const host = $("#dailyContent");
  if (!host || !state) return;
  // 轮询刷新 / 409 刷新时如果用户正在写小记：草稿已在内存里，同时保留焦点、光标与滚动位置，避免打字被打断。
  const activeEl = document.activeElement;
  const focusSnap = activeEl && activeEl.id === "dailyNote" && typeof activeEl.selectionStart === "number"
    ? { start: activeEl.selectionStart, end: activeEl.selectionEnd, scrollTop: activeEl.scrollTop }
    : null;
  const t = state.trip;
  const id = activeTripId;
  const date = route.date || "";
  const dates = listTripDates(t);
  const wrap = (inner) => `<div class="content-wrap daily-wrap">${inner}</div>`;
  if (!isValidYmd(date) || !dates.includes(date)) {
    host.innerHTML = wrap(`<div class="daily-empty">
      <div class="empty-icon">${icon("calendar")}</div>
      <div class="eyebrow">DAILY MODE</div>
      <h2>这一天不在旅程里</h2>
      <p>${date ? `「${esc(date)}」不是这趟旅行的有效日期。` : "还没有选择日期。"}这趟旅行的日期是 ${esc(tripRangeText(t))}。</p>
      <div class="daily-empty-actions"><a class="btn btn-ink" href="${tripHash(id, "days")}">打开每日模式</a><a class="btn btn-line" href="${tripHash(id, "overview")}">回到总览</a></div>
    </div>`);
    return;
  }
  const view = getDayView(t, date);
  const draft = dailyDraftFor(view);
  const today = todayYmd();
  const rel = date < today ? "past" : date === today ? "today" : "future";
  const archived = isArchived();
  const writable = canWriteDate(date);
  const mode = archived ? "archived" : rel;
  const day = view.day;
  const dayIndex = dates.indexOf(date) + 1;
  const city = day?.city || "";
  const cityEn = day?.cityEn || "";
  const flightFallback = (Array.isArray(t.flights) ? t.flights : []).find((f) => f.depDate === date) || null;
  const flightText = day?.flight || (flightFallback ? `${flightFallback.flightNo || "航班"} · ${flightFallback.from || ""} → ${flightFallback.to || ""}${flightFallback.depTime ? ` · ${flightFallback.depTime}` : ""}` : "");
  const stay = (Array.isArray(t.stays) ? t.stays : []).find((s) => isValidYmd(s.checkIn) && isValidYmd(s.checkOut) && s.checkIn <= date && date < s.checkOut) || null;
  let hotelText = day?.hotel || "";
  if (!hotelText && stay) hotelText = `${stay.city || ""} · ${stay.name || (stay.status === "pending" ? "住宿待定" : "住宿")}`;
  const hotelPending = stay?.status === "pending" || /待定|未定|未预订|尚未/.test(hotelText);
  const statusLabel = archived ? "已归档 · 只读" : rel === "today" ? "今天 · 可记录" : rel === "past" ? "已过去 · 可补记" : "出发前预览";
  const statusPhase = archived ? "archived" : rel === "today" ? "active" : rel === "past" ? "completed" : "upcoming";
  const heading = rel === "today" ? "把今天，慢慢过好。" : rel === "future" ? "出发前，先看一眼。" : "回看这一天，慢慢想起。";
  const sub = rel === "today" ? "打卡、花费、照片和小记，都在这一页。" : rel === "future" ? "计划已写好，记录留给那一天。现在只读预览。" : archived ? "归档后的日子仍然可以翻看，只是不再改动。" : "过去的日子也可以补记小记、花费和照片。";
  const dayTitle = day?.title || (rel === "future" ? "这一天的计划还没写" : "空白的一天，也可以有好故事");
  const lunar = getLunar(date);
  const readonlyBanner = writable ? "" : `<div class="daily-readonly-banner ${mode}">${icon(archived ? "archive" : "calendar")}<span>${archived ? "已归档 · 只读。恢复这趟旅行后才能打卡、写小记或上传照片。" : "出发前预览 · 未来日期只读。到了那一天，再来打卡、写小记和上传照片。"}</span></div>`;
  host.innerHTML = wrap(`
    <div class="daily-intro">
      <div class="eyebrow">DAILY MODE · 一天一页</div>
      <h2>${esc(heading)}</h2>
      <p>${esc(sub)}</p>
    </div>
    ${dailyDateStripHtml(dates, date, today)}
    <article class="daily-card" data-daily-date="${esc(date)}">
      <header class="daily-card-head">
        <div class="daily-card-topline">
          <div class="eyebrow">${day ? `DAY ${pad2(dayIndex)} · ${esc(cityEn || city || "TRAVEL DAY")}` : "OPEN DAY · 空白的一天"}</div>
          <span class="status-chip phase-${statusPhase} small">${esc(statusLabel)}</span>
        </div>
        <h3>${esc(dayTitle)}</h3>
        <p class="daily-meta">${icon("calendar")} ${esc(fmtMd(date))} · ${esc(weekdayOf(date))}${lunar ? ` · ${esc(lunar)}` : ""}${city ? ` · ${esc(city)}` : ""}</p>
        ${day?.route ? `<p class="daily-route">${esc(day.route)}</p>` : ""}
        ${day?.summary ? `<p class="daily-summary">${esc(day.summary)}</p>` : ""}
      </header>
      ${flightText || hotelText ? `<div class="daily-pills">
        ${flightText ? `<div class="daily-pill flight">${icon("plane")}<span><small>FLIGHT · 航班</small><b>${esc(flightText)}</b></span></div>` : ""}
        ${hotelText ? `<div class="daily-pill stay${hotelPending ? " pending" : ""}">${icon("bed")}<span><small>STAY · 住宿</small><b>${esc(hotelText)}</b></span></div>` : ""}
      </div>` : ""}
      ${day?.tip ? `<div class="tip-box daily-tip"><span>${esc(day.tip)}</span></div>` : ""}
      ${readonlyBanner}
      ${dailyTimelineHtml(view, date, writable)}
      ${dailyExpensesHtml(view, writable)}
      ${dailyPhotosHtml(view, writable, date)}
      ${dailyNoteHtml(view, draft, writable, archived, rel, dailyHasConflict(draft, view))}
    </article>`);
  if (focusSnap) {
    const noteEl = $("#dailyNote");
    if (noteEl && !noteEl.disabled) {
      noteEl.focus({ preventScroll: true });
      try {
        const len = noteEl.value.length;
        noteEl.setSelectionRange(Math.min(focusSnap.start, len), Math.min(focusSnap.end, len));
        noteEl.scrollTop = focusSnap.scrollTop;
      } catch (_) {}
    }
  }
  // 选中日期在横条中居中（只滚动日期条自身，不强制滚动整页）。
  const stripKey = `${id}:${date}`;
  if (stripKey !== lastDailyStripKey) {
    lastDailyStripKey = stripKey;
    requestAnimationFrame(() => {
      if (!state || route.name !== "trip" || route.tab !== "days" || route.date !== date) return;
      const active = $("#dailyContent .daily-date.is-active");
      const strip = active?.closest(".daily-strip");
      if (active && strip) {
        const left = active.offsetLeft - (strip.clientWidth - active.offsetWidth) / 2;
        strip.scrollLeft = Math.max(0, left);
      }
    });
  }
  observeAndHydratePhotos();
}

function updateDailyDirtyUi() {
  const view = currentDailyView();
  const noteEl = $("#dailyNote");
  if (!view || !noteEl) return;
  const d = dailyDraftFor(view);
  const count = $("#dailyNoteCount"); if (count) count.textContent = `${Array.from(d.note).length} / 2000`;
  const save = $("#dailySaveNote"); if (save) save.disabled = !d.dirty;
  const hint = $("#dailyDraftHint"); if (hint) hint.textContent = d.dirty ? "有未保存的修改" : "";
  const saved = $("#dailyNoteSaved"); if (saved) saved.textContent = d.dirty ? "" : (moodOf(d.mood) ? `心情 · ${moodOf(d.mood).label}` : "");
}
function clearDailyNotice() {
  dailyNotice = "";
  const el = $("#dailyContent .daily-notice");
  if (el) el.remove();
}
function onDailyNoteInput(e) {
  const view = currentDailyView();
  if (!view || !canWriteDate(route.date)) return;
  const d = dailyDraftFor(view);
  d.note = e.target.value;
  d.dirty = dailyIsDirty(d, view);
  delete d.overwriteFor;
  if (!d.dirty) { d.base = noteSnapshot(view.log); $("#dailyContent .daily-conflict")?.remove(); }
  clearDailyNotice();
  updateDailyDirtyUi();
}
function onMoodPick(id) {
  const view = currentDailyView();
  if (!view || !canWriteDate(route.date) || !moodOf(id)) return;
  const d = dailyDraftFor(view);
  d.mood = d.mood === id ? "" : id;
  d.dirty = dailyIsDirty(d, view);
  delete d.overwriteFor;
  if (!d.dirty) { d.base = noteSnapshot(view.log); $("#dailyContent .daily-conflict")?.remove(); }
  for (const btn of $$("#dailyContent [data-mood]")) {
    const on = btn.dataset.mood === d.mood;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", String(on));
  }
  clearDailyNotice();
  updateDailyDirtyUi();
}

async function handleCheckin(itemId, action) {
  if (!state || route.name !== "trip" || route.tab !== "days") return;
  const date = route.date, tripId = activeTripId, epoch = viewEpoch;
  if (isArchived()) { notify("这趟旅行已归档，恢复后才能打卡。", "error"); return; }
  if (!canWriteDate(date)) { notify("未来日期只读，到了那一天再来打卡。", "error"); return; }
  if (isMutating) { notify("正在保存上一条，请稍等一秒", "error"); return; }
  if (action !== "clear" && !["done", "skipped", "postponed"].includes(action)) return;
  const before = getDayView(state.trip, date).items.find((it) => it.itemId === itemId);
  if (!before) return;
  const memberId = await ensureMember();
  if (!memberId) return; // 未选身份：不写、保留现状
  if (epoch !== viewEpoch || activeTripId !== tripId || route.name !== "trip" || route.tab !== "days" || route.date !== date) return;
  // 等待选身份期间 state 可能已被轮询刷新：重新读一次当前状态，避免把已撤销的又点成别的状态。
  const fresh = getDayView(state.trip, date).items.find((it) => it.itemId === itemId);
  if (!fresh) return;
  if (action === "clear" || fresh.status === action) {
    await mutate("clearCheckin", { itemId }, "已撤销打卡");
    return;
  }
  const msg = action === "done" ? "已标记完成" : action === "skipped" ? "已标记跳过" : "已标记延后";
  await mutate("setCheckin", { itemId, date, status: action, by: memberId }, msg);
}

async function saveDailyNote() {
  if (!state || route.name !== "trip" || route.tab !== "days") return;
  const date = route.date, tripId = activeTripId, epoch = viewEpoch;
  if (isArchived()) { notify("这趟旅行已归档，恢复后才能修改小记。", "error"); return; }
  if (!canWriteDate(date)) { notify("未来日期只读，到了那一天再来写。", "error"); return; }
  const view = getDayView(state.trip, date);
  const d = dailyDraftFor(view);
  d.dirty = dailyIsDirty(d, view);
  if (!d.dirty) return;
  if (dailyHasConflict(d, view)) {
    renderDaily();
    notify("这一天的小记刚被另一位成员修改，请先选择「载入对方版本」或「用我的版本保存」。", "error");
    return;
  }
  if (isMutating) { notify("正在保存上一条，请稍等一秒", "error"); return; }
  const note = d.note, mood = d.mood || "";
  if (Array.from(note).length > 2000) { notify("小记最多 2000 字，请精简一下再保存。", "error"); return; }
  const memberId = await ensureMember();
  if (!memberId) return; // 未选身份：不写、草稿原样保留在页面里
  if (epoch !== viewEpoch || activeTripId !== tripId || route.date !== date) return;
  // 选署名期间轮询仍会刷新 state：返回后重新核对，不能沿用 await 前的检查结果。
  const latestView = getDayView(state.trip, date);
  const refreshedDraft = dailyDraftFor(latestView);
  if (dailyHasConflict(refreshedDraft, latestView)) {
    renderDaily();
    notify("等待选择署名时，小记又被另一位成员修改了。请重新对照并选择如何处理。", "error");
    return;
  }
  if (!refreshedDraft.dirty) return;
  clearDailyNotice();
  const result = await mutate("saveDayNote", { date, note, mood, by: memberId }, "小记已保存");
  if (epoch !== viewEpoch || activeTripId !== tripId) return;
  if (result) {
    const savedView = getDayView(state.trip, date);
    drafts.set(dailyDraftKey(tripId, date), { note: savedNoteOf(savedView), mood: savedMoodOf(savedView), dirty: false, base: noteSnapshot(savedView.log) });
    dailyNotice = "小记已保存。";
  }
  if (state && route.name === "trip" && route.tab === "days" && route.date === date) renderDaily();
}

/* ---------------- 行程：一天一天打开（数据驱动，保留计划项 itemId） ---------------- */
function populateDayFields(day) {
  $("#dayDate").value = day.date;
  $("#dayCity").value = day.city || "";
  $("#dayRoute").value = day.route || "";
  $("#dayCityEn").value = day.cityEn || "";
  $("#dayTitle").value = day.title || "";
  $("#daySummary").value = day.summary || "";
  $("#dayFlight").value = day.flight || "";
  $("#dayHotel").value = day.hotel || "";
  $("#daySchedule").value = (day.schedule || []).map((s) => (s.time ? `${s.time}｜${s.text}` : s.text)).join("\n");
  $("#dayTip").value = day.tip || "";
}
function renderDays() {
  if (!state) return;
  const trip = state.trip;
  const days = Array.isArray(trip.days) ? trip.days.slice().sort((a, b) => String(a.date).localeCompare(String(b.date))) : [];
  const cities = [...new Set(days.map((d) => d.city).filter(Boolean))];
  if (cityFilter !== "全部" && !cities.includes(cityFilter)) cityFilter = "全部";
  const heading = $("#itineraryHeading");
  if (heading) heading.textContent = days.length ? `${days.length} 天的行程，一天一天打开` : "把想去的地方，写成一天一天";
  const filters = $("#dayFilters");
  if (filters) {
    filters.innerHTML = days.length
      ? [`<button type="button" class="filter-chip ${cityFilter === "全部" ? "active" : ""}" data-city="全部" aria-pressed="${cityFilter === "全部"}">全部行程 <span class="count">${days.length}</span></button>`]
        .concat(cities.map((c) => `<button type="button" class="filter-chip ${cityFilter === c ? "active" : ""}" data-city="${esc(c)}" aria-pressed="${cityFilter === c}">${esc(c)} <span class="count">${days.filter((d) => d.city === c).length}</span></button>`)).join("")
      : "";
  }
  const filtered = days.filter((d) => cityFilter === "全部" || d.city === cityFilter);
  const list = $("#daysList");
  if (!list) return;
  if (!days.length) {
    list.innerHTML = `<div class="empty-state itinerary-empty"><div class="empty-icon">${icon("route")}</div><h3>这趟旅行还没有行程</h3><p>点「添加一天」，把想去的地方写成一天一天。之后每一笔记录，都会按日期收进每日安排。</p><button type="button" class="btn btn-coral" data-action="add-day">${icon("plus")}添加第一天</button></div>`;
    return;
  }
  if (!filtered.length) {
    list.innerHTML = `<div class="empty-state"><h3>这个城市还没有安排</h3><p>换一个筛选看看，或添加新的一天。</p></div>`;
    return;
  }
  list.innerHTML = filtered.map((day) => {
    const theme = getTheme(day);
    const d = parseYmd(day.date);
    const index = days.findIndex((x) => x.id === day.id) + 1;
    const dailyHref = tripHash(activeTripId, "days", day.date);
    const schedule = (day.schedule || []).map((item) => `<li><time>${esc(item.time || "")}</time><span class="dot-col" aria-hidden="true"></span><span class="sched-text">${esc(item.text)}</span></li>`).join("");
    const lunarText = getLunar(day.date);
    return `<article class="day-card" id="day-${esc(day.id)}" data-day-date="${esc(day.date)}" style="--city:${theme.color};--city-soft:${theme.soft}">
      <a class="day-rail day-rail-link" href="${dailyHref}">
        <div class="rail-day-badge"><span class="day-index">DAY ${String(index).padStart(2, "0")}</span><span class="day-num">${String(d.getDate()).padStart(2, "0")}</span></div>
        <div class="rail-date-meta">
          <span class="day-month">${d.getMonth() + 1}月 ${d.getFullYear()}</span>
          <span class="day-week">${weekdayOf(day.date)}</span>
          ${lunarText ? `<span class="lunar-tag">${esc(lunarText)}</span>` : ""}
        </div>
        <span class="sr-only">打开 ${esc(fmtMd(day.date))} 这一天的每日页</span>
      </a>
      <div class="day-main">
        <div class="day-topline">
          <span class="city-badge">${esc(day.city)}${day.cityEn ? `<span class="city-en">${esc(day.cityEn)}</span>` : ""}</span>
          <span class="day-route">${esc(day.route || day.city)}</span>
          <button type="button" class="icon-btn mobile-edit" data-edit-day="${esc(day.id)}" aria-label="编辑这一天">${icon("edit")}</button>
        </div>
        <h3>${esc(day.title)}</h3>
        ${day.summary ? `<p class="day-summary">${esc(day.summary)}</p>` : ""}
        <div class="travel-details">
          <div class="detail-pill flight">${icon("plane")}<span><small>FLIGHT · 航班</small><b>${esc(day.flight || "今日无航班")}</b></span></div>
          <div class="detail-pill stay">${icon("bed")}<span><small>STAY · 酒店</small><b>${esc(day.hotel || "未填写住宿")}</b></span></div>
        </div>
        ${schedule ? `<ol class="schedule">${schedule}</ol>` : `<p class="day-summary">这一天的安排还空着，点编辑写下来。</p>`}
        <div class="day-bottom">
          ${day.tip ? `<div class="tip-box"><span>${esc(day.tip)}</span></div>` : ""}
          <div class="day-bottom-actions">
            <a class="day-daily-link" href="${dailyHref}">每日记录 ${icon("arrow")}</a>
            <button type="button" class="day-edit" data-edit-day="${esc(day.id)}">${icon("edit")}编辑</button>
          </div>
        </div>
      </div>
    </article>`;
  }).join("");
}

function openDayModal(id = null, trigger = null, opts = {}) {
  if (!state) return;
  if (isArchived()) { notify("这趟旅行已归档，恢复后才能编辑行程。", "error"); return; }
  const trip = state.trip;
  const days = Array.isArray(trip.days) ? trip.days : [];
  let day = id ? days.find((x) => x.id === id) : null;
  if (id && !day) { notify("这条行程已不存在", "error"); return; }
  if (!day && opts.date && isValidYmd(opts.date)) {
    const existing = days.find((d) => d.date === opts.date);
    if (existing) { day = existing; id = existing.id; }
  }
  const dates = listTripDates(trip);
  if (!dates.length) { notify("这趟旅行的起止日期无效，先检查旅行资料。", "error"); return; }
  if (day) {
    editingDayId = day.id;
    editingDaySchedule = (day.schedule || []).map((s) => ({ ...s }));
    populateDayFields(day);
    $("#dayModalTitle").textContent = "编辑这一天";
    $("#dayModalEyebrow").textContent = "EDIT A DAY";
  } else {
    const used = new Set(days.map((d) => d.date));
    let target = (opts.date && dates.includes(opts.date)) ? opts.date : dates.find((d) => !used.has(d));
    if (!target) { notify("这趟旅行的每一天都已排好了，点某一天编辑它。", "error"); return; }
    editingDayId = null;
    editingDaySchedule = [];
    const d = parseYmd(target);
    populateDayFields({ date: target, city: "", route: "", cityEn: "", title: "", summary: "", flight: "今日无航班", hotel: "", schedule: [], tip: "" });
    $("#dayModalTitle").textContent = "再记下一天";
    $("#dayModalEyebrow").textContent = "A NEW DAY";
    void d;
  }
  $("#dayDate").min = trip.startDate; $("#dayDate").max = trip.endDate;
  $("#deleteDayBtn").classList.toggle("hidden", !day);
  dialogBases.delete("dayDialog"); conflictOverrides.delete("dayDialog"); hideDialogConflict("dayDialog");
  if (day) dialogBases.set("dayDialog", daySnapshot(day));
  const session = openDialog("dayDialog", trigger);
  markClean("dayDialog");
  setTimeout(() => focusQuietly($(day ? "#dayTitle" : "#dayCity")), 40);
  return session;
}

/** 新增模式下选中了已有计划的日期：直接切换成编辑那一天，避免同一天出现两份计划。 */
function onDayDateChange() {
  const dialog = $("#dayDialog");
  if (!dialog?.open || !state) return;
  const date = $("#dayDate").value;
  const existing = (state.trip.days || []).find((d) => d.date === date && d.id !== editingDayId);
  if (!existing) return;
  if (editingDayId === null) {
    editingDayId = existing.id;
    editingDaySchedule = (existing.schedule || []).map((s) => ({ ...s }));
    populateDayFields(existing);
    dialogBases.set("dayDialog", daySnapshot(existing)); conflictOverrides.delete("dayDialog"); hideDialogConflict("dayDialog");
    $("#deleteDayBtn").classList.remove("hidden");
    $("#dayModalTitle").textContent = "编辑这一天";
    $("#dayModalEyebrow").textContent = "EDIT A DAY";
    markClean("dayDialog");
    notify("这一天已有安排，已为你打开它的编辑。", "success", "dayDialog");
  } else {
    notify("这一天已有其他安排，请改选一个空档日期。", "error", "dayDialog");
  }
}

async function submitDay(e) {
  e.preventDefault();
  if (!state) return;
  if (isArchived()) { notify("这趟旅行已归档，恢复后才能编辑行程。", "error", "dayDialog"); return; }
  const session = dialogSession.get("dayDialog");
  let targetId = editingDayId;
  if (targetId && !state.trip.days.some((d) => d.id === targetId)) {
    const ok = await askConfirm("这一天已被对方删除", "你们打开的可能是对方刚刚删掉的一天。要不要作为新的一天重新添加？", "作为新的一天添加");
    if (!ok || !isCurrentDialogSession("dayDialog", session, targetId)) return;
    targetId = null; editingDayId = null; editingDaySchedule = [];
  }
  if (targetId && dialogHasConflict("dayDialog")) {
    refreshDialogConflict("dayDialog");
    notify("这一天刚被另一位成员修改，请先选择「载入最新版本」或「覆盖这一天」。", "error", "dayDialog");
    return;
  }
  const date = $("#dayDate").value;
  const dates = listTripDates(state.trip);
  if (!isValidYmd(date) || !dates.includes(date)) { notify("请选择这趟旅行范围内的有效日期", "error", "dayDialog"); return; }
  const conflict = state.trip.days.find((d) => d.date === date && d.id !== targetId);
  if (conflict) {
    if (targetId === null) { onDayDateChange(); }
    notify("这一天已有安排，请直接编辑那一天的已有计划，或改选空档日期。", "error", "dayDialog");
    return;
  }
  const sched = parseScheduleInput($("#daySchedule").value);
  if (!sched.ok) { notify(sched.error, "error", "dayDialog"); return; }
  const existingDay = targetId ? state.trip.days.find((d) => d.id === targetId) : null;
  // 已获明确覆盖授权时也以最新远端 ID 池为准：旧快照里已被对方删掉的 ID 不能提交。
  const schedule = targetId ? attachStableScheduleIds(sched.items, existingDay?.schedule || editingDaySchedule) : sched.items;
  const day = {
    date, city: $("#dayCity").value.trim(), cityEn: $("#dayCityEn").value.trim(),
    route: $("#dayRoute").value.trim() || $("#dayCity").value.trim(), title: $("#dayTitle").value.trim(),
    summary: $("#daySummary").value.trim(), flight: $("#dayFlight").value.trim(), hotel: $("#dayHotel").value.trim(),
    schedule, tip: $("#dayTip").value.trim(),
  };
  if (targetId) day.id = targetId;
  const impact = existingDay ? scheduleCheckinImpact(existingDay, day, state.trip.checkins) : null;
  if (impact?.clearedCount) {
    const detail = impact.dateChanged
      ? `修改日期会清除原日期下的 ${impact.clearedCount} 条打卡（完成 ${impact.byStatus.done}、跳过 ${impact.byStatus.skipped}、延后 ${impact.byStatus.postponed}）。`
      : `本次修改会替换或删除 ${impact.removedItemCount} 条行程项，并清除这些项目的 ${impact.clearedCount} 条打卡（完成 ${impact.byStatus.done}、跳过 ${impact.byStatus.skipped}、延后 ${impact.byStatus.postponed}）。只有时间和正文都没变的项才会保留打卡。`;
    const ok = await askConfirm(impact.dateChanged ? "改期会清除原有打卡" : "保存后打卡会变化", `${detail}账本、照片和小记不受影响。`, impact.dateChanged ? "确认改期" : "保存并更新打卡");
    if (!ok || !isCurrentDialogSession("dayDialog", session, targetId)) return;
    if (dialogHasConflict("dayDialog")) { refreshDialogConflict("dayDialog"); notify("这一天又被另一位成员修改了，请重新确认。", "error", "dayDialog"); return; }
  }
  const result = await mutate("saveDay", { day, scheduleIdentity: "explicit-v2" }, targetId ? "这一天已更新" : "新的一天已加入行程", "dayDialog");
  if (result && isCurrentDialogSession("dayDialog", session)) {
    markClean("dayDialog"); closeDialog("dayDialog", { force: true }); restoreFocusSoon();
  }
}

async function deleteCurrentDay() {
  if (!editingDayId || !state) return;
  const targetId = editingDayId, session = dialogSession.get("dayDialog");
  const day = state.trip.days.find((x) => x.id === targetId);
  if (!day) { closeDialog("dayDialog", { force: true }); notify("这一天已经被删除", "error"); return; }
  const ok = await askConfirm("删除这一天的行程？", `「${day.title}」会从共享行程移除，当天的计划与打卡也会一起移除；照片、小记和账本记录会保留。`, "确认删除");
  if (!ok || !isCurrentDialogSession("dayDialog", session, targetId)) return;
  const result = await mutate("deleteDay", { id: targetId }, "这一天已删除", "dayDialog");
  if (result && isCurrentDialogSession("dayDialog", session)) { markClean("dayDialog"); closeDialog("dayDialog", { force: true }); restoreFocusSoon(); }
}

/* ---------------- 账本 ---------------- */
function bigMoney(cents) {
  const text = formatCny(Math.abs(cents));
  const dot = text.lastIndexOf(".");
  const sign = cents < 0 ? "−" : "";
  if (dot < 0) return `<span class="currency-symbol">¥</span><strong>${sign}${esc(text.slice(1))}</strong>`;
  return `<span class="currency-symbol">¥</span><strong>${sign}${esc(text.slice(1, dot))}</strong><span class="cents">${esc(text.slice(dot))}</span>`;
}
function renderLedger() {
  if (!state) return;
  const t = state.trip;
  const expenses = t.expenses || [];
  const ledger = computeLedger(expenses, t.participants);
  const validPersonIds = new Set((t.participants || []).map((p) => p.id));
  // 与 computeLedger 完全同口径：过滤无效成员，空分摊沿用「全员均摊」；至少一笔有效分摊人数 > 1 才算有共同花费。
  const hasShared = expenses.some((e) => {
    const split = new Set((Array.isArray(e.splitBetween) ? e.splitBetween : []).filter((id) => validPersonIds.has(id)));
    return (split.size || validPersonIds.size) > 1;
  });
  const allPersonal = expenses.length > 0 && !hasShared;
  const categories = Object.entries(ledger.categoryTotals).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const currencyChips = Object.entries(ledger.totalByCurrency).filter(([, v]) => v.cents > 0).map(([code, v]) => `<span class="currency-chip">${esc(currencyOf(code).name)} ${esc(formatMoney(v.cents, code))}</span>`).join("");
  const legend = categories.map(([name, cents]) => { const c = getCategory(name); return `<span><i style="background:${c.color}"></i>${esc(name)} ${(ledger.totalCnyCents ? cents / ledger.totalCnyCents * 100 : 0).toFixed(0)}%</span>`; }).join("");
  const bar = categories.map(([name, cents]) => `<span style="width:${Math.max(1, cents / Math.max(1, ledger.totalCnyCents) * 100).toFixed(2)}%;background:${getCategory(name).color}"></span>`).join("");
  const side = expenses.length
    ? allPersonal
      ? `<div class="eyebrow">SPENDING MIX · 花费构成</div><p>当前记录的旅行花费，按类别拆开看。</p><div class="category-bar">${bar}</div><div class="category-legend">${legend}</div>`
      : `<div class="eyebrow">SPENDING MIX</div><p>${esc(getPeopleLabel())}的共同花费，按类别拆开看。</p><div class="category-bar">${bar}</div><div class="category-legend">${legend}</div>`
    : `<div class="eyebrow">HOW IT WORKS</div><p>记下谁付了钱、这笔钱由谁一起分。系统会自动算出垫付、应承担和谁欠谁。</p><button type="button" class="btn btn-small btn-cream" data-action="add-expense">${icon("plus")}记下第一笔</button>`;
  const peopleHtml = ledger.balances.map((p) => {
    const netClass = p.netCents > 0 ? "positive" : p.netCents < 0 ? "negative" : "zero";
    const hasActivity = p.paidCents > 0 || p.owedCents > 0;
    const netText = p.netCents > 0 ? `应收 ${formatCny(p.netCents)}`
      : p.netCents < 0 ? `应付 ${formatCny(-p.netCents)}`
        : allPersonal ? (hasActivity ? "个人承担 · 无需收付" : "暂无收付") : "已两清";
    const roleText = p.netCents > 0 ? "垫付得比较多"
      : p.netCents < 0 ? "待还一点给对方"
        : allPersonal ? (hasActivity ? "个人承担" : "暂无收付") : "当前不用收付";
    return `<div class="person-card" style="--person:${esc(p.color)};--person-soft:${esc(p.soft)}">
      <div class="person-head"><span class="avatar" aria-hidden="true" style="background:${esc(p.color)}">${esc(initials(p.name))}</span><div><div class="person-name">${esc(p.name)}</div><div class="person-role">${roleText}</div></div></div>
      <div class="person-lines"><div><span>已垫付</span><b>${formatCny(p.paidCents)}</b></div><div><span>应承担</span><b>${formatCny(p.owedCents)}</b></div></div>
      <div class="net-line ${netClass}">${netText}</div>
    </div>`;
  }).join("");
  let settleHtml = "";
  if (!expenses.length) settleHtml = `<div class="settled">${icon("wallet")}还没有花费。记下第一笔，谁欠谁马上算给你看。</div>`;
  else if (!ledger.settlement.length) settleHtml = allPersonal
    ? `<div class="settled personal-settled">${icon("wallet")}<span>当前账目均为个人承担，没有需要互相转账的金额。</span></div>`
    : `<div class="settled">${icon("check")}<span>你们目前彼此两清。</span></div>`;
  else {
    settleHtml = `<div class="transfer-list">` + ledger.settlement.map((tr) => {
      const from = getPerson(tr.from), to = getPerson(tr.to);
      return `<div class="transfer"><span class="from"><span class="avatar" aria-hidden="true" style="background:${esc(from.color)}">${esc(initials(from.name))}</span>${esc(from.name)}</span><span class="transfer-arrow">付给${icon("arrow")}</span><span class="to"><span class="avatar" aria-hidden="true" style="background:${esc(to.color)}">${esc(initials(to.name))}</span>${esc(to.name)}</span><strong>${formatCny(tr.amountCents)}</strong></div>`;
    }).join("") + `</div>`;
  }
  const settleTitle = !ledger.settlement.length && allPersonal ? "结清说明" : "这样结清最简单";
  const settleSub = ledger.settlement.length
    ? "只显示最少的转账步骤。谁「付给」谁，直接照这个转。"
    : allPersonal
      ? "当前账目均为个人承担，不生成互相转账。"
      : expenses.length ? "当前没有需要互相转账的欠款。" : "记下第一笔后，这里会列出最少的转账步骤。";

  const catOptions = [...new Set(["全部", ...CATEGORIES.map((c) => c.name), ...expenses.map((e) => e.category)])];
  const payerIds = t.participants.map((p) => p.id);
  if (!catOptions.includes(ledgerFilters.category)) ledgerFilters.category = "全部";
  if (ledgerFilters.payer !== "全部" && !payerIds.includes(ledgerFilters.payer)) ledgerFilters.payer = "全部";
  const label = getPeopleLabel();
  const subtitle = $("#ledgerSubtitle");
  if (subtitle) subtitle.textContent = `每一笔都算进总账。外币按记账时填写的汇率折成人民币，${label}的账自动算清。`;

  $("#ledgerContent").innerHTML = `
    <div class="total-card">
      <div><div class="eyebrow">TOTAL SPENT · 总花费</div><div class="total-amount">${bigMoney(ledger.totalCnyCents)}</div><p class="total-meta">共 ${expenses.length} 笔花费${allPersonal ? " · 均为个人承担" : ""} · 折算为人民币</p>${currencyChips ? `<div class="currency-chips">${currencyChips}</div>` : ""}</div>
      <div class="total-side">${side}</div>
    </div>
    <div class="section-mini-title">两个人的账 <small>点上方「记一笔」可随时记账</small></div>
    <div class="people-grid">${peopleHtml}</div>
    <div class="settle-panel">
      <div class="panel"><h3>${settleTitle}</h3><p class="panel-sub">${settleSub}</p>${settleHtml}</div>
      <div class="panel guide"><h3>记账小提示</h3><p>• 付款人是实际掏钱的人；分摊人是一起承担这笔钱的人。</p><p>• 只给其中一个人买的东西，分摊只勾那一个人。</p><p>• 对方手机上记一笔，你的页面几秒内就会同步。</p></div>
    </div>
    <div class="ledger-list-head">
      <h3>花费明细 <small id="ledgerCountLabel">/ ${expenses.length} 笔</small></h3>
      <div class="ledger-filter">
        <select class="filter-select" id="catFilter" aria-label="按类别筛选">${catOptions.map((x) => `<option value="${esc(x)}" ${ledgerFilters.category === x ? "selected" : ""}>${x === "全部" ? "全部类别" : esc(x)}</option>`).join("")}</select>
        <select class="filter-select" id="payerFilter" aria-label="按付款人筛选"><option value="全部" ${ledgerFilters.payer === "全部" ? "selected" : ""}>全部付款人</option>${t.participants.map((p) => `<option value="${esc(p.id)}" ${ledgerFilters.payer === p.id ? "selected" : ""}>${esc(p.name)}付款</option>`).join("")}</select>
      </div>
    </div>
    <div id="expenseListSlot"></div>`;
  renderExpenseListOnly();
}
function filteredExpenses() {
  return (state.trip.expenses || []).filter((e) => {
    if (ledgerFilters.category !== "全部" && e.category !== ledgerFilters.category) return false;
    if (ledgerFilters.payer !== "全部" && e.payer !== ledgerFilters.payer) return false;
    return true;
  }).sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
}
function renderExpenseListOnly() {
  const slot = $("#expenseListSlot");
  if (!slot || !state) return;
  const expenses = state.trip.expenses || [], filtered = filteredExpenses();
  if ($("#ledgerCountLabel")) $("#ledgerCountLabel").textContent = `/ ${filtered.length} 笔`;
  slot.innerHTML = expenses.length
    ? `<div class="expenses">${filtered.length ? filtered.map(expenseRow).join("") : `<div class="empty-ledger"><h3>这个筛选下没有账目</h3><p>换一个类别或付款人看看。</p></div>`}</div><p class="rate-footnote">总花费按每笔记账时的汇率折算为人民币。分摊除不尽时，多出的 1 分按名单顺序记给前一位。</p>`
    : `<div class="empty-ledger"><div class="empty-icon">${icon("wallet")}</div><h3>第一笔，从今天开始记</h3><p>机票、酒店、一顿饭或一瓶水都可以。选好付款人和谁一起分摊，欠款会自己算出来。</p><button type="button" class="btn btn-coral" data-action="add-expense">${icon("plus")}记下第一笔花费</button></div>`;
}
function expenseRow(e) {
  const c = getCategory(e.category), p = getPerson(e.payer);
  const allIds = state.trip.participants.map((x) => x.id);
  const validIds = new Set(allIds);
  const split = [...new Set((e.splitBetween || []).filter((id) => validIds.has(id)))];
  const effSplit = split.length ? split : allIds;
  const isEven = effSplit.length === allIds.length && allIds.every((id) => effSplit.includes(id));
  const splitText = isEven ? "两人均摊" : effSplit.length === 1 ? `仅${effSplit.map((id) => getPerson(id).name).join("")}` : `${effSplit.map((id) => getPerson(id).name).join("、")}分摊`;
  const splitClass = effSplit.length === 1 ? "personal" : "shared";
  const originalCents = Math.round(Number(e.amount) * 100);
  const sub = e.currency === "CNY" ? "人民币" : `≈ ${formatCny(e.cnyCents)}`;
  return `<div class="expense-row" role="button" tabindex="0" data-edit-expense="${esc(e.id)}" style="--cat:${c.color};--cat-soft:${c.soft};--payer:${p.textColor || "#3B554F"};--payer-soft:${esc(p.soft)}">
    <div class="cat-icon">${esc(c.glyph)}</div>
    <div class="expense-main"><div class="expense-title">${esc(e.title)}</div>${e.note ? `<div class="expense-note">${esc(e.note)}</div>` : ""}</div>
    <div class="expense-meta"><span>${esc(dateShort(e.date))}</span><span class="payer-chip">${esc(p.name)}付</span><span class="split-chip ${splitClass}" title="${splitClass === "personal" ? "个人承担" : "共同分摊"}">${esc(splitText)}</span>${e.createdBy ? `<span class="created-by-chip">${esc(getPerson(e.createdBy).name)}记</span>` : ""}</div>
    <div class="expense-amount"><b>${esc(formatMoney(originalCents, e.currency))}</b><small>${esc(sub)}</small></div>
    <span class="row-edit-hint" aria-hidden="true">${icon("chevron")}</span>
  </div>`;
}
function renderExpenseCategories() {
  $("#categoryPicker").innerHTML = CATEGORIES.map((c) => `<button type="button" class="cat-pick ${selectedCategory === c.name ? "active" : ""}" data-cat="${esc(c.name)}" aria-pressed="${selectedCategory === c.name}" style="--cat:${c.color};--cat-soft:${c.soft}"><i></i>${esc(c.name)}</button>`).join("");
}
function fillPeopleControls(selectedPayer, selectedSplit) {
  const people = state.trip.participants;
  $("#expensePayer").innerHTML = people.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("");
  $("#expensePayer").value = people.some((p) => p.id === selectedPayer) ? selectedPayer : people[0].id;
  const split = selectedSplit && selectedSplit.length ? selectedSplit.filter((id) => people.some((p) => p.id === id)) : people.map((p) => p.id);
  const finalSplit = split.length ? split : people.map((p) => p.id);
  $("#splitPicker").innerHTML = people.map((p) => `<label class="split-person ${finalSplit.includes(p.id) ? "checked" : ""}" style="--person:${esc(getPerson(p.id).textColor)};--person-soft:${esc(p.soft)}"><input type="checkbox" value="${esc(p.id)}" ${finalSplit.includes(p.id) ? "checked" : ""}><span class="avatar" aria-hidden="true" style="background:${esc(p.color)}">${esc(initials(p.name))}</span><span>${esc(p.name)}</span><span class="checkmark" aria-hidden="true">${icon("check")}</span></label>`).join("");
}
function updateExpensePreview() {
  const currency = $("#expenseCurrency").value;
  const amount = $("#expenseAmount").value.trim();
  const rate = currency === "CNY" ? 1 : $("#expenseRate").value.trim();
  const split = $$("#splitPicker input:checked").map((x) => x.value);
  const preview = $("#splitPreview");
  if (!amount) {
    preview.textContent = "输入金额并选择币种，自动折算人民币";
    preview.classList.remove("preview-invalid");
    preview.classList.add("preview-guidance");
    return { ok: false, error: "" };
  }
  const v = validateExpenseInput({ amount, currency, rate, splitBetween: split });
  if (!v.ok) {
    preview.innerHTML = `<span>${esc(v.error)}</span>`;
    preview.classList.remove("preview-guidance");
    preview.classList.add("preview-invalid");
    return v;
  }
  preview.classList.remove("preview-invalid", "preview-guidance");
  const symbol = currencyOf(currency).symbol;
  const breakdown = split.map((id) => `${getPerson(id).name} ${formatCny(v.shares[id])}`).join(" · ");
  preview.innerHTML = `${symbol}${esc(amount)}${currency !== "CNY" ? ` × ${esc(String(rate))} = ` : " = "}<b>${formatCny(v.cnyCents)}</b><br><span>${split.length === 1 ? "由一人承担" : esc(breakdown)}</span>`;
  return v;
}
function defaultExpenseDate() {
  if (!state) return "";
  if (route.name === "trip" && route.tab === "days" && isValidYmd(route.date)) return route.date;
  const today = todayYmd();
  const t = state.trip;
  if (isValidYmd(t.startDate) && isValidYmd(t.endDate) && today >= t.startDate && today <= t.endDate) return today;
  return isValidYmd(t.startDate) ? t.startDate : (isValidYmd(today) ? today : "");
}
function openExpenseModal(id = null, trigger = null, opts = {}) {
  if (!state) return;
  if (isArchived()) { notify("这趟旅行已归档，恢复后才能记账。", "error"); return; }
  editingExpenseId = id;
  const exp = id ? state.trip.expenses.find((e) => e.id === id) : null;
  if (id && !exp) { notify("这笔账目已不存在", "error"); return; }
  dialogBases.delete("expenseDialog"); conflictOverrides.delete("expenseDialog"); hideDialogConflict("expenseDialog");
  if (exp) dialogBases.set("expenseDialog", expenseSnapshot(exp));
  $("#expenseModalTitle").textContent = exp ? "修改这笔花费" : "记一笔花费";
  $("#expenseModalEyebrow").textContent = exp ? "EDIT AN EXPENSE" : "ADD AN EXPENSE";
  $("#deleteExpenseBtn").classList.toggle("hidden", !exp);
  $("#expenseDate").min = state.trip.startDate; $("#expenseDate").max = state.trip.endDate;
  const shortNames = { CNY: "人民币", MYR: "马币", THB: "泰铢", USD: "美元", SGD: "新币" };
  $("#expenseCurrency").innerHTML = Object.entries(CURRENCY_META).map(([code]) => `<option value="${code}">${code} ${shortNames[code] || code}</option>`).join("");
  selectedCategory = exp?.category || "餐饮";
  renderExpenseCategories();
  $("#expenseTitle").value = exp?.title || "";
  let initialDate = exp?.date || defaultExpenseDate();
  if (opts.date && isValidYmd(opts.date) && listTripDates(state.trip).includes(opts.date)) initialDate = opts.date;
  $("#expenseDate").value = initialDate;
  // 初始化当前币种的汇率缓存：编辑时用原票汇率，切走再切回不被默认值覆盖。
  rateCache = {};
  for (const code of Object.keys(CURRENCY_META)) rateCache[code] = String(state.trip.rates?.[code] || "");
  if (exp) { rateCache[exp.currency] = String(exp.rate); $("#expenseAmount").value = exp.amount; $("#expenseCurrency").value = exp.currency; $("#expenseRate").value = exp.rate; }
  else { $("#expenseAmount").value = ""; $("#expenseCurrency").value = "MYR"; $("#expenseRate").value = rateCache.MYR || "1.69"; }
  rateCacheLastCode = $("#expenseCurrency").value; // 编辑非 MYR 账目时，首次切币种也要从当前币种回存旧汇率
  fillPeopleControls(exp?.payer || state.trip.participants[0].id, exp?.splitBetween);
  $("#expenseNote").value = exp?.note || "";
  syncRateLock(); updateExpensePreview();
  openDialog("expenseDialog", trigger);
  markClean("expenseDialog");
  setTimeout(() => focusQuietly($(exp ? "#expenseAmount" : "#expenseTitle")), 40);
}
function syncRateLock() {
  const isCny = $("#expenseCurrency").value === "CNY";
  $("#expenseRate").readOnly = isCny;
  if (isCny) $("#expenseRate").value = "1";
  const code = $("#expenseCurrency").value;
  $("#rateHint").textContent = isCny ? "人民币记账：金额直接计入总账。" : `参考默认 1 ${code} ≈ ${state.trip.rates?.[code] || "—"} 人民币（最多4位小数），可按实际换汇修改。`;
}
async function submitExpense(e) {
  e.preventDefault();
  if (!state) return;
  if (isArchived()) { notify("这趟旅行已归档，恢复后才能记账。", "error", "expenseDialog"); return; }
  const session = dialogSession.get("expenseDialog");
  let targetId = editingExpenseId;
  if (targetId && !state.trip.expenses.some((x) => x.id === targetId)) {
    const ok = await askConfirm("这笔账目已被对方删除", "原账目刚刚被对方删掉。要把它作为一笔新账重新记入账本吗？", "作为新账记下");
    if (!ok || !isCurrentDialogSession("expenseDialog", session, targetId)) return;
    targetId = null; editingExpenseId = null;
  }
  if (targetId && dialogHasConflict("expenseDialog")) {
    refreshDialogConflict("expenseDialog");
    notify("这笔账刚被另一位成员修改，请先选择「载入最新版本」或「覆盖这笔账」。", "error", "expenseDialog");
    return;
  }
  const currency = $("#expenseCurrency").value;
  const rawAmount = $("#expenseAmount").value.trim(), rawRate = currency === "CNY" ? 1 : $("#expenseRate").value.trim();
  const splitBetween = $$("#splitPicker input:checked").map((x) => x.value);
  const v = validateExpenseInput({ amount: rawAmount, currency, rate: rawRate, splitBetween });
  if (!v.ok) { notify(v.error, "error", "expenseDialog"); return; }
  const title = $("#expenseTitle").value.trim();
  const date = $("#expenseDate").value;
  if (!title || !isValidCalendarDate(date)) { notify("请填写消费项目与有效日期", "error", "expenseDialog"); return; }
  if (!listTripDates(state.trip).includes(date)) { notify("消费日期需要在这趟旅行的日期范围内", "error", "expenseDialog"); return; }
  const memberId = await ensureMember();
  if (!memberId) return; // 未选身份：不写，弹窗里的输入原样保留
  if (!isCurrentDialogSession("expenseDialog", session, targetId === null ? null : targetId)) return;
  // 选署名可能等待数秒，轮询在此期间仍会刷新 state；返回后必须重新核对同一对象是否已变/已删。
  if (targetId && dialogHasConflict("expenseDialog")) {
    refreshDialogConflict("expenseDialog");
    notify("等待选择署名时，这笔账又被修改了。请重新对照并选择如何处理，本次尚未保存。", "error", "expenseDialog");
    return;
  }
  if (targetId && !state.trip.expenses.some((x) => x.id === targetId)) {
    notify("等待选择署名时，这笔账已被另一位成员删除，本次尚未保存。请重新提交或关闭。", "error", "expenseDialog");
    return;
  }
  const expense = {
    title, category: selectedCategory, date,
    amount: v.amount, currency, rate: v.rate, payer: $("#expensePayer").value, splitBetween, note: $("#expenseNote").value.trim(),
    createdBy: memberId,
  };
  if (targetId) expense.id = targetId;
  const result = await mutate("saveExpense", { expense }, targetId ? "这笔花费已更新" : "已记入共享账本", "expenseDialog");
  if (result && isCurrentDialogSession("expenseDialog", session)) { markClean("expenseDialog"); closeDialog("expenseDialog", { force: true }); restoreFocusSoon(); }
}
async function deleteExpenseById(id, trigger = null) {
  if (!state || isArchived()) { notify("这趟旅行已归档，恢复后才能修改账本。", "error"); return; }
  const exp = state.trip.expenses.find((e) => e.id === id); if (!exp) { renderLedger(); return; }
  const ok = await askConfirm("删除这笔花费？", `「${exp.title}」 ${formatMoney(Math.round(exp.amount * 100), exp.currency)} 删除后，总花费和欠款会立即重算，无法恢复。`, "确认删除");
  if (!ok) return;
  const result = await mutate("deleteExpense", { id }, "这笔花费已删除", $("#expenseDialog").open ? "expenseDialog" : null);
  if (result && editingExpenseId === id && $("#expenseDialog").open) { markClean("expenseDialog"); closeDialog("expenseDialog", { force: true }); }
  restoreFocusSoon();
}

/* ---------------- 成员称呼 ---------------- */
function openPeopleModal(trigger = null) {
  if (!state) return;
  if (isArchived()) { notify("这趟旅行已归档，恢复后才能修改称呼。", "error"); return; }
  dialogBases.set("peopleDialog", peopleSnapshot(state.trip.participants)); conflictOverrides.delete("peopleDialog"); hideDialogConflict("peopleDialog");
  $("#peopleInputs").innerHTML = state.trip.participants.map((p) => `<label class="people-input-row" style="--person:${esc(p.color)}"><span class="avatar" aria-hidden="true" style="background:${esc(p.color)}">${esc(initials(p.name))}</span><input type="text" data-person-id="${esc(p.id)}" maxlength="12" value="${esc(p.name)}" aria-label="${esc(p.name)}的称呼"><small>共享</small></label>`).join("");
  openDialog("peopleDialog", trigger);
  markClean("peopleDialog");
}
async function submitPeople(e) {
  e.preventDefault();
  if (!state) return;
  if (dialogHasConflict("peopleDialog")) {
    refreshDialogConflict("peopleDialog");
    notify("共享成员的称呼刚被另一位成员修改，请先选择如何处理。", "error", "peopleDialog");
    return;
  }
  const session = dialogSession.get("peopleDialog");
  const inputs = $$("[data-person-id]", $("#peopleInputs"));
  const participants = state.trip.participants.map((p) => ({ id: p.id, name: inputs.find((i) => i.dataset.personId === p.id)?.value.trim() || "" }));
  if (participants.some((p) => !p.name)) { notify("名字不能为空", "error", "peopleDialog"); return; }
  if (new Set(participants.map((p) => p.name)).size !== participants.length) { notify("两个人的称呼不能重复", "error", "peopleDialog"); return; }
  const result = await mutate("updateParticipants", { participants }, "称呼已更新", "peopleDialog");
  if (result && isCurrentDialogSession("peopleDialog", session)) { markClean("peopleDialog"); closeDialog("peopleDialog", { force: true }); restoreFocusSoon(); }
}

/* ---------------- 相册：增量渲染、视口懒加载、并发上限 4、失败可重试 ---------------- */
/** v2 规范日期优先用 photo.date；旧数据 date 为空时才用 dayId 镜像找到对应计划日。 */
function photoDateOf(photo) {
  if (typeof photo?.date === "string" && photo.date) return photo.date;
  if (photo?.dayId) {
    const day = (state?.trip?.days || []).find((d) => d.id === photo.dayId);
    if (day?.date) return day.date;
  }
  return "";
}
function photosGroupData() {
  const trip = state.trip;
  const days = Array.isArray(trip.days) ? trip.days : [];
  const photos = (trip.photos || []).slice().sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  const dayByDate = new Map(days.map((d, i) => [d.date, { day: d, index: i + 1 }]));
  const allDates = listTripDates(trip);
  const dateOrder = new Map(allDates.map((d, i) => [d, i + 1]));
  const groupsMap = new Map();
  for (const photo of photos) {
    let key, label, sub = "", color = "#A45134", order = 9999;
    if (photoGroupMode === "location") {
      key = String(photo.location || "").trim() || "未标记地点";
      label = key;
    } else {
      const date = photoDateOf(photo);
      key = date || "unassigned";
      if (date) {
        const info = dayByDate.get(date);
        if (info) {
          label = `${dateShort(date)} · ${weekdayOf(date)} · ${info.day.city}`;
          sub = info.day.title || "";
          color = getTheme(info.day).group;
          order = info.index;
        } else {
          label = `${dateShort(date)} · ${weekdayOf(date)} · 空白日`;
          sub = "这一天的计划还空着，照片先留在这里";
          color = "#365E5E";
          order = dateOrder.get(date) ?? 9000;
        }
      } else {
        label = "未指定日期"; sub = "以后补充或归入某一天"; order = 99999; color = "#687670";
      }
    }
    if (!groupsMap.has(key)) groupsMap.set(key, { key, label, sub, color, order, photos: [] });
    groupsMap.get(key).photos.push(photo);
  }
  const groups = [...groupsMap.values()];
  if (photoGroupMode === "location") for (const g of groups) g.sub = `${g.photos.length} 张`;
  groups.sort((a, b) => photoGroupMode === "day"
    ? (a.order - b.order) || a.label.localeCompare(b.label, "zh-CN")
    : (b.photos.length - a.photos.length) || a.label.localeCompare(b.label, "zh-CN"));
  return { photos, groups };
}

function renderPhotosIfNeeded(force = false) {
  if (!state) return;
  const trip = state.trip;
  const { photos, groups } = photosGroupData();
  const sig = JSON.stringify([activeTripId, photoGroupMode, groups.map((g) => ({ k: g.key, l: g.label, s: g.sub, c: g.color, photos: g.photos.map((p) => [p.id, photoDateOf(p), p.location, p.caption, p.width, p.height, p.uploadedBy]) }))]);
  if (!force && sig === photoRenderSignature) return; // 只是账本/备注无关变动时，绝不动相册 DOM
  photoRenderSignature = sig;

  const toolbar = `<div class="photo-toolbar"><div class="view-toggle" role="group" aria-label="照片归类方式"><button type="button" data-photo-mode="day" class="${photoGroupMode === "day" ? "active" : ""}" aria-pressed="${photoGroupMode === "day"}">按天翻看</button><button type="button" data-photo-mode="location" class="${photoGroupMode === "location" ? "active" : ""}" aria-pressed="${photoGroupMode === "location"}">按地点找寻</button></div><span class="photo-count">共 ${photos.length} 张 · 已私密保存</span></div>`;
  const host = $("#photoContent");
  if (!host) return;
  if (!photos.length) {
    host.innerHTML = toolbar + `<div class="empty-photos"><div class="empty-icon">${icon("camera")}</div><h3>相册还在等第一帧光</h3><p>选一张旅途里的照片上传，给它选个日子（也可以先不选，或选一个没写计划的空白日）、写下地点和一句备注。</p><button type="button" class="btn btn-coral" data-action="add-photo">${icon("plus")}上传第一张照片</button></div>`;
    return;
  }
  host.innerHTML = toolbar + `<div class="photo-groups">${groups.map((g) => `<section class="photo-group" style="--group-color:${esc(g.color)}">
    <div class="photo-group-head">${photoGroupMode === "day" ? `<span class="group-index">${g.order < 9999 ? String(g.order).padStart(2, "0") : "—"}</span>` : icon("pin")}<h3>${esc(g.label)}</h3><p>${esc(g.sub)}</p></div>
    <div class="photo-grid">${g.photos.map((photo) => {
      const ratio = photo.width && photo.height ? `${photo.width} / ${photo.height}` : "4 / 3";
      const date = photoDateOf(photo);
      const dayLabel = date ? dateShort(date) : "";
      return `<button type="button" class="photo-card" data-photo-id="${esc(photo.id)}" title="点开查看或修改备注">
        <span class="photo-image-wrap" style="aspect-ratio:${ratio}"><span class="photo-placeholder">${icon("image")}</span><img data-photo-src="${esc(photo.id)}" alt="${esc(photo.caption || "旅行照片")}" style="aspect-ratio:${ratio}" loading="lazy" decoding="async"><span class="photo-fail hidden">加载失败 · 点此重试</span></span>
        <span class="photo-caption">${photo.caption ? `<b>${esc(photo.caption)}</b>` : `<b>给这一刻写句备注</b>`}<small>${icon("pin")}${esc([photo.location || "未标记地点", dayLabel].filter(Boolean).join(" · "))}</small></span>
      </button>`;
    }).join("")}</div></section>`).join("")}</div>`;
  observeAndHydratePhotos();
}

function observeAndHydratePhotos() {
  if (mediaObserver) mediaObserver.disconnect();
  if (typeof IntersectionObserver === "undefined") return;
  mediaObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        mediaObserver.unobserve(entry.target);
        const img = entry.target;
        loadPhotoIntoElement(img).catch(() => {});
      }
    }
  }, { rootMargin: "350px 0px" });
  for (const img of $$("img[data-photo-src]")) {
    if (img.classList.contains("loaded")) continue; // 已加载的图不必在切换视图/轮换链接后重复请求
    const pid = img.dataset.photoSrc;
    const cached = photoUrls.get(pid);
    if (cached && Date.now() - cached.fetchedAt < 8 * 60 * 1000) { applyImgSrc(img, cached.url); }
    else mediaObserver.observe(img);
  }
}

function fetchPhotoUrl(pid, force = false) {
  const cached = photoUrls.get(pid);
  if (!force && cached && Date.now() - cached.fetchedAt < 8 * 60 * 1000) return Promise.resolve(cached.url);
  const tripId = activeTripId, epoch = viewEpoch;
  return new Promise((resolve, reject) => {
    mediaQueue.push({ pid, force, resolve, reject, tripId, epoch });
    drainMediaQueue();
  });
}
function clearMediaQueue() {
  while (mediaQueue.length) {
    const job = mediaQueue.shift();
    const err = new Error("会话已重置");
    err.code = "ABORTED";
    job.reject(err);
  }
}
function drainMediaQueue() {
  while (activeMediaRequests < 4 && mediaQueue.length) {
    const job = mediaQueue.shift();
    const reqToken = token;
    if (!reqToken || job.epoch !== viewEpoch || job.tripId !== activeTripId) {
      const err = new Error("会话已更新");
      err.code = "ABORTED";
      job.reject(err);
      continue;
    }
    activeMediaRequests += 1;
    api.getMediaUrl(job.tripId, job.pid)
      .then(({ data }) => {
        // 旧会话/旧 trip 的迟到成功不写入新会话的缓存。
        if (reqToken !== token || job.epoch !== viewEpoch || job.tripId !== activeTripId) { const err = new Error("会话已更新"); err.code = "ABORTED"; job.reject(err); return; }
        photoUrls.set(job.pid, { url: data.url, fetchedAt: Date.now() });
        job.resolve(data.url);
      })
      .catch((err) => { job.reject(err); }) // 401 交给持有 img/弹窗会话的调用方处理，避免旧请求误清新 token
      .finally(() => { activeMediaRequests -= 1; drainMediaQueue(); });
  }
}

/** 该 img 仍是当前会话里代表 pid 的在册节点？（防旧 onerror / 旧定时器干扰重渲染后的新 img 或新会话） */
function isCurrentPhotoImg(img, pid, sessionToken) {
  return sessionToken === token && Boolean(img) && document.contains(img) && img.dataset.photoSrc === pid;
}
function clearPhotoRetryTimer(img) {
  if (img && img._photoRetryTimer) { clearTimeout(img._photoRetryTimer); img._photoRetryTimer = 0; }
}
function schedulePhotoRetry(img, pid, sessionToken) {
  if (!isCurrentPhotoImg(img, pid, sessionToken)) return;
  const tries = (photoRetryCount.get(pid) || 0) + 1;
  photoRetryCount.set(pid, tries);
  if (tries > PHOTO_RETRY_LIMIT) { showImgFail(img, pid); return; }
  clearPhotoRetryTimer(img);
  img._photoRetryTimer = setTimeout(() => {
    img._photoRetryTimer = 0;
    if (!isCurrentPhotoImg(img, pid, sessionToken)) return;
    loadPhotoIntoElement(img).catch(() => {});
  }, tries * PHOTO_RETRY_DELAY_MS);
}
function applyImgSrc(img, url) {
  const wrap = img.closest(".photo-image-wrap");
  const pid = img.dataset.photoSrc;
  const sessionToken = token;
  wrap?.querySelector(".photo-fail")?.classList.add("hidden");
  clearPhotoRetryTimer(img);
  if (img.getAttribute("src") === url && img.complete && img.naturalWidth > 0) {
    img.onload = null; img.onerror = null;
    photoRetryCount.set(pid, 0);
    img.classList.add("loaded"); wrap?.classList.add("loaded");
    return;
  }
  img.onload = () => {
    if (!isCurrentPhotoImg(img, pid, sessionToken) || img.getAttribute("src") !== url) return;
    photoRetryCount.set(pid, 0); // 只有图片真正解码成功才算恢复，避免「换 URL 成功但图片仍失败」时无限重试
    img.classList.add("loaded"); wrap?.classList.add("loaded");
  };
  img.onerror = () => {
    if (!isCurrentPhotoImg(img, pid, sessionToken) || img.getAttribute("src") !== url) return;
    img.onload = null; img.onerror = null;
    photoUrls.delete(pid); // 签名 URL 过期 / 图片请求失败：丢掉旧 URL，下次重新向 /api/media 取签名
    schedulePhotoRetry(img, pid, sessionToken);
  };
  img.src = url;
}
async function loadPhotoIntoElement(img) {
  const pid = img?.dataset?.photoSrc;
  if (!pid || !document.contains(img)) return;
  clearPhotoRetryTimer(img);
  const sessionToken = token;
  const epoch = viewEpoch;
  const seq = (img._photoLoadSeq || 0) + 1; // 同一 img 并发/迟到的旧请求不覆盖新结果
  img._photoLoadSeq = seq;
  try {
    const url = await fetchPhotoUrl(pid);
    if (seq !== img._photoLoadSeq || epoch !== viewEpoch || !isCurrentPhotoImg(img, pid, sessionToken)) return;
    applyImgSrc(img, url);
  } catch (err) {
    if (seq !== img._photoLoadSeq || epoch !== viewEpoch) return;
    if (err?.status === 401) { if (sessionToken === token) onAuthLost(sessionToken); return; }
    if (!isCurrentPhotoImg(img, pid, sessionToken)) return;
    schedulePhotoRetry(img, pid, sessionToken);
  }
}
function showImgFail(img, pid) {
  if (!document.contains(img) || img.dataset.photoSrc !== pid) return;
  clearPhotoRetryTimer(img);
  img.onload = null; img.onerror = null;
  const wrap = img.closest(".photo-image-wrap");
  const fail = wrap?.querySelector(".photo-fail");
  if (fail) fail.classList.remove("hidden");
}
function retryFailedPhoto(failEl) {
  const wrap = failEl?.closest(".photo-image-wrap"), img = wrap?.querySelector("img[data-photo-src]");
  if (!img) return;
  const pid = img.dataset.photoSrc;
  clearPhotoRetryTimer(img);
  photoUrls.delete(pid); photoRetryCount.set(pid, 0); failEl.classList.add("hidden");
  loadPhotoIntoElement(img).catch(() => {});
}

function populatePhotoDaySelect(select, selectedDate = "") {
  const trip = state.trip;
  const days = trip.days || [];
  const dates = listTripDates(trip);
  const dayByDate = new Map(days.map((d) => [d.date, d]));
  select.innerHTML = `<option value="">不指定日期</option>` + dates.map((date) => {
    const day = dayByDate.get(date);
    const label = day ? `${dateShort(date)} ${weekdayOf(date)} · ${day.city}｜${day.title}` : `${dateShort(date)} ${weekdayOf(date)} · 空白日`;
    return `<option value="${esc(date)}">${esc(label)}</option>`;
  }).join("");
  select.value = dates.includes(selectedDate) ? selectedDate : "";
}

function syncUploadSubmitState() {
  const btn = $("#uploadSubmitBtn");
  if (!btn) return;
  btn.disabled = uploadBusy || selectedFiles.length === 0;
  if (!uploadBusy && selectedFiles.length === 0) btn.textContent = "上传并放进相册";
}

function openPhotoUpload(trigger = null, opts = {}) {
  if (!state) return;
  if (isArchived()) { notify("这趟旅行已归档，恢复后才能上传照片。", "error"); return; }
  if (uploadBusy) { notify("上一批照片还在上传中，请稍等它传完再开新的", "error"); return; }
  selectedPhotosForRetry = null;
  clearPhotoPick();
  $("#photoUploadForm").reset();
  const trip = state.trip;
  const today = todayYmd();
  const dates = listTripDates(trip);
  let defaultDate = "";
  if (opts && typeof opts.date === "string") defaultDate = (opts.date === "" || dates.includes(opts.date)) ? opts.date : "";
  else if (dates.includes(today)) defaultDate = today; // 进行中默认今天；行前/结束后默认「不指定日期」
  populatePhotoDaySelect($("#photoDay"), defaultDate);
  const day = (trip.days || []).find((d) => d.date === defaultDate);
  $("#photoLocation").value = day?.city || "";
  $("#photoCaption").value = "";
  $("#uploadProgress").classList.add("hidden");
  $("#progressBar").style.width = "0%";
  syncUploadSubmitState();
  openDialog("photoUploadDialog", trigger);
  markClean("photoUploadDialog");
}

function clearPhotoPick() {
  for (const u of pickUrls) { try { URL.revokeObjectURL(u); } catch (_) {} }
  pickUrls = []; selectedFiles = [];
  renderPickList();
  syncUploadSubmitState();
}
function renderPickList(failedNames = new Set()) {
  for (const u of pickUrls) { try { URL.revokeObjectURL(u); } catch (_) {} }
  pickUrls = [];
  const list = $("#photoPickList");
  if (!list) return;
  if (!selectedFiles.length) { list.innerHTML = ""; list.classList.add("hidden"); return; }
  list.innerHTML = selectedFiles.map((f, i) => {
    const url = URL.createObjectURL(f); pickUrls.push(url);
    const bad = failedNames.has(f.name) ? " photo-pick-failed" : "";
    return `<div class="photo-pick${bad}" title="${esc(f.name)}${bad ? "（上传未成功）" : ""}"><img src="${url}" alt="待上传预览 ${i + 1}"><span>${i + 1}</span><button type="button" class="photo-pick-remove" data-remove-file="${i}" aria-label="移除第 ${i + 1} 张">×</button></div>`;
  }).join("");
  list.classList.remove("hidden");
}
function pickFiles(fileList) {
  const all = Array.from(fileList || []);
  const skipped = [];
  const supported = all.filter((f) => {
    const okType = ["image/jpeg", "image/png", "image/webp"].includes(f.type) || /\.(jpe?g|png|webp)$/i.test(f.name);
    if (!okType) skipped.push(f.name);
    return okType;
  });
  if (!supported.length) { notify("请选择 JPG / PNG / WebP 格式的照片（HEIC 请先在相册导出为 JPG）", "error", "photoUploadDialog"); return; }
  const combined = [...selectedFiles, ...supported];
  const tooMany = combined.length > MAX_FILES_PER_BATCH;
  selectedFiles = combined.slice(0, MAX_FILES_PER_BATCH);
  renderPickList();
  syncUploadSubmitState();
  markDirty({ target: $("#photoInput") });
  if (skipped.length) notify(`已忽略 ${skipped.length} 个非 JPG/PNG/WebP 文件${skipped[0] ? "（如 " + skipped[0] + "）" : ""}`, "error", "photoUploadDialog");
  else if (tooMany) notify(`每批最多上传 ${MAX_FILES_PER_BATCH} 张，多出的部分未加入`, "error", "photoUploadDialog");
  else notify(`已选好 ${selectedFiles.length} 张`, "success");
}

/** 压缩为 JPEG：通过 <img> 解码（浏览器默认按 EXIF 方向绘制）后按比例画进 1600px canvas，兼容 Safari/微信 WebView。 */
async function compressImage(file, maxDim = 1600, quality = 0.8) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      try {
        const sw = img.naturalWidth || img.width, sh = img.naturalHeight || img.height;
        if (!sw || !sh) throw new Error("图片尺寸无效");
        const ratio = Math.min(1, maxDim / Math.max(sw, sh));
        const w = Math.max(1, Math.round(sw * ratio)), h = Math.max(1, Math.round(sh * ratio));
        const canvas = document.createElement("canvas"); canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("当前浏览器不支持图片压缩");
        ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        canvas.toBlob((blob) => {
          URL.revokeObjectURL(url);
          if (!blob || blob.size < 24) return reject(new Error("照片压缩失败"));
          resolve({ blob, width: w, height: h, bytes: blob.size });
        }, "image/jpeg", quality);
      } catch (err) { URL.revokeObjectURL(url); reject(err instanceof Error ? err : new Error("照片处理失败")); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("当前浏览器无法解码这张照片（HEIC 请先导出为 JPG）")); };
    img.src = url;
  });
}

async function submitPhotoUpload(e) {
  e.preventDefault();
  if (uploadBusy) { notify("照片正在上传中，请稍等", "error", "photoUploadDialog"); return; }
  if (!selectedFiles.length) { notify("请先选择至少一张照片", "error", "photoUploadDialog"); return; }
  if (!state) return;
  if (isArchived()) { notify("这趟旅行已归档，恢复后才能上传照片。", "error", "photoUploadDialog"); return; }
  const tripId = activeTripId, epoch = viewEpoch, reqToken = token;
  const session = dialogSession.get("photoUploadDialog");
  const date = $("#photoDay").value;
  if (date && !listTripDates(state.trip).includes(date)) { notify("所选归日已不在旅行里，请重新选择", "error", "photoUploadDialog"); populatePhotoDaySelect($("#photoDay"), ""); return; }
  // 进函数、任何 await 之前就取得本次上传的独占锁与控制权；每次调用只认自己的 controller。
  const controller = new AbortController();
  uploadBusy = true;
  uploadAbort = controller;
  $("#uploadSubmitBtn").disabled = true;
  try {
    const memberId = await ensureMember();
    if (!memberId) return; // 未选身份：不上传、保留已选文件与表单
    if (epoch !== viewEpoch || activeTripId !== tripId || reqToken !== token) return;
    if (!isCurrentDialogSession("photoUploadDialog", session)) return;
    const batch = selectedFiles.slice(); // 快照本批，绝不因外部数组变化造成负数计数
    const meta = { date, uploadedBy: memberId, location: $("#photoLocation").value.trim(), caption: $("#photoCaption").value.trim() };
    const progress = $("#uploadProgress"); progress.classList.remove("hidden");
    const progressBar = $("#progressBar"), progressText = $("#progressText");
    let uploadedCount = 0;
    const failed = []; // {file, reason}
    const completedFiles = [];
    for (let i = 0; i < batch.length; i += 1) {
      if (controller.signal.aborted) { failed.push({ file: batch[i], reason: "已取消剩余上传" }); for (let j = i + 1; j < batch.length; j += 1) failed.push({ file: batch[j], reason: "未上传" }); break; }
      const file = batch[i];
      progressText.textContent = `正在处理第 ${i + 1} / ${batch.length} 张：${file.name}`;
      progressBar.style.width = `${Math.round((uploadedCount / batch.length) * 100)}%`;
      let compressed;
      try { compressed = await compressImage(file); }
      catch (err) { failed.push({ file, reason: err.message || "图片压缩失败" }); continue; } // 单张坏图不连累后面的好图

      // 409 自动重试：最多 4 次，拉最新 rev 后用同一压缩结果重试（字节不重压缩）。
      let attempt = 0, done = false, lastError = null;
      while (attempt < 4 && !done && !controller.signal.aborted) {
        attempt += 1;
        progressText.textContent = `正在上传第 ${i + 1} / ${batch.length} 张${attempt > 1 ? `（重试 ${attempt - 1}）` : ""}，请别关闭…`;
        progressBar.style.width = `${Math.round(((uploadedCount + 0.2) / batch.length) * 100)}%`;
        try {
          const { data, reqToken: returned } = await api.uploadPhoto(tripId, currentRev, compressed.blob, { ...meta, width: compressed.width, height: compressed.height }, controller.signal);
          if (epoch !== viewEpoch || activeTripId !== tripId || returned !== token) { lastError = { code: "ABORTED", message: "会话已更新" }; break; }
          applyState(data, { silent: true, forTripId: tripId });
          setSync("synced");
          uploadedCount += 1; done = true; completedFiles.push(file);
        } catch (err) {
          if (err.code === "ABORTED") { lastError = err; break; }
          if (err.status === 401) { onAuthLost(reqToken); return; }
          lastError = err;
          if (err.status === 409) {
            await refreshAfterConflict();
            if (epoch !== viewEpoch || activeTripId !== tripId) { lastError = { code: "ABORTED" }; break; }
            await new Promise((r) => setTimeout(r, 450 * attempt));
            continue;
          }
          break; // 非 409 的明确业务/网络错误，该张记失败并继续下一张
        }
      }
      if (!done) failed.push({ file, reason: lastError?.code === "ABORTED" ? "已取消" : (lastError?.message || "上传失败") });
    }
    if (epoch !== viewEpoch || activeTripId !== tripId) return; // 切走 trip 后不再动新页面的上传 UI

    progressBar.style.width = uploadedCount ? "100%" : "0%";
    // 保留未完成文件队列供一键重试（不丢选图）。
    const remainingSet = new Set(failed.map((x) => x.file));
    selectedFiles = batch.filter((f) => remainingSet.has(f));
    renderPickList(new Set(failed.map((x) => x.file.name)));

    if (!failed.length) {
      progressText.textContent = `已收好全部 ${uploadedCount} 张照片`;
      selectedFiles = [];
      renderPickList();
      markClean("photoUploadDialog");
      // 立即同步关窗：不用无会话绑定的 setTimeout，杜绝误关新上传或重复提交。
      closeDialog("photoUploadDialog", { force: true });
      restoreFocusSoon();
      notify(`已把 ${uploadedCount} 张照片放进共享相册`);
    } else {
      progressText.textContent = `已上传 ${uploadedCount} 张，${failed.length} 张待重试`;
      $("#uploadSubmitBtn").textContent = `重试剩余 ${selectedFiles.length} 张`;
      const firstReason = failed[0].reason || "未成功";
      notify(`已上传 ${uploadedCount} 张；剩余 ${failed.length} 张未成功（${firstReason}）。文件已为你保留，可直接点下方「重试剩余」按钮，不用关掉重选。`, "error", "photoUploadDialog");
    }
  } finally {
    if (uploadAbort === controller) {
      uploadBusy = false;
      uploadAbort = null;
      if (epoch === viewEpoch) {
        syncUploadSubmitState();
        syncModalLockClass();
      }
    }
  }
}

async function openPhotoView(id, trigger = null) {
  const photo = state?.trip?.photos?.find((p) => p.id === id);
  if (!photo) return;
  editingPhotoId = id;
  dialogBases.set("photoViewDialog", photoMetaSnapshot(photo)); conflictOverrides.delete("photoViewDialog"); hideDialogConflict("photoViewDialog");
  const ro = isArchived();
  const session = openDialog("photoViewDialog", trigger);
  const sessionToken = token, epoch = viewEpoch, tripId = activeTripId;
  const img = $("#photoViewImg"); img.removeAttribute("src"); img.classList.add("loading-placeholder");
  populatePhotoDaySelect($("#photoMetaDay"), photoDateOf(photo));
  $("#photoMetaLocation").value = photo.location || ""; $("#photoMetaCaption").value = photo.caption || "";
  $("#photoMetaDay").disabled = ro; $("#photoMetaLocation").disabled = ro; $("#photoMetaCaption").disabled = ro;
  $("#photoMetaSaveBtn").disabled = ro;
  $("#deletePhotoBtn").classList.toggle("hidden", ro);
  markClean("photoViewDialog");
  try {
    const url = await fetchPhotoUrl(id);
    // 只有仍是「同一弹窗会话 + 同一照片 id + 同一 trip」才赋值 src，杜绝 A 的慢图覆盖 B。
    if (sessionToken !== token || epoch !== viewEpoch || tripId !== activeTripId || !isCurrentDialogSession("photoViewDialog", session, id)) return;
    img.src = url; img.classList.remove("loading-placeholder");
  } catch (err) {
    if (sessionToken !== token || epoch !== viewEpoch) return; // 旧会话的迟到失败不影响新会话
    if (err?.status === 401) { onAuthLost(sessionToken); return; }
    if (isCurrentDialogSession("photoViewDialog", session, id)) notify(err.message || "照片加载失败，请稍后再试", "error", "photoViewDialog");
  }
}
async function submitPhotoMeta(e) {
  e.preventDefault();
  if (!editingPhotoId || !state) return;
  if (isArchived()) { notify("这趟旅行已归档，恢复后才能修改照片备注。", "error", "photoViewDialog"); return; }
  if (dialogHasConflict("photoViewDialog")) {
    refreshDialogConflict("photoViewDialog");
    notify("这张照片的备注刚被另一位成员修改，请先选择如何处理。", "error", "photoViewDialog");
    return;
  }
  const targetId = editingPhotoId, session = dialogSession.get("photoViewDialog");
  const date = $("#photoMetaDay").value;
  if (date && !listTripDates(state.trip).includes(date)) { notify("请选择这趟旅行范围内的有效日期。", "error", "photoViewDialog"); return; }
  const result = await mutate("savePhotoMeta", { id: targetId, date, location: $("#photoMetaLocation").value.trim(), caption: $("#photoMetaCaption").value.trim() }, "这张照片的备注已更新", "photoViewDialog");
  if (result && isCurrentDialogSession("photoViewDialog", session, targetId)) { markClean("photoViewDialog"); closeDialog("photoViewDialog", { force: true }); restoreFocusSoon(); }
}
async function deleteCurrentPhoto() {
  if (!editingPhotoId || isMutating || !state) return;
  if (isArchived()) { notify("这趟旅行已归档，恢复后才能删除照片。", "error"); return; }
  const targetId = editingPhotoId, session = dialogSession.get("photoViewDialog");
  const photo = state.trip.photos.find((p) => p.id === targetId);
  if (!photo) { closeDialog("photoViewDialog", { force: true }); return; }
  const ok = await askConfirm("删除这张照片？", `照片${photo.caption ? `「${photo.caption}」` : ""}会从共享相册移除并删除云端文件，无法恢复。`, "确认删除");
  if (!ok || !isCurrentDialogSession("photoViewDialog", session, targetId)) return;
  const epoch = viewEpoch, tripId = activeTripId, reqToken = token;
  isMutating = true; setSync("syncing");
  try {
    const { data, reqToken: returned } = await api.deletePhoto(tripId, currentRev, targetId);
    if (epoch !== viewEpoch || tripId !== activeTripId || returned !== token) return;
    photoUrls.delete(targetId); photoRenderSignature = "";
    applyState(data, { silent: true, forTripId: tripId }); setSync("synced");
    notify("照片已删除");
    if (isCurrentDialogSession("photoViewDialog", session, targetId)) { markClean("photoViewDialog"); closeDialog("photoViewDialog", { force: true }); restoreFocusSoon(); }
  } catch (err) {
    if (epoch !== viewEpoch) return;
    if (err.status === 401) { onAuthLost(reqToken); return; }
    if (err.status === 409) await refreshAfterConflict();
    if (err.status !== 409) setSync("error");
    notify(err.message || "删除失败，请重试", "error", "photoViewDialog");
  } finally { if (epoch === viewEpoch) isMutating = false; }
}

/* ---------------- 分享与轮换（新前端轮换 space 级 token，成功后重新 boot 总站） ---------------- */
function inviteLink() {
  const base = new URL("./", location.href);
  return base.origin + base.pathname + "#k=" + encodeURIComponent(token);
}
function openShare(trigger = null) {
  $("#shareLinkInput").value = inviteLink();
  $("#shareLinkInput").type = "password";
  $("#shareStatus").textContent = "对方用手机或电脑打开同一个链接，就能看到同一座旅行总站和全部旅行。建议复制链接发送，不要截图含完整链接的画面。";
  $("#nativeShareBtn").style.display = navigator.share ? "" : "none";
  const toggle = $("#toggleShareVis"); if (toggle) toggle.textContent = "显示";
  openDialog("shareDialog", trigger);
}
async function copyShare() {
  const text = inviteLink(), input = $("#shareLinkInput");
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch (_) {}
  if (!ok) {
    try {
      input.type = "text"; input.focus(); input.select();
      ok = document.execCommand("copy") === true;
      input.type = "password";
    } catch (_) { ok = false; }
  }
  if (ok) {
    notify("已复制。把它私聊发给对方，就能一起看全部旅行了。", "success", "shareDialog");
    $("#copyShareBtn").textContent = "已复制 ✓";
    setTimeout(() => { $("#copyShareBtn").textContent = "复制链接"; }, 1800);
  } else {
    input.type = "text"; input.focus(); input.select();
    notify("浏览器拦截了自动复制，请长按或按 Ctrl+C 手动复制上方选中的链接", "error", "shareDialog");
  }
}
async function nativeShare() {
  try { await navigator.share({ title: "我的旅行 · 私人旅行手记", text: "一起看我们的旅行总站、行程、账本和相册：", url: inviteLink() }); }
  catch (err) { if (err?.name !== "AbortError") notify("系统分享没有完成，请改用「复制链接」", "error", "shareDialog"); }
}
async function rotateLink() {
  if (isMutating) return;
  const ok = await askConfirm("重新生成私人链接？", "旧链接会立刻失效，对方需要打开你发的新链接。总站里的全部旅行、行程、账本和照片都不会丢。", "生成新链接");
  if (!ok || isMutating) return;
  isMutating = true; setSync("syncing");
  const oldToken = token;
  const baseRev = space && typeof space.rev === "number" ? space.rev : undefined;
  try {
    const { data, reqToken } = await api.rotateToken(baseRev);
    if (reqToken !== oldToken || reqToken !== token) return;
    const newToken = typeof data?.token === "string" ? data.token : "";
    if (!newToken) throw new Error("服务没有返回新的邀请链接");
    token = newToken;
    space = space ? { ...space, rev: typeof data.rev === "number" ? data.rev : space.rev } : space; // 仅作参考，绝不把返回 rev 当作 trip rev
    clearLocalTokenIfMatches(oldToken);
    persistToken(token);
    photoUrls.clear();
    drafts.clear();
    closeAllDialogsForce();
    isMutating = false;
    replaceHash(HOME_HASH);
    await boot({ force: true });
    notify("新链接已生成，旧链接已失效。请把新链接私聊发给对方。");
  } catch (err) {
    if (err.status === 401) { onAuthLost(oldToken); return; }
    notify(err.message || "生成失败，请重试", "error", "shareDialog");
    setSync("error");
  } finally { isMutating = false; }
}

/* ---------------- 新建旅行 ---------------- */
function summaryFromTrip(id, trip, rev) {
  const stats = tripStats(trip);
  return {
    id, title: trip.title || "未命名旅行", subtitle: trip.subtitle || "", destination: trip.destination || "",
    startDate: trip.startDate || "", endDate: trip.endDate || "", status: trip.status || "active", archivedAt: trip.archivedAt || null,
    flights: Array.isArray(trip.flights) ? trip.flights : [], stays: Array.isArray(trip.stays) ? trip.stays : [], stats,
    rev: typeof rev === "number" ? rev : (typeof trip.rev === "number" ? trip.rev : 0),
    updatedAt: trip.updatedAt || "", createdAt: trip.createdAt || "",
  };
}
function updateNewTripHint() {
  const hint = $("#newTripHint");
  if (!hint) return;
  const start = $("#newTripStart")?.value || "", end = $("#newTripEnd")?.value || "";
  if (!isValidYmd(start) || !isValidYmd(end)) { hint.textContent = "最多 120 天。创建后只属于你们两个人，随时可以归档或恢复。"; return; }
  if (start > end) { hint.textContent = "返程日期不能早于出发日期。"; return; }
  const span = (daysBetween(start, end) ?? 0) + 1;
  if (span > 120) { hint.textContent = `共 ${span} 天，超过了一趟旅行最多 120 天的上限，请缩短日期范围。`; return; }
  hint.textContent = `共 ${span} 天 · ${span - 1} 晚。创建后只属于你们两个人，随时可以归档或恢复。`;
}
function openNewTripDialog(trigger = null) {
  if (creatingTrip) return;
  const form = $("#newTripForm");
  if (!form) return;
  form.reset();
  clearAlert("newTripDialog");
  const today = todayYmd();
  const start = addDaysYmd(isValidYmd(today) ? today : "2027-01-01", 1);
  $("#newTripStart").value = start;
  $("#newTripEnd").value = addDaysYmd(start, 3);
  $("#newTripEnd").min = start;
  updateNewTripHint();
  openDialog("newTripDialog", trigger);
  markClean("newTripDialog");
  setTimeout(() => focusQuietly($("#newTripTitle")), 40);
}
async function submitNewTrip(e) {
  e.preventDefault();
  if (creatingTrip) return;
  const session = dialogSession.get("newTripDialog");
  const title = $("#newTripTitle").value.trim(), destination = $("#newTripDestination").value.trim();
  const startDate = $("#newTripStart").value, endDate = $("#newTripEnd").value;
  if (!title) { notify("给这趟旅行起个名字吧。", "error", "newTripDialog"); return; }
  if (!destination) { notify("写一下目的地，方便在总站一眼认出来。", "error", "newTripDialog"); return; }
  if (Array.from(title).length > 30 || Array.from(destination).length > 30) { notify("旅行名称和目的地最多 30 个字。", "error", "newTripDialog"); return; }
  if (!isValidYmd(startDate) || !isValidYmd(endDate)) { notify("请选择有效的出发和返程日期。", "error", "newTripDialog"); return; }
  if (startDate > endDate) { notify("返程日期不能早于出发日期。", "error", "newTripDialog"); return; }
  const span = (daysBetween(startDate, endDate) ?? 0) + 1;
  if (span > 120) { notify("一趟旅行最多 120 天，请缩短日期范围。", "error", "newTripDialog"); return; }
  const reqToken = token;
  const btn = $("#newTripSubmit"); const oldText = btn.textContent;
  creatingTrip = true; btn.disabled = true; btn.textContent = "正在放进总站…";
  try {
    const { data, reqToken: returned } = await api.createTrip({ title, destination, startDate, endDate });
    if (returned !== token || reqToken !== token) return;
    const trip = data?.trip, newId = trip?.id;
    if (!trip || !newId) { notify("服务返回了非预期的数据，请稍后重试。", "error", "newTripDialog"); return; }
    if (!isCurrentDialogSession("newTripDialog", session)) return;
    markClean("newTripDialog"); closeDialog("newTripDialog", { force: true });
    const summary = summaryFromTrip(newId, trip, data.rev);
    tripList = [summary, ...tripList.filter((t) => t.id !== newId)];
    tripListSignature = JSON.stringify([tripList, space?.id, space?.rev]);
    homeNotice = "";
    const hash = tripHash(newId, "overview");
    notify("新旅行已经放进总站");
    if (location.hash === hash) await applyHashRoute(); else location.hash = hash; // 走 hashchange → loadTrip 重新 GET state
  } catch (err) {
    if (err.status === 401) { onAuthLost(reqToken); return; }
    notify(err.message || "创建失败，请稍后重试", "error", "newTripDialog");
  } finally {
    creatingTrip = false;
    btn.disabled = false; btn.textContent = oldText;
  }
}

/* ---------------- 归档 / 恢复（总站摘要用摘要 rev，子行程用 currentRev） ---------------- */
async function archiveFromHome(tripId, archived) {
  if (isMutating) return;
  const idx = tripList.findIndex((t) => t.id === tripId);
  const summary = idx >= 0 ? tripList[idx] : null;
  if (!summary) return;
  const title = summary.title || "这趟旅行";
  const ok = await askConfirm(archived ? "归档这趟旅行？" : "恢复这趟旅行？",
    archived ? `「${title}」会移到「已归档」，默认收起并只读；照片和小记不会丢，随时可以恢复。` : `「${title}」会回到总站，恢复可编辑。`,
    archived ? "归档" : "恢复");
  if (!ok || isMutating) return;
  const reqToken = token, epoch = viewEpoch;
  isMutating = true; setSync("syncing");
  try {
    const { data, reqToken: returned } = await api.archiveTrip(tripId, Number(summary.rev) || 0, archived);
    if (returned !== token || reqToken !== token || epoch !== viewEpoch) return;
    if (data?.trip) {
      const next = summaryFromTrip(tripId, data.trip, data.rev);
      tripList = tripList.map((t) => (t.id === tripId ? { ...t, ...next } : t));
      tripListSignature = JSON.stringify([tripList, space?.id, space?.rev]);
    }
    setSync("synced");
    if (route.name === "home") { renderHome(); notify(archived ? "已归档，可在「已归档的旅行」里恢复。" : "已恢复，这趟旅行又回到总站了。"); }
  } catch (err) {
    if (epoch !== viewEpoch) return;
    if (err.status === 401) { onAuthLost(reqToken); return; }
    if (err.status === 409) {
      try { const { data: fresh, reqToken: rt } = await api.listTrips(); if (rt === token) { applyTripList(fresh); if (route.name === "home") renderHome(); } } catch (_) {}
      notify("内容刚被更新，已载入最新列表，请再试一次。", "error");
      return;
    }
    setSync("error");
    notify(err.message || "操作失败，请重试", "error");
  } finally { if (epoch === viewEpoch) isMutating = false; }
}
async function toggleArchiveCurrent(archived) {
  if (!state || isMutating || !activeTripId) return;
  const tripId = activeTripId, epoch = viewEpoch, reqToken = token;
  const title = state.trip.title || "这趟旅行";
  const ok = await askConfirm(archived ? "归档这趟旅行？" : "恢复这趟旅行？",
    archived ? `「${title}」会移到「已归档」，默认收起并只读；照片和小记不会丢，随时可以恢复。` : `「${title}」会回到总站，恢复可编辑。`,
    archived ? "归档" : "恢复");
  if (!ok || epoch !== viewEpoch || tripId !== activeTripId) return;
  if (isMutating) { notify("正在保存上一条，请稍等一秒", "error"); return; }
  isMutating = true; setSync("syncing");
  try {
    const { data, reqToken: returned } = await api.archiveTrip(tripId, currentRev, archived);
    if (epoch !== viewEpoch || tripId !== activeTripId || returned !== token || reqToken !== token) return;
    applyState(data, { silent: true, forTripId: tripId });
    setSync("synced");
    notify(archived ? "这趟旅行已归档，恢复前保持只读。" : "这趟旅行已恢复，可以继续记录和编辑了。");
    renderTripRoute();
  } catch (err) {
    if (epoch !== viewEpoch) return;
    if (err.status === 401) { onAuthLost(reqToken); return; }
    if (err.status === 409) { await refreshAfterConflict(); notify("内容刚被更新，已载入最新版本，请再试一次。", "error"); return; }
    setSync("error");
    notify(err.message || "操作失败，请重试", "error");
  } finally { if (epoch === viewEpoch) isMutating = false; }
}

/* ---------------- 确认弹窗（close 兜底防悬挂） ---------------- */
function askConfirm(title, text, okText = "确认") {
  if (confirmResolver) { const r = confirmResolver; confirmResolver = null; r(false); }
  $("#confirmTitle").textContent = title; $("#confirmText").textContent = text; $("#confirmOk").textContent = okText;
  const d = $("#confirmDialog");
  if (!d.open) { d.showModal(); lockBody(); }
  return new Promise((resolve) => { confirmResolver = resolve; });
}
function resolveConfirm(value) {
  const d = $("#confirmDialog");
  if (d.open) d.close();
  syncModalLockClass();
  if (confirmResolver) { const r = confirmResolver; confirmResolver = null; r(value); }
}

/* ---------------- 事件绑定（只绑定一次；列表重绘走委托） ---------------- */
function bindEvents() {
  window.addEventListener("hashchange", () => {
    if (/^#(?:k|invite)=/.test(location.hash)) { boot({ force: true }); return; }
    if (!token) return;
    void applyHashRoute();
  });
  // 多标签页 token 变化：仅当确实变了才重启会话，绝不把新 token 抹掉。
  window.addEventListener("storage", (e) => {
    if (e.key !== TOKEN_KEY) return;
    if (e.newValue && e.newValue !== token) { persistToken(e.newValue); boot({ force: true }); }
  });
  // 主屏幕 Web App 首次打开 / 失效后重新关联：从粘贴的完整邀请链接提取 token，只落本机存储与 Authorization 头。
  const gateImportForm = $("#gateImportForm");
  if (gateImportForm) {
    const gateInviteInput = $("#gateInviteInput");
    gateImportForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const nextToken = extractInviteToken(gateInviteInput?.value || "");
      if (!nextToken) {
        setGateImport(true, "没有识别到有效邀请。请复制完整的邀请链接（包含 #k= 或 #invite= 的部分）再粘贴一次。");
        focusQuietly(gateInviteInput);
        return;
      }
      if (gateInviteInput) gateInviteInput.value = "";
      setGateImport(false);
      token = nextToken;
      persistToken(token);
      replaceHash(HOME_HASH);
      boot();
    });
    gateInviteInput?.addEventListener("input", () => {
      if (gateInviteInput.getAttribute("aria-invalid") === "true") setGateImport(true, "");
    });
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden && token && !syncInFlight) { clearTimeout(syncTimer); void poll(); } });
  window.addEventListener("online", () => { if (token && !syncInFlight) { clearTimeout(syncTimer); void poll(); } });
  window.addEventListener("offline", () => setSync("offline"));

  // 弹窗取消（Esc）：脏检查与上传中拦截。
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      const open = $$("dialog[open]").pop();
      if (open?.id === "confirmDialog") { e.preventDefault(); resolveConfirm(false); return; }
      if (open) {
        e.preventDefault();
        if (open.id === "photoUploadDialog" && uploadBusy) { notify("照片正在上传，请等这批传完再关闭", "error", "photoUploadDialog"); return; }
        closeDialog(open.id);
      }
    }
  });
  // Backdrop：必须 pointerdown 和 pointerup 都落在 dialog 空白背景上，避免拖选文字误关。
  const bgDown = new WeakMap();
  document.addEventListener("pointerdown", (e) => {
    const d = e.target.closest?.("dialog.modal");
    if (d) bgDown.set(d, e.target === d);
  });
  document.addEventListener("click", (e) => {
    const d = e.target.closest?.("dialog.modal");
    if (d && e.target === d && bgDown.get(d) === true) {
      bgDown.set(d, false);
      if (d.id === "confirmDialog") { resolveConfirm(false); return; }
      if (d.id === "photoUploadDialog" && uploadBusy) return;
      closeDialog(d.id);
      return;
    }
    const conflictBtn = e.target.closest("[data-conflict-action]");
    if (conflictBtn?.dataset.conflictDialog) { void handleDialogConflictAction(conflictBtn.dataset.conflictDialog, conflictBtn.dataset.conflictAction); return; }
    const closeBtn = e.target.closest("[data-close]");
    if (closeBtn) {
      const id = closeBtn.dataset.close;
      if (id === "photoUploadDialog" && uploadBusy) { notify("照片正在上传，请等这批传完再关闭", "error", "photoUploadDialog"); return; }
      closeDialog(id);
    }
  });
  for (const dlg of $$("dialog.modal")) {
    dlg.addEventListener("input", markDirty);
    dlg.addEventListener("change", markDirty);
    dlg.addEventListener("close", () => {
      syncModalLockClass();
      dialogBases.delete(dlg.id); conflictOverrides.delete(dlg.id); hideDialogConflict(dlg.id);
      if (dlg.id === "dayDialog") { editingDayId = null; editingDaySchedule = []; markClean("dayDialog"); }
      if (dlg.id === "expenseDialog") { editingExpenseId = null; markClean("expenseDialog"); }
      if (dlg.id === "peopleDialog") markClean("peopleDialog");
      if (dlg.id === "newTripDialog") markClean("newTripDialog");
      if (dlg.id === "photoUploadDialog" && !uploadBusy) { clearPhotoPick(); $("#uploadSubmitBtn").textContent = "上传并放进相册"; }
      if (dlg.id === "photoViewDialog") { editingPhotoId = null; $("#photoViewImg").removeAttribute("src"); markClean("photoViewDialog"); }
      if (dlg.id === "memberDialog" && memberResolver) { const r = memberResolver; memberResolver = null; r(null); }
      if (dlg.id !== "confirmDialog" && dlg.id !== "memberDialog") restoreFocusSoon(); // 取消 / 关闭 / 保存后都尽量回到原来的那条入口
    });
  }

  // 表单提交
  $("#dayForm").addEventListener("submit", submitDay);
  $("#expenseForm").addEventListener("submit", submitExpense);
  $("#peopleForm").addEventListener("submit", submitPeople);
  $("#newTripForm").addEventListener("submit", submitNewTrip);
  $("#photoUploadForm").addEventListener("submit", submitPhotoUpload);
  $("#photoMetaForm").addEventListener("submit", submitPhotoMeta);
  $("#dayDate").addEventListener("change", onDayDateChange);
  $("#newTripStart").addEventListener("change", () => {
    const start = $("#newTripStart").value, end = $("#newTripEnd");
    if (isValidYmd(start)) end.min = start;
    if (isValidYmd(start) && (!end.value || end.value < start)) end.value = addDaysYmd(start, 3);
    updateNewTripHint();
  });
  $("#newTripEnd").addEventListener("change", updateNewTripHint);
  $("#newTripEnd").addEventListener("input", updateNewTripHint);

  // 分享
  $("#shareTop").addEventListener("click", (e) => openShare(e.currentTarget));
  $("#copyShareBtn").addEventListener("click", copyShare);
  $("#nativeShareBtn").addEventListener("click", nativeShare);
  $("#rotateBtn").addEventListener("click", rotateLink);
  $("#toggleShareVis").addEventListener("click", (e) => {
    const i = $("#shareLinkInput"); i.type = i.type === "password" ? "text" : "password";
    e.currentTarget.textContent = i.type === "password" ? "显示" : "隐藏";
  });

  // 总站
  $("#homeNewTripBtn").addEventListener("click", (e) => openNewTripDialog(e.currentTarget));
  $("#homeContent").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.dataset.action;
    if (action === "new-trip") openNewTripDialog(btn);
    else if (action === "archive-trip") archiveFromHome(btn.dataset.tripId, true);
    else if (action === "restore-trip") archiveFromHome(btn.dataset.tripId, false);
    else if (action === "dismiss-notice") { homeNotice = ""; renderHome(); }
  });

  // 子行程头部：切换器、成员、返回/归档
  $("#tripSwitcher").addEventListener("change", (e) => {
    const id = e.target.value;
    if (id && id !== activeTripId) location.hash = tripHash(id, "overview");
  });
  $("#memberSwitch").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-member-id]");
    if (!btn) return;
    const id = btn.dataset.memberId;
    if (validMemberId(id) !== id) return;
    setMember(id);
    renderMemberSwitch();
    const again = $(`#memberSwitch [data-member-id="${id}"]`);
    if (again) again.focus({ preventScroll: true });
  });
  $("#memberChoices").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-pick-member]");
    if (btn) resolveMemberPick(btn.dataset.pickMember);
  });
  $("#memberCancel").addEventListener("click", () => resolveMemberPick(null));
  $("#archivedBanner").addEventListener("click", (e) => {
    if (e.target.closest('[data-action="restore-trip"]')) toggleArchiveCurrent(false);
  });
  $("#tripState").addEventListener("click", (e) => {
    if (e.target.closest('[data-action="retry-trip"]')) {
      const r = parseRouteFromHash();
      if (r.name === "trip") loadTrip(r);
    }
  });
  $("#peopleEntryBtn").addEventListener("click", (e) => openPeopleModal(e.currentTarget));

  // FAB
  $("#fabAdd").addEventListener("click", (e) => {
    const tab = e.currentTarget.dataset.tab || "itinerary";
    if (!state) return;
    if (tab === "ledger") openExpenseModal(null, e.currentTarget);
    else if (tab === "photos") openPhotoUpload(e.currentTarget);
    else openDayModal(null, e.currentTarget);
  });

  // 行程
  $("#addDayBtn").addEventListener("click", (e) => openDayModal(null, e.currentTarget));
  $("#dayFilters").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-city]"); if (!btn) return;
    cityFilter = btn.dataset.city; renderDays();
  });
  $("#daysList").addEventListener("click", (e) => {
    const add = e.target.closest('[data-action="add-day"]');
    if (add) { openDayModal(null, add); return; }
    const btn = e.target.closest("[data-edit-day]");
    if (btn) openDayModal(btn.dataset.editDay, btn);
  });
  $("#deleteDayBtn").addEventListener("click", deleteCurrentDay);

  // 账本
  $("#addExpenseBtn").addEventListener("click", (e) => openExpenseModal(null, e.currentTarget));
  $("#ledgerContent").addEventListener("click", (e) => {
    if (e.target.closest('[data-action="add-expense"]')) { openExpenseModal(null, e.target.closest("button")); return; }
    const row = e.target.closest(".expense-row[data-edit-expense]"); if (row) openExpenseModal(row.dataset.editExpense, row);
  });
  $("#ledgerContent").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const row = e.target.closest?.(".expense-row[data-edit-expense]"); if (!row || e.target !== row) return;
    e.preventDefault(); openExpenseModal(row.dataset.editExpense, row);
  });
  // 筛选只更新列表子节点，不重绘 <select> 本身（保留键盘焦点）。
  $("#ledgerContent").addEventListener("change", (e) => {
    if (e.target.id === "catFilter") { ledgerFilters.category = e.target.value; renderExpenseListOnly(); }
    if (e.target.id === "payerFilter") { ledgerFilters.payer = e.target.value; renderExpenseListOnly(); }
  });
  $("#categoryPicker").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-cat]"); if (!btn) return;
    selectedCategory = btn.dataset.cat; renderExpenseCategories();
    markDirty({ target: btn });
  });
  $("#splitPicker").addEventListener("change", (e) => {
    const label = e.target.closest(".split-person"); if (label) label.classList.toggle("checked", e.target.checked);
    updateExpensePreview();
  });
  $("#expenseCurrency").addEventListener("change", () => {
    if (!state) return;
    const prevRate = $("#expenseRate").value;
    const prevCode = rateCacheLastCode || "MYR";
    rateCache[prevCode] = prevRate;
    const code = $("#expenseCurrency").value;
    rateCacheLastCode = code;
    if (code !== prevCode) $("#expenseRate").value = code === "CNY" ? "1" : (rateCache[code] || String(state.trip.rates?.[code] || ""));
    rateCache[code] = $("#expenseRate").value;
    syncRateLock(); updateExpensePreview();
  });
  $("#expenseRate").addEventListener("input", () => { rateCache[$("#expenseCurrency").value] = $("#expenseRate").value; });
  $("#expenseAmount").addEventListener("input", updateExpensePreview);
  $("#expenseRate").addEventListener("input", updateExpensePreview);
  $("#deleteExpenseBtn").addEventListener("click", () => { if (editingExpenseId) deleteExpenseById(editingExpenseId, $("#deleteExpenseBtn")); });

  // 相册
  $("#addPhotoBtn").addEventListener("click", (e) => openPhotoUpload(e.currentTarget));
  $("#photoContent").addEventListener("click", (e) => {
    const fail = e.target.closest(".photo-fail");
    if (fail) { e.preventDefault(); retryFailedPhoto(fail); return; }
    if (e.target.closest('[data-action="add-photo"]')) { openPhotoUpload(e.target.closest("button")); return; }
    const mode = e.target.closest("[data-photo-mode]"); if (mode) { photoGroupMode = mode.dataset.photoMode; renderPhotosIfNeeded(true); return; }
    const card = e.target.closest("[data-photo-id]"); if (card) openPhotoView(card.dataset.photoId, card);
  });
  $("#photoDrop").addEventListener("click", () => { if (!uploadBusy) $("#photoInput").click(); });
  $("#photoInput").addEventListener("change", (e) => { if (!uploadBusy) pickFiles(e.target.files); e.target.value = ""; });
  $("#photoDrop").addEventListener("dragover", (e) => { e.preventDefault(); $("#photoDrop").classList.add("drop-active"); });
  $("#photoDrop").addEventListener("dragleave", () => $("#photoDrop").classList.remove("drop-active"));
  $("#photoDrop").addEventListener("drop", (e) => { e.preventDefault(); $("#photoDrop").classList.remove("drop-active"); if (!uploadBusy) pickFiles(e.dataTransfer.files); });
  $("#photoPickList").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-remove-file]"); if (!btn || uploadBusy) return;
    selectedFiles.splice(Number(btn.dataset.removeFile), 1);
    renderPickList();
    syncUploadSubmitState();
  });
  $("#photoDay").addEventListener("change", () => {
    if (!state) return;
    const day = (state.trip.days || []).find((x) => x.date === $("#photoDay").value);
    if (day && day.city) $("#photoLocation").value = day.city;
  });
  $("#deletePhotoBtn").addEventListener("click", deleteCurrentPhoto);

  // 总览
  $("#overviewContent").addEventListener("click", (e) => {
    const fail = e.target.closest(".photo-fail");
    if (fail) { e.preventDefault(); retryFailedPhoto(fail); return; }
    const card = e.target.closest("[data-photo-id]");
    if (card) { openPhotoView(card.dataset.photoId, card); return; }
    const addExp = e.target.closest('[data-action="add-expense"]');
    if (addExp) { openExpenseModal(null, addExp); return; }
    const arch = e.target.closest('[data-action="archive-trip"]');
    if (arch) toggleArchiveCurrent(true);
  });

  // 每日安排（重绘后仍靠委托；输入/心境即时写草稿，不重绘整块）
  $("#dailyContent").addEventListener("click", (e) => {
    const conflictAction = e.target.closest("[data-daily-conflict]");
    if (conflictAction) { handleDailyConflictAction(conflictAction.dataset.dailyConflict); return; }
    const fail = e.target.closest(".photo-fail");
    if (fail) { e.preventDefault(); retryFailedPhoto(fail); return; }
    const card = e.target.closest("[data-photo-id]");
    if (card) { openPhotoView(card.dataset.photoId, card); return; }
    const action = e.target.closest("[data-checkin-action]");
    if (action) { handleCheckin(action.dataset.itemId, action.dataset.checkinAction); return; }
    const mood = e.target.closest("[data-mood]");
    if (mood) { onMoodPick(mood.dataset.mood); return; }
    if (e.target.closest("#dailySaveNote")) { saveDailyNote(); return; }
    const dailyAction = e.target.closest("[data-daily-action]");
    if (dailyAction) {
      const kind = dailyAction.dataset.dailyAction;
      if (kind === "add-expense") openExpenseModal(null, dailyAction, { date: route.date });
      else if (kind === "add-photo") openPhotoUpload(dailyAction, { date: route.date });
      else if (kind === "add-plan") openDayModal(null, dailyAction, { date: route.date });
    }
  });
  $("#dailyContent").addEventListener("input", (e) => {
    if (e.target.id === "dailyNote") onDailyNoteInput(e);
  });

  // 确认弹窗
  $("#confirmOk").addEventListener("click", () => resolveConfirm(true));
  $("#confirmCancel").addEventListener("click", () => resolveConfirm(false));
  $("#confirmDialog").addEventListener("cancel", (e) => { e.preventDefault(); resolveConfirm(false); });
  $("#confirmDialog").addEventListener("close", () => {
    if (confirmResolver) { const r = confirmResolver; confirmResolver = null; r(false); }
  });

  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", () => {
      // 手机键盘布局由 index.html <head> 的防抖 vv 监听 + CSS --vv-height 统一管理；
      // 这里只保留桌面端原有行为，避免两套监听互相写 inline maxHeight 导致弹窗来回伸缩。
      if (isMobileViewport()) return;
      const openForm = $("dialog[open] .modal-form");
      if (openForm) openForm.style.maxHeight = `${Math.max(260, window.visualViewport.height - 16)}px`;
    });
  }
}

/* ---------------- start ---------------- */
function isMobileLikeDevice() {
  return window.matchMedia("(max-width: 720px), (max-width: 960px) and (hover: none) and (pointer: coarse)").matches;
}
function hasUnsavedDailyDraft() {
  for (const draft of drafts.values()) if (draft?.dirty) return true;
  return false;
}
/** 手机端启用网络优先 Service Worker：每次打开/恢复时拿最新 HTML/JS/CSS，离线时回退到上一版缓存。桌面端不注册。 */
function setupServiceWorker() {
  if (!("serviceWorker" in navigator) || !isMobileLikeDevice()) return;
  const secure = location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1";
  if (!secure) return;
  window.addEventListener("load", () => {
    const hadController = !!navigator.serviceWorker.controller;
    let reloading = false;
    let reloadNoticeShown = false;
    const reloadWhenSafe = () => {
      if (reloading) return;
      // 新版已通过网络优先加载；邀请表单可见时不要刷新，避免打断用户刚在主屏幕粘贴邀请。
      if ($("#gateImportForm") && !$("#gateImportForm").classList.contains("hidden")) return;
      // 弹窗/上传/保存中不打断；正文里的小记没有 dialog，必须检查 drafts 的脏状态。
      if (document.hidden || document.querySelector("dialog[open]") || isMutating || uploadBusy) { setTimeout(reloadWhenSafe, 1500); return; }
      if (hasUnsavedDailyDraft()) {
        if (!reloadNoticeShown) { reloadNoticeShown = true; notify("手账新版本已准备好。保存或放弃当前小记修改后会自动刷新。"); }
        setTimeout(reloadWhenSafe, 1500);
        return;
      }
      reloading = true; location.reload();
    };
    navigator.serviceWorker.addEventListener("controllerchange", () => { if (hadController) reloadWhenSafe(); });
    navigator.serviceWorker.register(`./sw.js?v=${APP_BUILD}`, { scope: "./", updateViaCache: "none" }).then((reg) => {
      if (!reg || typeof reg.update !== "function") return; // e.g. service workers disabled by browser policy
      const check = () => { if (document.hidden) return; reg.update().catch(() => {}); };
      document.addEventListener("visibilitychange", () => { if (!document.hidden) check(); });
      window.addEventListener("pageshow", check);
      window.addEventListener("online", check);
      window.setInterval(check, 5 * 60 * 1000);
    }).catch(() => {});
  });
}
try { if (isMobileViewport() && "scrollRestoration" in history) history.scrollRestoration = "manual"; } catch (_) {}
setupServiceWorker();
bindEvents();
boot();
