import {
  CATEGORIES, CURRENCY_META, currencyOf, formatMoney, formatCny,
  computeLedger, validateExpenseInput, isValidCalendarDate, parseScheduleInput,
} from "./js/finance.js";
import {
  ROUTE, esc, icon, parseYmd, ymdOf, dateShort, weekdayOf,
  initials, getTheme, getLunar, prefersReducedMotion,
} from "./js/ui.js";
import { createApiClient } from "./js/api.js";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const API_BASE = (window.TRIP_CONFIG && window.TRIP_CONFIG.apiBase) || "";
const TOKEN_KEY = "my2027journal.token";
const MAX_FILES_PER_BATCH = 20;

const api = createApiClient({ baseUrl: API_BASE, getToken: () => token });

/* ---------------- 会话与状态（状态字段尽量单一职责） ---------------- */
/** 新标签页优先用 sessionStorage；浏览器重启/新会话则回退 localStorage，兑现「记住设备，免重发链接」。 */
function readStoredToken() {
  try { return sessionStorage.getItem(TOKEN_KEY) || localStorage.getItem(TOKEN_KEY) || ""; } catch (_) { return ""; }
}
let token = window.__BOOT_TOKEN__ || readStoredToken();
if (window.__BOOT_TOKEN__) { try { delete window.__BOOT_TOKEN__; } catch (_) {} }
let state = null;
let currentRev = 0;
let cityFilter = "全部";
let ledgerFilters = { category: "全部", payer: "全部" };
const scrollByTab = { itinerary: 0, ledger: 0, photos: 0 };
let activeTab = "itinerary";
let photoGroupMode = "day";
let selectedCategory = "餐饮";
let isMutating = false;
let syncTimer = null;
let syncInFlight = false;
let pollAbort = null;
let lastSyncNoticeAt = 0;

let bootSeq = 0;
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
let lastTrigger = null; // 记录触发弹窗的 DOM 目标，关闭后恢复焦点
let lastTriggerKey = null; // 触发入口的稳定标识（哪条账/哪一天/哪张照片），重绘后据此找回新节点
let restoreFocusTimer = null;

// 签名 URL 缓存：{ url, fetchedAt }；有效期按后端 600s 提前 120s 过期。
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
function prefersMotionSafeBehavior() { return prefersReducedMotion() ? "auto" : "smooth"; }

/**
 * 弹窗内的报错必须用内联提示：普通 fixed toast 在 <dialog> 的 top layer 下会被完全遮挡。
 * 无弹窗打开时走全局 toast，且全局 toast 自动避开底部导航安全区。
 */
function notify(message, type = "success", dialogId = null) {
  const activeDialog = dialogId ? document.getElementById(dialogId) : $$("dialog[open]").filter((d) => d.id !== "confirmDialog").pop();
  const mapped = activeDialog ? ({ dayDialog: "#dayAlert", expenseDialog: "#expenseAlert", peopleDialog: "#peopleAlert", shareDialog: "#shareAlert", photoUploadDialog: "#photoAlert", photoViewDialog: "#photoViewAlert" })[activeDialog.id] : null;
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
  const map = { dayDialog: "#dayAlert", expenseDialog: "#expenseAlert", peopleDialog: "#peopleAlert", shareDialog: "#shareAlert", photoUploadDialog: "#photoAlert", photoViewDialog: "#photoViewAlert" };
  const sel = map[dialogId];
  const el = sel ? $(sel) : null;
  if (el) { el.textContent = ""; el.classList.add("hidden"); el.classList.remove("alert-success"); el.setAttribute("role", "alert"); }
}

function setSync(mode, customText = "") {
  const pill = $("#syncPill"), text = $("#syncText");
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
    window.scrollTo({ top: y, left: 0, behavior: "instant" });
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
  if (!d.open) d.showModal();
  syncModalLockClass();
  return s;
}
function closeDialog(id, { force = false } = {}) {
  const d = document.getElementById(id);
  if (!d || !d.open) return true;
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
  for (const d of $$("dialog[open]")) { dialogSession.set(d.id, ++dialogSeq); d.close(); }
  syncModalLockClass();
}
function clearSensitiveCache() {
  photoUrls.clear();
  photoRetryCount.clear();
  for (const img of $$("#photoContent img[data-photo-src]")) clearPhotoRetryTimer(img);
  clearMediaQueue();
  clearPhotoPick();
  editingDayId = editingExpenseId = editingPhotoId = null;
  lastTrigger = lastTriggerKey = null;
  if (uploadAbort) uploadAbort.abort();
  uploadBusy = false;
  $("#shareLinkInput").value = "";
  const img = $("#photoViewImg"); img.removeAttribute("src");
  $("#daysList").innerHTML = "";
  $("#ledgerContent").innerHTML = "";
  $("#photoContent").innerHTML = "";
  // 渲染签名记录的是「上一次画出来的 DOM」；DOM 被清空后必须一并作废，否则同一份数据重新登录时会被跳过渲染。
  daysSignature = ledgerSignature = metaSignature = "";
  photoRenderSignature = "";
}

function onAuthLost(fromToken) {
  clearLocalTokenIfMatches(fromToken || token);
  bootSeq += 1; // 使在飞的 boot / poll 全部作废
  clearTimeout(syncTimer);
  pollAbort?.abort();
  closeAllDialogsForce();
  token = "";
  state = null;
  currentRev = 0;
  clearSensitiveCache();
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
  const action = $("#gateAction");
  action.innerHTML = "";
  if (kind === "loading") {
    action.innerHTML = `<span class="gate-loader" aria-label="正在打开"></span>`;
  } else if (kind === "retry") {
    const b = document.createElement("button"); b.type = "button"; b.className = "btn btn-ink"; b.textContent = "重新连接";
    b.addEventListener("click", () => boot({ force: true })); action.appendChild(b);
  } else if (kind === "invalid") {
    const b = document.createElement("button"); b.type = "button"; b.className = "btn btn-line"; b.textContent = "打开新的邀请链接";
    b.addEventListener("click", () => { location.href = location.pathname + location.search; }); action.appendChild(b);
  }
}

async function boot({ force = false } = {}) {
  clearTimeout(syncTimer);
  const seq = ++bootSeq;
  // 支持通过链接 #k= 现场切换邀请码（即使之前已有 token）
  const m = /^#(?:k|invite)=([^&]+)$/.exec(location.hash || "");
  if (m) {
    try { token = decodeURIComponent(m[1]); } catch (_) { token = m[1]; }
    persistToken(token);
    history.replaceState(null, "", location.pathname + location.search + "#itinerary");
  }
  if (!token) { showGate("打开属于你们的专属邀请链接，就能一起写下这趟旅行。"); return; }
  try { localStorage.setItem(TOKEN_KEY, token); } catch (_) {} // 首次打开后记住设备，免每次重发链接
  if (!state) showGate("正在打开只属于你们的旅行手记…", "loading");
  setSync("syncing", "连接中");
  try {
    const { data, reqToken } = await api.getState();
    if (seq !== bootSeq || reqToken !== token) return; // 过期响应直接丢弃
    applyState(data, { silent: true });
    showShell();
    setActiveTabFromHash();
    renderAll();
    observeAndHydratePhotos(); // 新会话/换 token 后，相册 DOM 可能沿用旧节点：重新观察尚未加载的图
    setSync("synced");
    schedulePoll();
  } catch (err) {
    if (seq !== bootSeq) return;
    if (err.status === 401) { onAuthLost(token); return; }
    setSync("offline");
    if (!state) showGate(err.message || "暂时连不上这本手记，检查网络后再试一次。", "retry");
  }
}

function schedulePoll(ms = 3500) {
  clearTimeout(syncTimer);
  if (!token) return;
  syncTimer = setTimeout(poll, ms);
}
async function poll() {
  if (!state || !token) return;
  if (document.hidden || isMutating || uploadBusy || syncInFlight) { schedulePoll(2000); return; }
  // 弹窗有未保存修改时只拉元数据更新视图（不会覆盖弹窗输入框），但仍要避免频繁闪烁。
  syncInFlight = true;
  const controller = new AbortController();
  pollAbort = controller;
  const startedWithToken = token;
  try {
    const { data, reqToken } = await api.getState({ signal: controller.signal });
    if (reqToken !== token || reqToken !== startedWithToken) return;
    if (data.rev > currentRev) applyState(data, { silent: true, remote: true });
    else setSync("synced");
  } catch (err) {
    if (err.code === "ABORTED") return;
    if (err.status === 401) { onAuthLost(startedWithToken); return; }
    setSync("offline");
  } finally {
    syncInFlight = false;
    schedulePoll();
  }
}

/**
 * 统一 mutation 执行器：返回 { ok, data } 或由调用者根据结果决定是否关闭弹窗。
 * 不在这里顺手关闭弹窗，关闭判断交给打开时的 sessionId。
 */
async function mutate(op, payload, successMessage, dialogId = null) {
  if (isMutating) { notify("正在保存上一条，请稍等一秒", "error", dialogId); return null; }
  isMutating = true;
  setSync("syncing");
  try {
    const { data } = await api.mutate(currentRev, op, payload);
    applyState(data, { silent: true });
    setSync("synced");
    if (successMessage) notify(successMessage, "success", dialogId);
    return data;
  } catch (err) {
    if (err.status === 401) { onAuthLost(token); return null; }
    if (err.status === 409) {
      await refreshAfterConflict(dialogId);
      notify(err.message, "error", dialogId);
      return null;
    }
    setSync("error");
    notify(err.message || "保存失败，请重试", "error", dialogId);
    return null;
  } finally {
    isMutating = false;
  }
}

async function refreshAfterConflict(dialogId) {
  try {
    const { data } = await api.getState();
    applyState(data, { silent: true });
    setSync("synced");
  } catch (err) {
    if (err.status === 401) onAuthLost(token);
    else setSync("offline");
  }
}

function applyState(payload, { silent = true, remote = false } = {}) {
  if (!payload?.trip) return;
  state = { trip: payload.trip };
  currentRev = payload.rev;
  renderAll();
  if (!silent) setSync("synced");
  // 弹窗打开且关联的日期被对方删除时，把下拉框安全回退到「不指定日期」并提示。
  if (remote) reconcileOpenDialogReferences();
  if (remote) {
    const now = Date.now();
    if (now - lastSyncNoticeAt > 30000) { lastSyncNoticeAt = now; notify("对方更新了内容，已同步"); }
  }
}

function reconcileOpenDialogReferences() {
  const validDayIds = new Set(state.trip.days.map((d) => d.id));
  for (const selId of ["#photoDay", "#photoMetaDay"]) {
    const sel = $(selId);
    if (sel && sel.closest("dialog")?.open && sel.value && !validDayIds.has(sel.value)) {
      populatePhotoDaySelect(sel, "");
      const dlg = sel.closest("dialog");
      notify("原归属日期已被对方删除，已改为「不指定日期」，请确认后保存", "error", dlg.id);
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
}

/* ---------------- 页面渲染（按内容签名减少无谓 DOM 重建与图片请求） ---------------- */
let daysSignature = "", ledgerSignature = "", metaSignature = "";
function renderAll() {
  if (!state) return;
  const t = state.trip;
  renderTripMeta();
  const dSig = JSON.stringify([t.days, cityFilter]);
  if (dSig !== daysSignature) { daysSignature = dSig; renderDays(); }
  const lSig = JSON.stringify([t.expenses, t.participants, ledgerFilters, t.rates]);
  if (lSig !== ledgerSignature) { ledgerSignature = lSig; renderLedger(); }
  renderPhotosIfNeeded();
}

function renderTripMeta() {
  const t = state.trip;
  document.title = `${t.title} · 私人旅行手记`;
  $("#tripTitle").textContent = t.title;
  $("#tripSubtitle").textContent = t.subtitle;
  $("#tripIntro").textContent = t.intro;
  const label = getPeopleLabel();
  $("#peopleMetaLabel").textContent = label;
  // FAB 的 aria-label 必须与可见文本一致（满足 label-content-name-mismatch）。
  $("#ledgerSubtitle").textContent = `每一笔都算进总账。外币按记账时填写的汇率折成人民币，${label}的账自动算清。`;

  const days = t.days || [];
  const dates = days.map((d) => d.date).sort();
  const startYmd = t.startDate < (dates[0] || t.startDate) ? t.startDate : (dates[0] || t.startDate);
  const endYmd = t.endDate > (dates[dates.length - 1] || t.endDate) ? t.endDate : (dates[dates.length - 1] || t.endDate);
  const a = parseYmd(startYmd), b = parseYmd(endYmd);
  $("#dateRange").textContent = `${a.getFullYear()}.${String(a.getMonth() + 1).padStart(2, "0")}.${String(a.getDate()).padStart(2, "0")} — ${String(b.getMonth() + 1).padStart(2, "0")}.${String(b.getDate()).padStart(2, "0")}`;
  const totalDays = Math.max(1, Math.round((b - a) / 86400000) + 1);
  $("#tripLength").textContent = `${totalDays}天 · ${Math.max(0, totalDays - 1)}晚 · 两人共记`;
  $("#routeLine").innerHTML = ROUTE.map((s) => `<span class="route-stop"><span class="stop-dot"></span>${esc(s)}</span>`).join("");

  const today = new Date(); today.setHours(0, 0, 0, 0);
  const start = parseYmd(t.startDate), end = parseYmd(t.endDate);
  const diff = Math.round((start - today) / 86400000);
  const box = $(".countdown-item");
  box.classList.toggle("started", diff <= 0);
  if (diff > 0) { $("#countdownNum").textContent = diff; $("#countdownLabel").textContent = "距出发"; box.querySelector("small").textContent = "天"; }
  else if (today >= start && today <= end) { $("#countdownNum").textContent = `第${Math.round((today - start) / 86400000) + 1}天`; $("#countdownLabel").textContent = "正在旅行"; box.querySelector("small").textContent = ""; }
  else { $("#countdownNum").textContent = "珍藏"; $("#countdownLabel").textContent = "旅行已结束"; box.querySelector("small").textContent = ""; }
}

function renderDays() {
  const days = state.trip.days || [];
  const cities = [...new Set(days.map((d) => d.city))];
  if (cityFilter !== "全部" && !cities.includes(cityFilter)) cityFilter = "全部";
  const heading = $("#itineraryHeading");
  if (heading) heading.textContent = days.length === 10 ? "十天的南洋，一天一天打开" : `${days.length} 天的南洋，一天一天打开`;
  $("#dayFilters").innerHTML = [`<button type="button" class="filter-chip ${cityFilter === "全部" ? "active" : ""}" data-city="全部" aria-pressed="${cityFilter === "全部"}">全部行程 <span class="count">${days.length}</span></button>`]
    .concat(cities.map((c) => `<button type="button" class="filter-chip ${cityFilter === c ? "active" : ""}" data-city="${esc(c)}" aria-pressed="${cityFilter === c}">${esc(c)} <span class="count">${days.filter((d) => d.city === c).length}</span></button>`)).join("");
  const filtered = days.filter((d) => cityFilter === "全部" || d.city === cityFilter);
  if (!filtered.length) {
    $("#daysList").innerHTML = `<div class="empty-state"><div class="empty-icon">${icon("route")}</div><h3>这里还没有行程</h3><p>点右上角「添加一天」，写下你们的计划。</p></div>`;
    return;
  }
  $("#daysList").innerHTML = filtered.map((day) => {
    const theme = getTheme(day);
    const d = parseYmd(day.date);
    const index = days.findIndex((x) => x.id === day.id) + 1;
    const schedule = (day.schedule || []).map((item) => `<li><time>${esc(item.time || "")}</time><span class="dot-col" aria-hidden="true"></span><span class="sched-text">${esc(item.text)}</span></li>`).join("");
    const lunarText = getLunar(day.date);
    return `<article class="day-card" id="day-${esc(day.id)}" style="--city:${theme.color};--city-soft:${theme.soft}">
      <div class="day-rail">
        <div class="rail-day-badge"><span class="day-index">DAY ${String(index).padStart(2, "0")}</span><span class="day-num">${String(d.getDate()).padStart(2, "0")}</span></div>
        <div class="rail-date-meta">
          <span class="day-month">${d.getMonth() + 1}月 ${d.getFullYear()}</span>
          <span class="day-week">${weekdayOf(day.date)}</span>
          ${lunarText ? `<span class="lunar-tag">${esc(lunarText)}</span>` : ""}
        </div>
      </div>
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
        <div class="day-bottom">${day.tip ? `<div class="tip-box"><span>${esc(day.tip)}</span></div>` : ""}<button type="button" class="day-edit" data-edit-day="${esc(day.id)}">${icon("edit")}编辑</button></div>
      </div>
    </article>`;
  }).join("");
}

function openDayModal(id = null, trigger = null) {
  editingDayId = id;
  const day = id ? state.trip.days.find((x) => x.id === id) : null;
  if (id && !day) { notify("这条行程已不存在", "error"); return; }
  $("#dayModalTitle").textContent = day ? "编辑这一天" : "再记下一天";
  $("#dayModalEyebrow").textContent = day ? "EDIT A DAY" : "A NEW DAY";
  const minD = state.trip.startDate, maxD = state.trip.endDate;
  $("#dayDate").min = minD; $("#dayDate").max = maxD;
  if (day) {
    $("#dayDate").value = day.date; $("#dayCity").value = day.city; $("#dayRoute").value = day.route || ""; $("#dayCityEn").value = day.cityEn || "";
    $("#dayTitle").value = day.title; $("#daySummary").value = day.summary || ""; $("#dayFlight").value = day.flight || ""; $("#dayHotel").value = day.hotel || "";
    $("#daySchedule").value = (day.schedule || []).map((s) => s.time ? `${s.time}｜${s.text}` : s.text).join("\n");
    $("#dayTip").value = day.tip || "";
  } else {
    const dates = state.trip.days.map((d) => d.date).sort();
    const base = dates.length ? parseYmd(dates[dates.length - 1]) : parseYmd(state.trip.startDate);
    base.setDate(base.getDate() + 1);
    let suggested = ymdOf(base);
    // 初始 10 天已排满时，默认沿用旅程内最后一天所在城市，提示用户调整日期。
    if (suggested > maxD) suggested = maxD;
    $("#dayDate").value = suggested; $("#dayCity").value = ""; $("#dayRoute").value = ""; $("#dayCityEn").value = "";
    $("#dayTitle").value = ""; $("#daySummary").value = ""; $("#dayFlight").value = "今日无航班"; $("#dayHotel").value = "";
    $("#daySchedule").value = ""; $("#dayTip").value = "";
  }
  $("#deleteDayBtn").classList.toggle("hidden", !day);
  const session = openDialog("dayDialog", trigger);
  markClean("dayDialog");
  setTimeout(() => $(day ? "#dayTitle" : "#dayCity").focus(), 40);
}

async function submitDay(e) {
  e.preventDefault();
  const session = dialogSession.get("dayDialog");
  let targetId = editingDayId;
  if (targetId && !state.trip.days.some((d) => d.id === targetId)) {
    const ok = await askConfirm("这一天已被对方删除", "你们打开的可能是对方刚刚删掉的一天。要不要作为新的一天重新添加？", "作为新的一天添加");
    if (!ok || !isCurrentDialogSession("dayDialog", session, targetId)) return;
    targetId = null; editingDayId = null;
  }
  const sched = parseScheduleInput($("#daySchedule").value);
  if (!sched.ok) { notify(sched.error, "error", "dayDialog"); return; }
  const day = {
    date: $("#dayDate").value, city: $("#dayCity").value.trim(), cityEn: $("#dayCityEn").value.trim(),
    route: $("#dayRoute").value.trim() || $("#dayCity").value.trim(), title: $("#dayTitle").value.trim(),
    summary: $("#daySummary").value.trim(), flight: $("#dayFlight").value.trim(), hotel: $("#dayHotel").value.trim(),
    schedule: sched.items, tip: $("#dayTip").value.trim(),
  };
  if (targetId) day.id = targetId;
  const result = await mutate("saveDay", { day }, targetId ? "这一天已更新" : "新的一天已加入行程", "dayDialog");
  if (result && isCurrentDialogSession("dayDialog", session)) {
    markClean("dayDialog"); closeDialog("dayDialog", { force: true }); restoreFocusSoon();
  }
}

async function deleteCurrentDay() {
  if (!editingDayId) return;
  const targetId = editingDayId, session = dialogSession.get("dayDialog");
  const day = state.trip.days.find((x) => x.id === targetId);
  if (!day) { closeDialog("dayDialog", { force: true }); notify("这一天已经被删除", "error"); return; }
  const attached = (state.trip.photos || []).filter((p) => p.dayId === targetId).length;
  const ok = await askConfirm("删除这一天的行程？", `「${day.title}」会从共享行程移除${attached ? `，${attached} 张照片会变成未指定日期` : ""}。`, "确认删除");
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
  }).sort((a, b) => b.date.localeCompare(a.date) || String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
}
function renderExpenseListOnly() {
  const slot = $("#expenseListSlot");
  if (!slot) return;
  const expenses = state.trip.expenses || [], filtered = filteredExpenses();
  $("#ledgerCountLabel") && ($("#ledgerCountLabel").textContent = `/ ${filtered.length} 笔`);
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
    <div class="expense-meta"><span>${esc(dateShort(e.date))}</span><span class="payer-chip">${esc(p.name)}付</span><span class="split-chip ${splitClass}" title="${splitClass === "personal" ? "个人承担" : "共同分摊"}">${esc(splitText)}</span></div>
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
function openExpenseModal(id = null, trigger = null) {
  editingExpenseId = id;
  const exp = id ? state.trip.expenses.find((e) => e.id === id) : null;
  if (id && !exp) { notify("这笔账目已不存在", "error"); return; }
  $("#expenseModalTitle").textContent = exp ? "修改这笔花费" : "记一笔花费";
  $("#expenseModalEyebrow").textContent = exp ? "EDIT AN EXPENSE" : "ADD AN EXPENSE";
  $("#deleteExpenseBtn").classList.toggle("hidden", !exp);
  $("#expenseDate").min = state.trip.startDate; $("#expenseDate").max = state.trip.endDate;
  const shortNames = { CNY: "人民币", MYR: "马币", THB: "泰铢", USD: "美元", SGD: "新币" };
  $("#expenseCurrency").innerHTML = Object.entries(CURRENCY_META).map(([code]) => `<option value="${code}">${code} ${shortNames[code] || code}</option>`).join("");
  selectedCategory = exp?.category || "餐饮";
  renderExpenseCategories();
  $("#expenseTitle").value = exp?.title || "";
  $("#expenseDate").value = exp?.date || state.trip.startDate;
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
  setTimeout(() => $(exp ? "#expenseAmount" : "#expenseTitle").focus(), 40);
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
  const session = dialogSession.get("expenseDialog");
  let targetId = editingExpenseId;
  if (targetId && !state.trip.expenses.some((x) => x.id === targetId)) {
    const ok = await askConfirm("这笔账目已被对方删除", "原账目刚刚被对方删掉。要把它作为一笔新账重新记入账本吗？", "作为新账记下");
    if (!ok || !isCurrentDialogSession("expenseDialog", session, targetId)) return;
    targetId = null; editingExpenseId = null;
  }
  const currency = $("#expenseCurrency").value;
  const rawAmount = $("#expenseAmount").value.trim(), rawRate = currency === "CNY" ? 1 : $("#expenseRate").value.trim();
  const splitBetween = $$("#splitPicker input:checked").map((x) => x.value);
  const v = validateExpenseInput({ amount: rawAmount, currency, rate: rawRate, splitBetween });
  if (!v.ok) { notify(v.error, "error", "expenseDialog"); return; }
  const expense = {
    title: $("#expenseTitle").value.trim(), category: selectedCategory, date: $("#expenseDate").value,
    amount: v.amount, currency, rate: v.rate, payer: $("#expensePayer").value, splitBetween, note: $("#expenseNote").value.trim(),
  };
  if (!expense.title || !isValidCalendarDate(expense.date)) { notify("请填写消费项目与有效日期", "error", "expenseDialog"); return; }
  if (targetId) expense.id = targetId;
  const result = await mutate("saveExpense", { expense }, targetId ? "这笔花费已更新" : "已记入共享账本", "expenseDialog");
  if (result && isCurrentDialogSession("expenseDialog", session)) { markClean("expenseDialog"); closeDialog("expenseDialog", { force: true }); restoreFocusSoon(); }
}
async function deleteExpenseById(id, trigger = null) {
  const exp = state.trip.expenses.find((e) => e.id === id); if (!exp) { renderLedger(); return; }
  const ok = await askConfirm("删除这笔花费？", `「${exp.title}」 ${formatMoney(Math.round(exp.amount * 100), exp.currency)} 删除后，总花费和欠款会立即重算，无法恢复。`, "确认删除");
  if (!ok) return;
  const result = await mutate("deleteExpense", { id }, "这笔花费已删除", $("#expenseDialog").open ? "expenseDialog" : null);
  if (result && editingExpenseId === id && $("#expenseDialog").open) { markClean("expenseDialog"); closeDialog("expenseDialog", { force: true }); }
  restoreFocusSoon();
}

/* ---------------- 成员称呼 ---------------- */
function openPeopleModal(trigger = null) {
  $("#peopleInputs").innerHTML = state.trip.participants.map((p) => `<label class="people-input-row" style="--person:${esc(p.color)}"><span class="avatar" aria-hidden="true" style="background:${esc(p.color)}">${esc(initials(p.name))}</span><input type="text" data-person-id="${esc(p.id)}" maxlength="12" value="${esc(p.name)}" aria-label="${esc(p.name)}的称呼"><small>共享</small></label>`).join("");
  openDialog("peopleDialog", trigger);
  markClean("peopleDialog");
}
async function submitPeople(e) {
  e.preventDefault();
  const session = dialogSession.get("peopleDialog");
  const inputs = $$("[data-person-id]", $("#peopleInputs"));
  const participants = state.trip.participants.map((p) => ({ id: p.id, name: inputs.find((i) => i.dataset.personId === p.id)?.value.trim() || "" }));
  if (participants.some((p) => !p.name)) { notify("名字不能为空", "error", "peopleDialog"); return; }
  if (new Set(participants.map((p) => p.name)).size !== participants.length) { notify("两个人的称呼不能重复", "error", "peopleDialog"); return; }
  const result = await mutate("updateParticipants", { participants }, "称呼已更新", "peopleDialog");
  if (result && isCurrentDialogSession("peopleDialog", session)) { markClean("peopleDialog"); closeDialog("peopleDialog", { force: true }); restoreFocusSoon(); }
}

/* ---------------- 相册：增量渲染、视口内懒加载签名、并发上限 4、失败可点重试 ---------------- */
function photoDayKeyOrder() { return new Map(state.trip.days.map((d, i) => [d.id, i + 1])); }
function photosGroupData() {
  const photos = (state.trip.photos || []).slice().sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
  const dayMap = new Map(state.trip.days.map((d, i) => [d.id, { day: d, index: i + 1 }]));
  const groupsMap = new Map();
  for (const photo of photos) {
    let key, label, sub = "", color = "#A45134", order = 9999;
    if (photoGroupMode === "location") {
      key = (photo.location || "").trim() || "未标记地点"; label = key;
    } else {
      key = photo.dayId || "unassigned";
      const info = dayMap.get(key);
      if (info) { label = `${dateShort(info.day.date)} · ${weekdayOf(info.day.date)} · ${info.day.city}`; color = getTheme(info.day).group; order = info.index; sub = info.day.title; }
      else { label = "未指定日期"; sub = "以后补充或归入某一天"; order = 9999; color = "#687670"; }
    }
    if (!groupsMap.has(key)) groupsMap.set(key, { key, label, sub, color, order, photos: [] });
    groupsMap.get(key).photos.push(photo);
  }
  const groups = [...groupsMap.values()];
  for (const g of groups) {
    if (photoGroupMode === "location") {
      // 统一去重计数，避免 O(n²) 预扫描偏差。
      g.sub = `${g.photos.length} 张`;
    }
  }
  groups.sort((a, b) => photoGroupMode === "day" ? a.order - b.order : b.photos.length - a.photos.length || a.label.localeCompare(b.label, "zh-CN"));
  return { photos, groups };
}

function renderPhotosIfNeeded(force = false) {
  const t = state.trip;
  const days = t.days || [];
  const { photos, groups } = photosGroupData();
  const sig = JSON.stringify([photoGroupMode, groups.map((g) => ({ k: g.key, l: g.label, s: g.sub, c: g.color, photos: g.photos.map((p) => [p.id, p.dayId, p.location, p.caption, p.width, p.height]) }))]);
  if (!force && sig === photoRenderSignature) return; // 只是账本/备注无关变动时，绝不动相册 DOM
  photoRenderSignature = sig;

  const toolbar = `<div class="photo-toolbar"><div class="view-toggle" role="group" aria-label="照片归类方式"><button type="button" data-photo-mode="day" class="${photoGroupMode === "day" ? "active" : ""}" aria-pressed="${photoGroupMode === "day"}">按天翻看</button><button type="button" data-photo-mode="location" class="${photoGroupMode === "location" ? "active" : ""}" aria-pressed="${photoGroupMode === "location"}">按地点找寻</button></div><span class="photo-count">共 ${photos.length} 张 · 已私密保存</span></div>`;
  if (!photos.length) {
    $("#photoContent").innerHTML = toolbar + `<div class="empty-photos"><div class="empty-icon">${icon("camera")}</div><h3>相册还在等第一帧光</h3><p>选一张旅途里的照片上传，给它选个日子（也可以先不选）、写下地点和一句备注。</p><button type="button" class="btn btn-coral" data-action="add-photo">${icon("plus")}上传第一张照片</button></div>`;
    return;
  }
  $("#photoContent").innerHTML = toolbar + `<div class="photo-groups">${groups.map((g) => `<section class="photo-group" style="--group-color:${esc(g.color)}">
    <div class="photo-group-head">${photoGroupMode === "day" ? `<span class="group-index">${g.order < 9999 ? String(g.order).padStart(2, "0") : "—"}</span>` : icon("pin")}<h3>${esc(g.label)}</h3><p>${esc(g.sub)}</p></div>
    <div class="photo-grid">${g.photos.map((photo) => {
      const ratio = photo.width && photo.height ? `${photo.width} / ${photo.height}` : "4 / 3";
      const dayLabel = photo.dayId && days.find((d) => d.id === photo.dayId) ? dateShort(days.find((d) => d.id === photo.dayId).date) : "";
      return `<button type="button" class="photo-card" data-photo-id="${esc(photo.id)}" title="点开查看或修改备注">
        <span class="photo-image-wrap" style="aspect-ratio:${ratio}"><span class="photo-placeholder">${icon("image")}</span><img data-photo-src="${esc(photo.id)}" alt="${esc(photo.caption || "旅行照片")}" style="aspect-ratio:${ratio}" loading="lazy" decoding="async"><span class="photo-fail hidden">加载失败 · 点此重试</span></span>
        <span class="photo-caption">${photo.caption ? `<b>${esc(photo.caption)}</b>` : `<b>给这一刻写句备注</b>`}<small>${icon("pin")}${esc([photo.location || "未标记地点", dayLabel].filter(Boolean).join(" · "))}</small></span>
      </button>`;
    }).join("")}</div></section>`).join("")}</div>`;
  observeAndHydratePhotos();
}

function observeAndHydratePhotos() {
  if (mediaObserver) mediaObserver.disconnect();
  mediaObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        mediaObserver.unobserve(entry.target);
        const img = entry.target;
        loadPhotoIntoElement(img).catch(() => {});
      }
    }
  }, { rootMargin: "350px 0px" });
  for (const img of $$("#photoContent img[data-photo-src]")) {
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
  return new Promise((resolve, reject) => {
    mediaQueue.push({ pid, force, resolve, reject });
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
    if (!reqToken) {
      const err = new Error("会话已失效");
      err.code = "ABORTED";
      job.reject(err);
      continue;
    }
    activeMediaRequests += 1;
    api.getMediaUrl(job.pid)
      .then(({ data }) => {
        // 旧会话的迟到成功不写入新会话的缓存。
        if (reqToken !== token) { const err = new Error("会话已更新"); err.code = "ABORTED"; job.reject(err); return; }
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
  const seq = (img._photoLoadSeq || 0) + 1; // 同一 img 并发/迟到的旧请求不覆盖新结果
  img._photoLoadSeq = seq;
  try {
    const url = await fetchPhotoUrl(pid);
    if (seq !== img._photoLoadSeq || !isCurrentPhotoImg(img, pid, sessionToken)) return;
    applyImgSrc(img, url);
  } catch (err) {
    if (seq !== img._photoLoadSeq) return;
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

function populatePhotoDaySelect(select, selectedId = "") {
  const days = state.trip.days || [];
  select.innerHTML = `<option value="">不指定日期</option>` + days.map((d) => `<option value="${esc(d.id)}">${esc(dateShort(d.date))} ${weekdayOf(d.date)} · ${esc(d.city)}｜${esc(d.title)}</option>`).join("");
  select.value = days.some((d) => d.id === selectedId) ? selectedId : "";
}

function syncUploadSubmitState() {
  const btn = $("#uploadSubmitBtn");
  if (!btn) return;
  btn.disabled = uploadBusy || selectedFiles.length === 0;
  if (!uploadBusy && selectedFiles.length === 0) btn.textContent = "上传并放进相册";
}

function openPhotoUpload(trigger = null) {
  if (uploadBusy) { notify("上一批照片还在上传中，请稍等它传完再开新的", "error"); return; }
  selectedPhotosForRetry = null;
  clearPhotoPick();
  $("#photoUploadForm").reset();
  const days = state.trip.days || [];
  populatePhotoDaySelect($("#photoDay"), days[0]?.id || "");
  $("#photoLocation").value = days[0]?.city || "";
  $("#uploadProgress").classList.add("hidden");
  $("#progressBar").style.width = "0%";
  syncUploadSubmitState();
  openDialog("photoUploadDialog", trigger);
  markClean("photoUploadDialog");
}

function clearPhotoPick() {
  for (const u of pickUrls) URL.revokeObjectURL(u);
  pickUrls = []; selectedFiles = [];
  renderPickList();
  syncUploadSubmitState();
}
function renderPickList(failedNames = new Set()) {
  for (const u of pickUrls) URL.revokeObjectURL(u);
  pickUrls = [];
  const list = $("#photoPickList");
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
  // 重试剩余模式：沿用上次填写的元数据，但允许修改日期/备注。
  if (!selectedFiles.length) { notify("请先选择至少一张照片", "error", "photoUploadDialog"); return; }
  const batch = selectedFiles.slice(); // 快照本批，绝不因外部数组变化造成负数计数
  const dayId = $("#photoDay").value;
  if (dayId && !state.trip.days.some((d) => d.id === dayId)) { notify("所选日期已被删除，请重新选择日期", "error", "photoUploadDialog"); populatePhotoDaySelect($("#photoDay"), ""); return; }
  const meta = { dayId, location: $("#photoLocation").value.trim(), caption: $("#photoCaption").value.trim() };

  uploadBusy = true;
  uploadAbort = new AbortController();
  $("#uploadSubmitBtn").disabled = true;
  const progress = $("#uploadProgress"); progress.classList.remove("hidden");
  const progressBar = $("#progressBar"), progressText = $("#progressText");
  let uploadedCount = 0;
  const failed = []; // {file, reason}
  const completedFiles = [];

  try {
    for (let i = 0; i < batch.length; i += 1) {
      if (uploadAbort.signal.aborted) { failed.push({ file: batch[i], reason: "已取消剩余上传" }); for (let j = i + 1; j < batch.length; j += 1) failed.push({ file: batch[j], reason: "未上传" }); break; }
      const file = batch[i];
      progressText.textContent = `正在处理第 ${i + 1} / ${batch.length} 张：${file.name}`;
      progressBar.style.width = `${Math.round((uploadedCount / batch.length) * 100)}%`;
      let compressed;
      try { compressed = await compressImage(file); }
      catch (err) { failed.push({ file, reason: err.message || "图片压缩失败" }); continue; } // 单张坏图不连累后面的好图

      // 409 自动重试：最多 4 次，拉最新 rev 后用同一压缩结果重试（字节不重压缩）。
      let attempt = 0, done = false, lastError = null;
      while (attempt < 4 && !done && !uploadAbort.signal.aborted) {
        attempt += 1;
        progressText.textContent = `正在上传第 ${i + 1} / ${batch.length} 张${attempt > 1 ? `（重试 ${attempt - 1}）` : ""}，请别关闭…`;
        progressBar.style.width = `${Math.round(((uploadedCount + 0.2) / batch.length) * 100)}%`;
        try {
          const { data } = await api.uploadPhoto(currentRev, compressed.blob, { ...meta, width: compressed.width, height: compressed.height }, uploadAbort.signal);
          applyState(data, { silent: true });
          setSync("synced");
          uploadedCount += 1; done = true; completedFiles.push(file);
        } catch (err) {
          if (err.code === "ABORTED") { lastError = err; break; }
          if (err.status === 401) { onAuthLost(token); return; }
          lastError = err;
          if (err.status === 409) {
            try { await refreshAfterConflict(); } catch (_) {}
            await new Promise((r) => setTimeout(r, 450 * attempt));
            continue;
          }
          break; // 非 409 的明确业务/网络错误，该张记失败并继续下一张
        }
      }
      if (!done) failed.push({ file, reason: lastError?.code === "ABORTED" ? "已取消" : (lastError?.message || "上传失败") });
    }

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
    uploadBusy = false;
    uploadAbort = null;
    syncUploadSubmitState();
    syncModalLockClass();
  }
}

async function openPhotoView(id, trigger = null) {
  const photo = state.trip.photos.find((p) => p.id === id); if (!photo) return;
  editingPhotoId = id;
  const session = openDialog("photoViewDialog", trigger);
  const sessionToken = token;
  const img = $("#photoViewImg"); img.removeAttribute("src"); img.classList.add("loading-placeholder");
  populatePhotoDaySelect($("#photoMetaDay"), photo.dayId || "");
  $("#photoMetaLocation").value = photo.location || ""; $("#photoMetaCaption").value = photo.caption || "";
  markClean("photoViewDialog");
  try {
    const url = await fetchPhotoUrl(id);
    // 只有仍是「同一弹窗会话 + 同一照片 id」才赋值 src，杜绝 A 的慢图覆盖 B。
    if (sessionToken !== token || !isCurrentDialogSession("photoViewDialog", session, id)) return;
    img.src = url; img.classList.remove("loading-placeholder");
  } catch (err) {
    if (sessionToken !== token) return; // 旧会话的迟到失败不影响新会话
    if (err?.status === 401) { onAuthLost(sessionToken); return; }
    if (isCurrentDialogSession("photoViewDialog", session, id)) notify(err.message || "照片加载失败，请稍后再试", "error", "photoViewDialog");
  }
}
async function submitPhotoMeta(e) {
  e.preventDefault();
  if (!editingPhotoId) return;
  const targetId = editingPhotoId, session = dialogSession.get("photoViewDialog");
  const result = await mutate("savePhotoMeta", { id: targetId, dayId: $("#photoMetaDay").value, location: $("#photoMetaLocation").value.trim(), caption: $("#photoMetaCaption").value.trim() }, "这张照片的备注已更新", "photoViewDialog");
  if (result && isCurrentDialogSession("photoViewDialog", session, targetId)) { markClean("photoViewDialog"); closeDialog("photoViewDialog", { force: true }); restoreFocusSoon(); }
}
async function deleteCurrentPhoto() {
  if (!editingPhotoId || isMutating) return;
  const targetId = editingPhotoId, session = dialogSession.get("photoViewDialog");
  const photo = state.trip.photos.find((p) => p.id === targetId); if (!photo) { closeDialog("photoViewDialog", { force: true }); return; }
  const ok = await askConfirm("删除这张照片？", `照片${photo.caption ? `「${photo.caption}」` : ""}会从共享相册移除并删除云端文件，无法恢复。`, "确认删除");
  if (!ok || !isCurrentDialogSession("photoViewDialog", session, targetId)) return;
  isMutating = true; setSync("syncing");
  try {
    const { data } = await api.deletePhoto(currentRev, targetId);
    photoUrls.delete(targetId); photoRenderSignature = "";
    applyState(data, { silent: true }); setSync("synced");
    notify("照片已删除");
    if (isCurrentDialogSession("photoViewDialog", session, targetId)) { markClean("photoViewDialog"); closeDialog("photoViewDialog", { force: true }); restoreFocusSoon(); }
  } catch (err) {
    if (err.status === 401) { onAuthLost(token); return; }
    if (err.status === 409) await refreshAfterConflict();
    if (err.status !== 409) setSync("error");
    notify(err.message || "删除失败，请重试", "error", "photoViewDialog");
  } finally { isMutating = false; }
}

/* ---------------- 分享 ---------------- */
function inviteLink() {
  const base = new URL("./", location.href);
  return base.origin + base.pathname + "#k=" + encodeURIComponent(token);
}
function openShare(trigger = null) {
  $("#shareLinkInput").value = inviteLink();
  $("#shareLinkInput").type = "password";
  $("#shareStatus").textContent = "对方用手机或电脑打开同一个链接，就能和你看同一份实时内容。建议复制链接发送，不要截图含完整链接的画面。";
  $("#nativeShareBtn").style.display = navigator.share ? "" : "none";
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
    notify("已复制。把它私聊发给对方就可以一起编辑了。", "success", "shareDialog");
    $("#copyShareBtn").textContent = "已复制 ✓";
    setTimeout(() => { $("#copyShareBtn").textContent = "复制链接"; }, 1800);
  } else {
    input.type = "text"; input.focus(); input.select();
    notify("浏览器拦截了自动复制，请长按或按 Ctrl+C 手动复制上方选中的链接", "error", "shareDialog");
  }
}
async function nativeShare() {
  try { await navigator.share({ title: "南洋十日 · 私人旅行手记", text: "一起看我们的马来西亚行程、账本和相册：", url: inviteLink() }); }
  catch (err) { if (err?.name !== "AbortError") notify("系统分享没有完成，请改用「复制链接」", "error", "shareDialog"); }
}
async function rotateLink() {
  if (isMutating) return;
  const session = dialogSession.get("shareDialog");
  const ok = await askConfirm("重新生成私人链接？", "旧链接会立刻失效，对方需要打开你发的新链接。已写下的行程、账本和照片都不会丢。", "生成新链接");
  if (!ok) return;
  isMutating = true; setSync("syncing");
  try {
    const { data, reqToken } = await api.rotateToken(currentRev);
    if (reqToken !== token) return;
    token = data.token; currentRev = data.rev;
    clearLocalTokenIfMatches(reqToken);
    persistToken(token);
    photoUrls.clear();
    observeAndHydratePhotos(); // 新 token 下重新取未加载照片的签名 URL，已加载的图不动
    if (isCurrentDialogSession("shareDialog", session)) { $("#shareLinkInput").value = inviteLink(); $("#shareStatus").textContent = "旧链接已失效。请把新链接私聊发给对方。"; }
    toastAfterClose("新链接已生成，旧链接已失效");
    setSync("synced");
  } catch (err) {
    if (err.status === 401) { onAuthLost(token); return; }
    if (err.status === 409) await refreshAfterConflict();
    notify(err.message || "生成失败，请重试", "error", "shareDialog");
    setSync("error");
  } finally { isMutating = false; }
}
function toastAfterClose(msg) { notify(msg, "success", "shareDialog"); }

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

/* ---------------- 导航与事件绑定 ---------------- */
function tabFromHash() {
  const raw = (location.hash || "#itinerary").replace(/^#\/?/, "");
  return ["itinerary", "ledger", "photos"].includes(raw) ? raw : "itinerary";
}
function scrollToInstant(y) {
  const root = document.documentElement;
  const prev = root.style.scrollBehavior;
  root.style.scrollBehavior = "auto";
  window.scrollTo(0, Math.max(0, y));
  root.style.scrollBehavior = prev;
}
function restoreTabScroll(tab) {
  const y = scrollByTab[tab] || 0;
  scrollToInstant(y);
  requestAnimationFrame(() => { if (activeTab === tab) scrollToInstant(y); });
}
function setActiveTabFromHash() {
  const tab = tabFromHash();
  activeTab = tab;
  for (const view of $$(".view")) view.classList.toggle("hidden", view.id !== "view-" + tab);
  for (const link of $$(".tab-link")) {
    const active = link.dataset.tab === tab;
    link.classList.toggle("active", active);
    if (active) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current");
  }
  const fab = $("#fabAdd"), lbl = $("#fabLabel");
  if (fab && lbl) {
    const conf = {
      itinerary: ["加一天", "添加一天行程"],
      ledger: ["记一笔", "记一笔花费"],
      photos: ["传照片", "上传照片"],
    }[tab];
    lbl.textContent = conf[0];
    fab.removeAttribute("aria-label");
    fab.title = conf[1];
    fab.dataset.tab = tab;
  }
}
function bindEvents() {
  window.addEventListener("hashchange", () => {
    if (/^#(?:k|invite)=/.test(location.hash)) { boot({ force: true }); return; }
    const target = tabFromHash();
    if (activeTab !== target) {
      scrollByTab[activeTab] = window.scrollY;
      setActiveTabFromHash();
      restoreTabScroll(target);
      return;
    }
    setActiveTabFromHash();
  });
  // 多标签页 token 变化：仅当确实变了才重启会话，绝不把新 token 抹掉。
  window.addEventListener("storage", (e) => {
    if (e.key !== TOKEN_KEY) return;
    if (e.newValue && e.newValue !== token) { persistToken(e.newValue); boot({ force: true }); }
  });
  document.addEventListener("visibilitychange", () => { if (!document.hidden && state) { clearTimeout(syncTimer); poll(); } });
  window.addEventListener("online", () => { if (state) { clearTimeout(syncTimer); poll(); } });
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
      if (dlg.id === "dayDialog") { editingDayId = null; markClean("dayDialog"); }
      if (dlg.id === "expenseDialog") { editingExpenseId = null; markClean("expenseDialog"); }
      if (dlg.id === "peopleDialog") markClean("peopleDialog");
      if (dlg.id === "photoUploadDialog" && !uploadBusy) { clearPhotoPick(); $("#uploadSubmitBtn").textContent = "上传并放进相册"; }
      if (dlg.id === "photoViewDialog") { editingPhotoId = null; $("#photoViewImg").removeAttribute("src"); markClean("photoViewDialog"); }
      if (dlg.id !== "confirmDialog") restoreFocusSoon(); // 取消 / 关闭 / 保存后都尽量回到原来的那条入口
    });
  }

  // 弹窗内表单提交时拦截浏览器原生英文提示（expenseForm 已 novalidate，其余也统一给中文提示）。
  $("#dayForm").addEventListener("submit", submitDay);
  $("#expenseForm").addEventListener("submit", submitExpense);
  $("#peopleForm").addEventListener("submit", submitPeople);

  $("#shareTop").addEventListener("click", (e) => openShare(e.currentTarget));
  $("#copyShareBtn").addEventListener("click", copyShare);
  $("#nativeShareBtn").addEventListener("click", nativeShare);
  $("#rotateBtn").addEventListener("click", rotateLink);
  $("#toggleShareVis").addEventListener("click", (e) => {
    const i = $("#shareLinkInput"); i.type = i.type === "password" ? "text" : "password";
    e.currentTarget.textContent = i.type === "password" ? "显示" : "隐藏";
  });

  $("#fabAdd").addEventListener("click", (e) => {
    const tab = e.currentTarget.dataset.tab || "itinerary";
    if (tab === "ledger") openExpenseModal(null, e.currentTarget);
    else if (tab === "photos") openPhotoUpload(e.currentTarget);
    else openDayModal(null, e.currentTarget);
  });

  $("#addDayBtn").addEventListener("click", (e) => openDayModal(null, e.currentTarget));
  $("#dayFilters").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-city]"); if (!btn) return;
    cityFilter = btn.dataset.city; renderDays();
  });
  $("#daysList").addEventListener("click", (e) => { const btn = e.target.closest("[data-edit-day]"); if (btn) openDayModal(btn.dataset.editDay, btn); });
  $("#deleteDayBtn").addEventListener("click", deleteCurrentDay);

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

  $("#peopleEntryBtn").addEventListener("click", (e) => openPeopleModal(e.currentTarget));

  $("#addPhotoBtn").addEventListener("click", (e) => openPhotoUpload(e.currentTarget));
  $("#photoContent").addEventListener("click", (e) => {
    const fail = e.target.closest(".photo-fail");
    if (fail) {
      e.preventDefault();
      const wrap = fail.closest(".photo-image-wrap"), img = wrap?.querySelector("img[data-photo-src]");
      if (img) {
        const pid = img.dataset.photoSrc;
        clearPhotoRetryTimer(img);
        photoUrls.delete(pid); photoRetryCount.set(pid, 0); fail.classList.add("hidden");
        loadPhotoIntoElement(img).catch(() => {});
      }
      return;
    }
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
    const d = state.trip.days.find((x) => x.id === $("#photoDay").value);
    if (d) $("#photoLocation").value = d.city || "";
  });
  $("#photoUploadForm").addEventListener("submit", submitPhotoUpload);
  $("#photoMetaForm").addEventListener("submit", submitPhotoMeta);
  $("#deletePhotoBtn").addEventListener("click", deleteCurrentPhoto);

  $("#confirmOk").addEventListener("click", () => resolveConfirm(true));
  $("#confirmCancel").addEventListener("click", () => resolveConfirm(false));
  $("#confirmDialog").addEventListener("cancel", (e) => { e.preventDefault(); resolveConfirm(false); });
  $("#confirmDialog").addEventListener("close", () => {
    if (confirmResolver) { const r = confirmResolver; confirmResolver = null; r(false); }
  });

  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", () => {
      const openForm = $("dialog[open] .modal-form");
      if (openForm) openForm.style.maxHeight = `${Math.max(260, window.visualViewport.height - 16)}px`;
    });
  }
}

/* ---------------- start ---------------- */
bindEvents();
boot();
