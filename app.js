import {
  CATEGORIES, CURRENCY_META, currencyOf, formatMoney, formatCny,
  computeLedger, allocateShare, previewExpense,
} from "./js/finance.js";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const API_BASE = (window.TRIP_CONFIG && window.TRIP_CONFIG.apiBase) || "";
const TOKEN_KEY = "my2027journal.token";
const LUNAR = {
  "2027-02-01": "腊月廿五", "2027-02-02": "腊月廿六", "2027-02-03": "腊月廿七", "2027-02-04": "腊月廿八",
  "2027-02-05": "除夕", "2027-02-06": "正月初一", "2027-02-07": "正月初二", "2027-02-08": "正月初三",
  "2027-02-09": "正月初四", "2027-02-10": "正月初五",
};
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const ROUTE = ["上海", "槟城", "兰卡威", "吉隆坡", "上海"];
const CITY_THEMES = {
  "槟城": { color: "#B55C3E", soft: "#F8EBE4", group: "#C36A4C" },
  "兰卡威": { color: "#137977", soft: "#E1F1ED", group: "#2A9189" },
  "吉隆坡": { color: "#A57828", soft: "#F9F0DA", group: "#BA8937" },
  "上海": { color: "#436E80", soft: "#E7F0F4", group: "#527E92" },
};

let token = localStorage.getItem(TOKEN_KEY) || "";
let state = null;
let currentRev = 0;
let activeTab = "itinerary";
let cityFilter = "全部";
let ledgerFilters = { category: "全部", payer: "全部" };
let photoGroupMode = "day";
let editingDayId = null;
let editingExpenseId = null;
let editingPhotoId = null;
let selectedCategory = "餐饮";
let selectedFiles = [];
let pickUrls = [];
let isMutating = false;
let syncTimer = null;
let syncInFlight = false;
let lastSyncedAt = 0;
let confirmResolver = null;
let photoUrls = new Map();
let uploadBusy = false;

/* --------------------------- basic helpers --------------------------- */
function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}
function icon(name, cls = "") {
  return `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}
function parseYmd(ymd) {
  const [y, m, d] = String(ymd || "").split("-").map(Number);
  return new Date(y || 2027, (m || 1) - 1, d || 1);
}
function ymdOf(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
function dateShort(ymd) {
  const d = parseYmd(ymd);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}
function weekdayOf(ymd) { return WEEKDAYS[parseYmd(ymd).getDay()]; }
function initials(name) { return Array.from(String(name || "人").trim())[0] || "人"; }
function getPerson(id) {
  return (state?.trip.participants || []).find((p) => p.id === id) || { id, name: "未知", color: "#87918B", soft: "#EDF0ED" };
}
function getTheme(day) { return CITY_THEMES[day?.city] || { color: "#426F70", soft: "#E8F1EF", group: "#478382" }; }
function getCategory(name) { return CATEGORIES.find((c) => c.name === name) || CATEGORIES[CATEGORIES.length - 1]; }
function toast(message, type = "success") {
  const el = $("#toast");
  el.textContent = message;
  el.className = "toast show" + (type === "error" ? " error" : "");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.className = "toast"; }, 3200);
}
function setSync(mode) {
  const pill = $("#syncPill"), text = $("#syncText");
  pill.classList.toggle("offline", mode === "offline");
  pill.classList.toggle("syncing", mode === "syncing");
  if (mode === "syncing") text.textContent = "正在保存…";
  else if (mode === "offline") text.textContent = "离线 · 正在重连";
  else if (mode === "synced") text.textContent = "已同步";
  else text.textContent = "正在连接";
}

/* ------------------------------- API ------------------------------- */
async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (token) headers.Authorization = "Bearer " + token;
  const { rawBody, ...requestOptions } = options;
  if (rawBody !== undefined) headers["Content-Type"] = rawBody.type || "application/octet-stream";
  else if (requestOptions.body !== undefined) headers["Content-Type"] = "application/json";
  let res;
  try { res = await fetch(API_BASE + path, { ...requestOptions, headers, cache: "no-store", body: rawBody !== undefined ? rawBody : requestOptions.body }); }
  catch (err) { const e = new Error("网络暂时不可用，请检查连接后重试"); e.offline = true; throw e; }
  let data = null;
  try { data = await res.json(); } catch (_) {}
  if (!res.ok) {
    const e = new Error((data && data.error) || `请求失败（${res.status}）`);
    e.status = res.status;
    throw e;
  }
  return data;
}
function applyState(payload) {
  if (!payload || !payload.trip) return;
  state = { trip: payload.trip };
  currentRev = payload.rev;
  lastSyncedAt = Date.now();
  renderAll();
  setSync("synced");
}
async function refreshState({ silent = false } = {}) {
  if (!token) return null;
  try {
    const data = await api("/api/state", { method: "GET" });
    if (!state || data.rev !== currentRev) applyState(data);
    else setSync("synced");
    return data;
  } catch (err) {
    if (err.status === 401) { onAuthLost(); return null; }
    setSync("offline");
    if (!silent && !state) showGate("暂时连不上这本手记。检查网络后再试一次。", "retry");
    return null;
  }
}
function schedulePoll(ms = 3500) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(poll, ms);
}
async function poll() {
  if (!state || !token) return;
  if (document.hidden) { schedulePoll(5000); return; }
  if (isMutating || syncInFlight || uploadBusy) { schedulePoll(1800); return; }
  syncInFlight = true;
  try {
    const data = await api("/api/state", { method: "GET" });
    if (data.rev > currentRev) { applyState(data); toast("姐姐更新了内容，已同步"); }
    else if (data.rev === currentRev) setSync("synced");
  } catch (err) {
    if (err.status === 401) { onAuthLost(); return; }
    setSync("offline");
  } finally {
    syncInFlight = false;
    schedulePoll(3500);
  }
}
function onAuthLost() {
  clearTimeout(syncTimer);
  token = "";
  localStorage.removeItem(TOKEN_KEY);
  state = null;
  showGate("这个私人链接已失效，可能被重新生成过。请向同行人确认最新链接。", "invalid");
}
async function mutate(op, payload, successMessage) {
  if (isMutating) { toast("正在保存上一条，稍等一下", "error"); return null; }
  isMutating = true;
  setSync("syncing");
  try {
    const data = await api("/api/mutate", { method: "POST", body: JSON.stringify({ baseRev: currentRev, op, payload }) });
    applyState(data);
    if (successMessage) toast(successMessage);
    return data;
  } catch (err) {
    if (err.status === 401) { onAuthLost(); return null; }
    if (err.status === 409) {
      toast(err.message, "error");
      await refreshState({ silent: true });
      return null;
    }
    toast(err.message || "保存失败，请重试", "error");
    setSync(state ? "synced" : "offline");
    return null;
  } finally { isMutating = false; }
}

/* ---------------------------- gate and boot ---------------------------- */
function showGate(message, kind = "idle") {
  $("#shell").classList.add("hidden");
  $("#gate").classList.remove("hidden");
  $("#gateMessage").textContent = message;
  const action = $("#gateAction");
  if (kind === "loading") action.innerHTML = `<span class="gate-loader" aria-label="正在打开"></span>`;
  else if (kind === "retry") action.innerHTML = `<button type="button" class="btn btn-ink" id="gateRetry">重新连接</button>`;
  else if (kind === "invalid") action.innerHTML = `<button type="button" class="btn btn-line" id="gateHome">使用新的邀请链接</button>`;
  else action.innerHTML = "";
  const retry = $("#gateRetry");
  if (retry) retry.addEventListener("click", () => boot(token));
  const home = $("#gateHome");
  if (home) home.addEventListener("click", () => { location.href = location.pathname; });
}
function showShell() {
  $("#gate").classList.add("hidden");
  $("#shell").classList.remove("hidden");
}
async function boot(useToken = "") {
  const frag = location.hash || "";
  const match = /^#(?:k|invite)=([^&]+)$/.exec(frag);
  if (match) {
    try { token = decodeURIComponent(match[1]); } catch (_) { token = match[1]; }
    localStorage.setItem(TOKEN_KEY, token);
    history.replaceState(null, "", location.pathname + location.search + "#itinerary");
  } else if (useToken) token = useToken;
  if (!token) { showGate("打开你和同行人收到的私人邀请链接，就能一起写下这趟旅行。"); return; }
  if (!state) showGate("正在打开只属于你们的旅行手记…", "loading");
  let data;
  try { data = await api("/api/state", { method: "GET" }); }
  catch (err) {
    if (err.status === 401) { token = ""; localStorage.removeItem(TOKEN_KEY); showGate("这个私人链接无效或已失效，请向同行人确认最新链接。", "invalid"); }
    else if (err.offline) showGate("暂时连不上云端。检查网络后再试一次。", "retry");
    else showGate("手记暂时打不开，请稍后再试。", "retry");
    return;
  }
  state = { trip: data.trip }; currentRev = data.rev; lastSyncedAt = Date.now();
  showShell();
  setActiveTabFromHash();
  renderAll();
  setSync("synced");
  schedulePoll(3500);
}

/* ----------------------------- render all ----------------------------- */
function renderAll() {
  if (!state) return;
  renderTripMeta();
  renderDays();
  renderLedger();
  renderPhotos();
}
function renderTripMeta() {
  const t = state.trip;
  document.title = `${t.title} · 私人旅行手记`;
  $("#tripTitle").textContent = t.title;
  $("#tripSubtitle").textContent = t.subtitle;
  $("#tripIntro").textContent = t.intro;
  const a = parseYmd(t.startDate), b = parseYmd(t.endDate);
  $("#dateRange").textContent = `${a.getFullYear()}.${String(a.getMonth() + 1).padStart(2, "0")}.${String(a.getDate()).padStart(2, "0")} — ${String(b.getMonth() + 1).padStart(2, "0")}.${String(b.getDate()).padStart(2, "0")}`;
  const totalDays = Math.round((parseYmd(t.endDate) - parseYmd(t.startDate)) / 86400000) + 1;
  $("#tripLength").textContent = `${totalDays}天 · ${totalDays - 1}晚 · 三人同行`;
  $("#routeLine").innerHTML = ROUTE.map((s) => `<span class="route-stop"><span class="stop-dot"></span>${esc(s)}</span>`).join("");
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const start = parseYmd(t.startDate), end = parseYmd(t.endDate);
  const diff = Math.round((start - today) / 86400000);
  const box = $(".countdown-item");
  box.classList.remove("started");
  if (diff > 0) { $("#countdownNum").textContent = diff; $("#countdownLabel").textContent = "距出发"; box.querySelector("small").textContent = "天"; }
  else if (today >= start && today <= end) {
    const d = Math.round((today - start) / 86400000) + 1;
    box.classList.add("started"); $("#countdownNum").textContent = `第${d}天`; $("#countdownLabel").textContent = "正在旅行"; box.querySelector("small").textContent = "";
  } else {
    box.classList.add("started"); $("#countdownNum").textContent = "珍藏"; $("#countdownLabel").textContent = "旅行已结束"; box.querySelector("small").textContent = "";
  }
}

/* ------------------------------- itinerary ------------------------------- */
function renderDays() {
  if (!state) return;
  const days = state.trip.days || [];
  const cities = [...new Set(days.map((d) => d.city))];
  if (cityFilter !== "全部" && !cities.includes(cityFilter)) cityFilter = "全部";
  $("#dayFilters").innerHTML = [`<button type="button" class="filter-chip ${cityFilter === "全部" ? "active" : ""}" data-city="全部">全部行程 <span class="count">${days.length}</span></button>`]
    .concat(cities.map((c) => `<button type="button" class="filter-chip ${cityFilter === c ? "active" : ""}" data-city="${esc(c)}">${esc(c)} <span class="count">${days.filter((d) => d.city === c).length}</span></button>`)).join("");
  const filtered = days.filter((d) => cityFilter === "全部" || d.city === cityFilter);
  if (!filtered.length) {
    $("#daysList").innerHTML = `<div class="empty-state"><div class="empty-icon">${icon("route")}</div><h3>这里还没有行程</h3><p>点右上角“添加一天”，写下第一天的计划。</p></div>`;
    return;
  }
  $("#daysList").innerHTML = filtered.map((day) => {
    const theme = getTheme(day);
    const d = parseYmd(day.date);
    const index = days.findIndex((x) => x.id === day.id) + 1;
    const schedule = (day.schedule || []).map((item) => `<li><time>${esc(item.time || "")}</time><span class="dot-col"></span><span class="sched-text">${esc(item.text)}</span></li>`).join("");
    const tip = day.tip ? `<div class="tip-box"><span>${esc(day.tip)}</span></div>` : "";
    return `<article class="day-card" id="day-${esc(day.id)}" style="--city:${theme.color};--city-soft:${theme.soft}">
      <div class="day-rail">
        <span class="day-index">DAY ${String(index).padStart(2, "0")}</span>
        <span class="day-num">${String(d.getDate()).padStart(2, "0")}</span>
        <span class="day-month">${d.getMonth() + 1}月 · ${d.getFullYear()}</span>
        <span class="day-week">${weekdayOf(day.date)}</span>
        ${LUNAR[day.date] ? `<span class="lunar-tag">${esc(LUNAR[day.date])}</span>` : ""}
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
        <div class="day-bottom">${tip}<button type="button" class="day-edit" data-edit-day="${esc(day.id)}">${icon("edit")}编辑</button></div>
      </div>
    </article>`;
  }).join("");
}
function parseScheduleInput(text) {
  return String(text || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 30).map((line) => {
    let time = "", content = line;
    const m = /^(\d{1,2}[:：]\d{2})\s*[｜|]\s*(.+)$/.exec(line);
    if (m) { time = m[1].replace("：", ":"); content = m[2].trim(); }
    return { time, text: content };
  }).filter((x) => x.text);
}
function openDayModal(id = null) {
  editingDayId = id;
  const day = id ? state.trip.days.find((x) => x.id === id) : null;
  $("#dayModalEyebrow").textContent = day ? "EDIT A DAY" : "A NEW DAY";
  $("#dayModalTitle").textContent = day ? "编辑这一天" : "再记下一天";
  if (day) {
    $("#dayDate").value = day.date; $("#dayCity").value = day.city; $("#dayRoute").value = day.route || ""; $("#dayCityEn").value = day.cityEn || "";
    $("#dayTitle").value = day.title; $("#daySummary").value = day.summary || ""; $("#dayFlight").value = day.flight || ""; $("#dayHotel").value = day.hotel || "";
    $("#daySchedule").value = (day.schedule || []).map((s) => s.time ? `${s.time}｜${s.text}` : s.text).join("\n");
    $("#dayTip").value = day.tip || "";
  } else {
    const days = state.trip.days || [];
    let nextDate = days.length ? parseYmd(days[days.length - 1].date) : parseYmd(state.trip.startDate);
    nextDate.setDate(nextDate.getDate() + 1);
    $("#dayDate").value = ymdOf(nextDate); $("#dayCity").value = ""; $("#dayRoute").value = ""; $("#dayCityEn").value = "";
    $("#dayTitle").value = ""; $("#daySummary").value = ""; $("#dayFlight").value = "今日无航班"; $("#dayHotel").value = "";
    $("#daySchedule").value = ""; $("#dayTip").value = "";
  }
  $("#deleteDayBtn").classList.toggle("hidden", !day);
  $("#dayDialog").showModal();
  setTimeout(() => $(day ? "#dayTitle" : "#dayCity").focus(), 60);
}
async function submitDay(e) {
  e.preventDefault();
  const city = $("#dayCity").value.trim(), title = $("#dayTitle").value.trim();
  if (!city || !title) { toast("请填写城市和当天主题", "error"); return; }
  const day = {
    id: editingDayId || undefined,
    date: $("#dayDate").value,
    city,
    cityEn: $("#dayCityEn").value.trim(),
    route: $("#dayRoute").value.trim() || city,
    title,
    summary: $("#daySummary").value.trim(),
    flight: $("#dayFlight").value.trim(),
    hotel: $("#dayHotel").value.trim(),
    schedule: parseScheduleInput($("#daySchedule").value),
    tip: $("#dayTip").value.trim(),
  };
  const result = await mutate("saveDay", { day }, editingDayId ? "这一天已更新" : "新的一天已加入行程");
  if (result) { $("#dayDialog").close(); editingDayId = null; }
}
async function deleteCurrentDay() {
  if (!editingDayId) return;
  const day = state.trip.days.find((x) => x.id === editingDayId);
  if (!day) return;
  const attached = (state.trip.photos || []).filter((p) => p.dayId === editingDayId).length;
  const ok = await askConfirm("删除这一天的行程？", `“${day.title}”会从共享行程中移除${attached ? `，${attached} 张关联照片会变成未指定日期` : ""}。其他账目不受影响。`, "确认删除");
  if (!ok) return;
  const result = await mutate("deleteDay", { id: editingDayId }, "这一天已删除");
  if (result) { $("#dayDialog").close(); editingDayId = null; }
}

/* -------------------------------- ledger -------------------------------- */
function bigMoney(cents) {
  const text = formatCny(Math.abs(cents));
  const dot = text.lastIndexOf(".");
  const negative = cents < 0 ? "−" : "";
  if (dot < 0) return `<span class="currency-symbol">¥</span><strong>${negative}${esc(text.slice(1))}</strong>`;
  return `<span class="currency-symbol">¥</span><strong>${negative}${esc(text.slice(1, dot))}</strong><span class="cents">${esc(text.slice(dot))}</span>`;
}
function renderLedger() {
  if (!state) return;
  const t = state.trip;
  const expenses = t.expenses || [];
  const ledger = computeLedger(expenses, t.participants);
  const categories = Object.entries(ledger.categoryTotals).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const currencyChips = Object.entries(ledger.totalByCurrency).filter(([, v]) => v.cents > 0).map(([code, v]) => `<span class="currency-chip">${esc(currencyOf(code).name)} ${esc(formatMoney(v.cents, code))}</span>`).join("");
  const legend = categories.map(([name, cents]) => { const c = getCategory(name); return `<span><i style="background:${c.color}"></i>${esc(name)} ${(ledger.totalCnyCents ? cents / ledger.totalCnyCents * 100 : 0).toFixed(0)}%</span>`; }).join("");
  const bar = categories.map(([name, cents]) => `<span style="width:${Math.max(1, cents / Math.max(1, ledger.totalCnyCents) * 100).toFixed(2)}%;background:${getCategory(name).color}"></span>`).join("");
  const side = expenses.length
    ? `<div class="eyebrow">SPENDING MIX</div><p>三个人的共同花费，按类别拆开看。</p><div class="category-bar">${bar}</div><div class="category-legend">${legend}</div>`
    : `<div class="eyebrow">HOW IT WORKS</div><p>记下谁付了钱、这笔钱由谁一起分。系统会自动算出垫付、应承担和谁欠谁。</p><button type="button" class="btn btn-small" data-action="add-expense">${icon("plus")}记下第一笔</button>`;
  const peopleHtml = ledger.balances.map((p) => {
    const netClass = p.netCents > 0 ? "positive" : p.netCents < 0 ? "negative" : "zero";
    const netText = p.netCents > 0 ? `应收 ${formatCny(p.netCents)}` : p.netCents < 0 ? `应付 ${formatCny(-p.netCents)}` : "已两清";
    return `<div class="person-card" style="--person:${p.color};--person-soft:${p.soft}">
      <div class="person-head"><span class="avatar">${esc(initials(p.name))}</span><div><div class="person-name">${esc(p.name)}</div><div class="person-role">${p.netCents > 0 ? "垫付得比较多" : p.netCents < 0 ? "待还一点给同行人" : "当前不用收付"}</div></div></div>
      <div class="person-lines"><div><span>已垫付</span><b>${formatCny(p.paidCents)}</b></div><div><span>应承担</span><b>${formatCny(p.owedCents)}</b></div></div>
      <div class="net-line ${netClass}">${netText}</div>
    </div>`;
  }).join("");
  let settleHtml = "";
  if (!expenses.length) {
    settleHtml = `<div class="settled">${icon("wallet")}还没有花费。记下第一笔，谁欠谁马上算给你看。</div>`;
  } else if (!ledger.settlement.length) {
    settleHtml = `<div class="settled">${icon("check")}太棒了，三个人目前彼此两清。</div>`;
  } else {
    settleHtml = `<div class="transfer-list">` + ledger.settlement.map((tr) => {
      const from = getPerson(tr.from), to = getPerson(tr.to);
      return `<div class="transfer"><span class="from"><span class="avatar" style="background:${from.color}">${esc(initials(from.name))}</span>${esc(from.name)}</span><span class="transfer-arrow">付给${icon("arrow")}</span><span class="to"><span class="avatar" style="background:${to.color}">${esc(initials(to.name))}</span>${esc(to.name)}</span><strong>${formatCny(tr.amountCents)}</strong></div>`;
    }).join("") + `</div>`;
  }
  const catOptions = ["全部", ...CATEGORIES.map((c) => c.name)];
  const payerOptions = ["全部", ...t.participants.map((p) => p.name)];
  if (!catOptions.includes(ledgerFilters.category)) ledgerFilters.category = "全部";
  if (!payerOptions.includes(ledgerFilters.payer)) ledgerFilters.payer = "全部";
  const filterCats = normsCategorySet(expenses, "全部");
  const filtered = expenses.filter((e) => {
    if (ledgerFilters.category !== "全部" && e.category !== ledgerFilters.category) return false;
    if (ledgerFilters.payer !== "全部" && getPerson(e.payer).name !== ledgerFilters.payer) return false;
    return true;
  }).sort((a, b) => b.date.localeCompare(a.date));
  const listHtml = expenses.length ? `
    <div class="ledger-list-head">
      <h3>花费明细 <small>/ ${filtered.length} 笔</small></h3>
      <div class="ledger-filter">
        <select class="filter-select" id="catFilter" aria-label="按类别筛选">${catOptions.map((x) => `<option value="${esc(x)}" ${ledgerFilters.category === x ? "selected" : ""}>${x === "全部" ? "全部类别" : esc(x)}</option>`).join("")}</select>
        <select class="filter-select" id="payerFilter" aria-label="按付款人筛选">${payerOptions.map((x) => `<option value="${esc(x)}" ${ledgerFilters.payer === x ? "selected" : ""}>${x === "全部" ? "全部付款人" : esc(x) + "付款"}</option>`).join("")}</select>
      </div>
    </div>
    <div class="expenses">${filtered.length ? filtered.map(expenseRow).join("") : `<div class="empty-ledger"><h3>这个筛选下没有账目</h3><p>换一个类别或付款人看看。</p></div>`}</div>
    <p class="rate-footnote">总花费按每笔记账时的汇率折算为人民币；外币金额仅作原始金额保留。分摊除不尽时，余下的 1 分按名单顺序记给前一位。</p>` : `
    <div class="ledger-list-head"><h3>花费明细</h3></div>
    <div class="empty-ledger"><div class="empty-icon">${icon("wallet")}</div><h3>第一笔，从今天开始记</h3><p>机票、酒店、一顿饭或一瓶水都可以。选好付款人和谁一起分摊，欠款会自己算出来。</p><button type="button" class="btn btn-coral" data-action="add-expense">${icon("plus")}记下第一笔花费</button></div>`;
  $("#ledgerContent").innerHTML = `
    <div class="total-card">
      <div>
        <div class="eyebrow">TOTAL SPENT · 总花费</div>
        <div class="total-amount">${bigMoney(ledger.totalCnyCents)}</div>
        <p class="total-meta">共 ${expenses.length} 笔花费 · 折算为人民币 · 三人同行</p>
        ${currencyChips ? `<div class="currency-chips">${currencyChips}</div>` : ""}
      </div>
      <div class="total-side">${side}</div>
    </div>
    <div class="section-mini-title">三个人的账 <small>已垫付 − 应承担 = 应收 / 应付</small></div>
    <div class="people-grid">${peopleHtml}</div>
    <div class="settle-panel">
      <div class="panel"><h3>这样结清最简单</h3><p class="panel-sub">只显示最少的转账步骤。“甲付给乙”即甲把欠款转给乙。</p>${settleHtml}</div>
      <div class="panel guide"><h3>记账小提示</h3><p>• 付款人是实际掏钱的人；分摊人是一起承担这笔钱的人。</p><p>• 只给某一人买的东西，只勾那一个人。</p><p>• 姐姐在手机上记一笔，你的页面几秒内就会同步。</p></div>
    </div>
    ${listHtml}`;
}
function normsCategorySet(expenses) { return new Set(["全部", ...expenses.map((e) => e.category)]); }
function expenseRow(e) {
  const c = getCategory(e.category), p = getPerson(e.payer);
  const allIds = state.trip.participants.map((x) => x.id);
  const split = e.splitBetween || [];
  const splitText = split.length === allIds.length && allIds.every((id) => split.includes(id)) ? `${split.length}人均摊` : `${split.map((id) => getPerson(id).name).join("、") || "未指定"}分摊`;
  const originalCents = Math.round(Number(e.amount) * 100);
  const sub = e.currency === "CNY" ? "人民币" : `≈ ${formatCny(e.cnyCents)}`;
  return `<div class="expense-row" data-expense-id="${esc(e.id)}" style="--cat:${c.color};--cat-soft:${c.soft};--payer:${p.color};--payer-soft:${p.soft}">
    <div class="cat-icon">${esc(c.glyph)}</div>
    <div class="expense-main"><div class="expense-title">${esc(e.title)}</div>${e.note ? `<div class="expense-note">${esc(e.note)}</div>` : ""}</div>
    <div class="expense-meta"><span>${esc(dateShort(e.date))}</span><span class="payer-chip">${esc(p.name)}付</span><span>${esc(splitText)}</span></div>
    <div class="expense-amount"><b>${esc(formatMoney(originalCents, e.currency))}</b><small>${esc(sub)}</small></div>
    <div class="expense-actions"><button type="button" class="icon-btn" data-edit-expense="${esc(e.id)}" aria-label="编辑这笔花费">${icon("edit")}</button><button type="button" class="icon-btn" data-delete-expense="${esc(e.id)}" aria-label="删除这笔花费">${icon("trash")}</button></div>
  </div>`;
}
function renderExpenseCategories() {
  $("#categoryPicker").innerHTML = CATEGORIES.map((c) => `<button type="button" class="cat-pick ${selectedCategory === c.name ? "active" : ""}" data-cat="${esc(c.name)}" style="--cat:${c.color};--cat-soft:${c.soft}"><i></i>${esc(c.name)}</button>`).join("");
}
function fillPeopleControls(selectedPayer, selectedSplit) {
  const people = state.trip.participants;
  $("#expensePayer").innerHTML = people.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("");
  $("#expensePayer").value = selectedPayer || people[0].id;
  const split = selectedSplit && selectedSplit.length ? selectedSplit : people.map((p) => p.id);
  $("#splitPicker").innerHTML = people.map((p) => `<label class="split-person ${split.includes(p.id) ? "checked" : ""}" style="--person:${p.color};--person-soft:${p.soft}"><input type="checkbox" value="${esc(p.id)}" ${split.includes(p.id) ? "checked" : ""}><span class="avatar" style="background:${p.color}">${esc(initials(p.name))}</span><span>${esc(p.name)}</span><span class="checkmark">${icon("check")}</span></label>`).join("");
}
function updateExpensePreview() {
  const currency = $("#expenseCurrency").value;
  const amount = parseFloat($("#expenseAmount").value);
  const rate = currency === "CNY" ? 1 : parseFloat($("#expenseRate").value);
  const split = $$("#splitPicker input:checked").map((x) => x.value);
  if (!Number.isFinite(amount) || amount <= 0) { $("#splitPreview").textContent = "填上金额，就知道每个人该出多少。"; return; }
  if (currency !== "CNY" && (!Number.isFinite(rate) || rate <= 0)) { $("#splitPreview").textContent = "请填上这一天的换汇汇率。"; return; }
  if (!split.length) { $("#splitPreview").innerHTML = `<b>请至少勾一位分摊人。</b>`; return; }
  const preview = previewExpense({ amount, currency, rate, splitBetween: split });
  if (!preview) { $("#splitPreview").textContent = "请检查金额与汇率。"; return; }
  const shareText = split.map((id) => `${getPerson(id).name} ${formatCny(preview.shares[id])}`).join(" · ");
  $("#splitPreview").innerHTML = `折合人民币 <b>${formatCny(preview.cnyCents)}</b>　${split.length === 1 ? "由一人承担" : "分摊：" + esc(shareText)}`;
}
function openExpenseModal(id = null) {
  editingExpenseId = id;
  const exp = id ? state.trip.expenses.find((e) => e.id === id) : null;
  const today = new Date(); const todayStr = ymdOf(today);
  const fallbackDate = todayStr >= state.trip.startDate && todayStr <= state.trip.endDate ? todayStr : state.trip.startDate;
  $("#expenseModalEyebrow").textContent = exp ? "EDIT AN EXPENSE" : "ADD AN EXPENSE";
  $("#expenseModalTitle").textContent = exp ? "修改这笔花费" : "记一笔花费";
  $("#deleteExpenseBtn").classList.toggle("hidden", !exp);
  $("#expenseCurrency").innerHTML = Object.entries(CURRENCY_META).map(([code, m]) => `<option value="${code}">${code} · ${esc(m.name)}</option>`).join("");
  selectedCategory = exp?.category || "餐饮";
  renderExpenseCategories();
  $("#expenseTitle").value = exp?.title || "";
  $("#expenseDate").value = exp?.date || fallbackDate;
  if (exp) {
    $("#expenseAmount").value = exp.amount; $("#expenseCurrency").value = exp.currency; $("#expenseRate").value = exp.rate;
  } else {
    $("#expenseAmount").value = ""; $("#expenseCurrency").value = "MYR";
    $("#expenseRate").value = state.trip.rates?.["MYR"] || 1.69;
  }
  fillPeopleControls(exp?.payer || state.trip.participants[0].id, exp?.splitBetween || state.trip.participants.map((p) => p.id));
  $("#expenseNote").value = exp?.note || "";
  syncRateLock(); updateExpensePreview();
  $("#expenseDialog").showModal();
  setTimeout(() => $(exp ? "#expenseAmount" : "#expenseTitle").focus(), 60);
}
function syncRateLock() {
  const isCny = $("#expenseCurrency").value === "CNY";
  const rate = $("#expenseRate");
  rate.readOnly = isCny;
  if (isCny) rate.value = "1";
  const code = $("#expenseCurrency").value;
  $("#rateHint").textContent = isCny ? "人民币记账：金额直接计入总账。" : `参考默认：1 ${code} ≈ ${state.trip.rates?.[code] || ""} 人民币。请按实际入账汇率修改，保存后固定在这笔账里。`;
}
async function submitExpense(e) {
  e.preventDefault();
  const amount = parseFloat($("#expenseAmount").value);
  const currency = $("#expenseCurrency").value;
  const rate = currency === "CNY" ? 1 : parseFloat($("#expenseRate").value);
  const title = $("#expenseTitle").value.trim();
  if (!title) { toast("请填写消费项目", "error"); return; }
  if (!Number.isFinite(amount) || amount <= 0) { toast("请输入正确的正数金额", "error"); return; }
  if (!Number.isFinite(rate) || rate <= 0) { toast("请输入正确的汇率", "error"); return; }
  const splitBetween = $$("#splitPicker input:checked").map((x) => x.value);
  if (!splitBetween.length) { toast("请至少选择一位分摊人", "error"); return; }
  const expense = {
    id: editingExpenseId || undefined, title, category: selectedCategory, date: $("#expenseDate").value,
    amount, currency, rate, payer: $("#expensePayer").value, splitBetween, note: $("#expenseNote").value.trim(),
  };
  const result = await mutate("saveExpense", { expense }, editingExpenseId ? "这笔花费已更新" : "已记入共享账本");
  if (result) { $("#expenseDialog").close(); editingExpenseId = null; }
}
async function deleteExpenseById(id) {
  const exp = state.trip.expenses.find((e) => e.id === id); if (!exp) return;
  const ok = await askConfirm("删除这笔花费？", `“${exp.title}” ${formatMoney(Math.round(exp.amount * 100), exp.currency)} 删除后，总花费、分摊和欠款都会立即重算，无法恢复。`, "确认删除");
  if (!ok) return;
  const result = await mutate("deleteExpense", { id }, "这笔花费已删除");
  if (result && editingExpenseId === id) { $("#expenseDialog").close(); editingExpenseId = null; }
}

/* ------------------------------- people ------------------------------- */
function openPeopleModal() {
  $("#peopleInputs").innerHTML = state.trip.participants.map((p) => `<label class="people-input-row" style="--person:${p.color}"><span class="avatar" style="background:${p.color}">${esc(initials(p.name))}</span><input type="text" data-person-id="${esc(p.id)}" maxlength="12" value="${esc(p.name)}" aria-label="同行人名字"><small>共享名单</small></label>`).join("");
  $("#peopleDialog").showModal();
}
async function submitPeople(e) {
  e.preventDefault();
  const participants = state.trip.participants.map((p) => ({ id: p.id, name: $(`[data-person-id="${p.id}"]`, $("#peopleInputs")).value.trim() }));
  if (participants.some((p) => !p.name)) { toast("名字不能为空", "error"); return; }
  if (new Set(participants.map((p) => p.name)).size !== participants.length) { toast("三个人的名字不能重复", "error"); return; }
  const result = await mutate("updateParticipants", { participants }, "同行人的名字已更新");
  if (result) $("#peopleDialog").close();
}

/* -------------------------------- photos -------------------------------- */
function renderPhotos() {
  if (!state) return;
  const photos = (state.trip.photos || []).slice().sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
  const days = state.trip.days || [];
  const dayMap = new Map(days.map((d, i) => [d.id, { day: d, index: i + 1 }]));
  if (!photos.length) {
    $("#photoContent").innerHTML = `<div class="empty-photos"><div class="empty-icon">${icon("camera")}</div><h3>相册还在等第一帧光</h3><p>选一张旅途里的照片上传，给它选个日子、写下地点和一句备注。之后可以随时补，也可以按地点重新翻看。</p><button type="button" class="btn btn-coral" data-action="add-photo">${icon("plus")}上传第一张照片</button></div>`;
    return;
  }
  const groupsMap = new Map();
  for (const photo of photos) {
    let key, label, sub = "", color = "#C36A4C", order = 9999;
    if (photoGroupMode === "location") {
      key = (photo.location || "").trim() || "未标记地点";
      label = key; sub = `${photos.filter((p) => ((p.location || "").trim() || "未标记地点") === key).length} 张`;
    } else {
      key = photo.dayId || "unassigned";
      const info = dayMap.get(key);
      if (info) { label = `${dateShort(info.day.date)} · ${weekdayOf(info.day.date)} · ${info.day.city}`; color = getTheme(info.day).group; order = info.index; sub = info.day.title; }
      else { label = "未指定日期"; sub = "等一个旅行中的日子"; order = 9999; color = "#8A8578"; }
    }
    if (!groupsMap.has(key)) groupsMap.set(key, { key, label, sub, color, order, photos: [] });
    groupsMap.get(key).photos.push(photo);
  }
  const groups = [...groupsMap.values()].sort((a, b) => photoGroupMode === "day" ? a.order - b.order : b.photos.length - a.photos.length || a.label.localeCompare(b.label, "zh-CN"));
  $("#photoContent").innerHTML = `
    <div class="photo-toolbar">
      <div class="view-toggle" role="group" aria-label="照片归类方式"><button type="button" data-photo-mode="day" class="${photoGroupMode === "day" ? "active" : ""}">按天翻看</button><button type="button" data-photo-mode="location" class="${photoGroupMode === "location" ? "active" : ""}">按地点找寻</button></div>
      <span class="photo-count">共 ${photos.length} 张 · 都已私密保存</span>
    </div>
    <div class="photo-groups">${groups.map((g) => `<section class="photo-group" style="--group-color:${g.color}">
      <div class="photo-group-head">${photoGroupMode === "day" ? `<span class="group-index">${g.order < 9999 ? String(g.order).padStart(2, "0") : "—"}</span>` : icon("pin")}<h3>${esc(g.label)}</h3><p>${esc(g.sub)}</p></div>
      <div class="photo-grid">${g.photos.map((photo) => `<button type="button" class="photo-card" data-photo-id="${esc(photo.id)}" aria-label="查看照片：${esc(photo.caption || "旅行照片")}">
        <span class="photo-image-wrap"><span class="photo-placeholder">${icon("image")}</span><img data-photo-src="${esc(photo.id)}" alt="${esc(photo.caption || "旅行照片")}" loading="lazy" decoding="async"></span>
        <span class="photo-caption">${photo.caption ? `<b>${esc(photo.caption)}</b>` : `<b>轻轻记一笔，留住这一刻</b>`}<small>${icon("pin")}${esc(photo.location || "未标记地点")}</small></span>
      </button>`).join("")}</div>
    </section>`).join("")}</div>`;
  hydratePhotoImages();
}
async function fetchPhotoUrl(pid, force = false) {
  if (!force && photoUrls.has(pid)) return photoUrls.get(pid);
  const data = await api(`/api/media?pid=${encodeURIComponent(pid)}`, { method: "GET" });
  photoUrls.set(pid, data.url);
  return data.url;
}
async function hydratePhotoImages() {
  const imgs = $$("#photoContent img[data-photo-src]");
  await Promise.all(imgs.map(async (img) => {
    const pid = img.dataset.photoSrc;
    try {
      const url = await fetchPhotoUrl(pid);
      img.addEventListener("load", () => { img.classList.add("loaded"); img.parentElement.classList.add("loaded"); }, { once: true });
      img.addEventListener("error", async () => {
        if (!img.dataset.retried) {
          img.dataset.retried = "1";
          try { const fresh = await fetchPhotoUrl(pid, true); img.src = fresh; } catch (_) {}
        }
      }, { once: true });
      img.src = url;
    } catch (_) { /* 占位图会保留 */ }
  }));
}
function populatePhotoDaySelect(select, selectedId = "") {
  const days = state.trip.days || [];
  select.innerHTML = `<option value="">不指定日期</option>` + days.map((d) => `<option value="${esc(d.id)}">${esc(dateShort(d.date))} ${weekdayOf(d.date)} · ${esc(d.city)}｜${esc(d.title)}</option>`).join("");
  select.value = selectedId || "";
}
function openPhotoUpload() {
  if (!state.trip.days.length) { toast("先在行程里添加一天，再归类照片", "error"); return; }
  clearPhotoPick();
  $("#photoUploadForm").reset();
  populatePhotoDaySelect($("#photoDay"), state.trip.days[0].id);
  $("#photoLocation").value = state.trip.days[0].city || "";
  $("#uploadProgress").classList.add("hidden");
  $("#progressBar").style.width = "0%";
  $("#uploadSubmitBtn").disabled = false;
  $("#photoUploadDialog").showModal();
}
function clearPhotoPick() {
  for (const u of pickUrls) URL.revokeObjectURL(u);
  pickUrls = []; selectedFiles = [];
  const list = $("#photoPickList"); if (list) { list.innerHTML = ""; list.classList.add("hidden"); }
}
function pickFiles(fileList) {
  const files = Array.from(fileList || []).filter((f) => f.type.startsWith("image/"));
  if (!files.length) { toast("请选择 JPG / PNG / WebP 照片", "error"); return; }
  clearPhotoPick();
  selectedFiles = files.slice(0, 20);
  const list = $("#photoPickList");
  list.innerHTML = selectedFiles.map((f, i) => { const url = URL.createObjectURL(f); pickUrls.push(url); return `<div class="photo-pick" title="${esc(f.name)}"><img src="${url}" alt="待上传预览"><span>${i + 1}</span></div>`; }).join("");
  list.classList.remove("hidden");
}
function compressImage(file, maxDim = 1600, quality = 0.8) {
  return new Promise((resolve, reject) => {
    createImageBitmap(file, { imageOrientation: "from-image" }).then((bitmap) => {
      try {
        const ratio = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
        const w = Math.max(1, Math.round(bitmap.width * ratio)), h = Math.max(1, Math.round(bitmap.height * ratio));
        const canvas = document.createElement("canvas"); canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext("2d"); ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, w, h); ctx.drawImage(bitmap, 0, 0, w, h);
        if (bitmap.close) bitmap.close();
        canvas.toBlob((blob) => {
          if (!blob) return reject(new Error("这张照片无法压缩，请换成 JPG / PNG 再试"));
          resolve({ blob, width: w, height: h, bytes: blob.size });
        }, "image/jpeg", quality);
      } catch (err) { if (bitmap.close) bitmap.close(); reject(err); }
    }).catch(() => reject(new Error("这张照片无法读取，请换成 JPG / PNG 再试")));
  });
}
async function submitPhotoUpload(e) {
  e.preventDefault();
  if (uploadBusy) return;
  if (!selectedFiles.length) { toast("请先选择至少一张照片", "error"); return; }
  const dayId = $("#photoDay").value, location = $("#photoLocation").value.trim(), caption = $("#photoCaption").value.trim();
  if (!dayId) { toast("请选择照片所属的那一天", "error"); return; }
  uploadBusy = true; $("#uploadSubmitBtn").disabled = true;
  const progress = $("#uploadProgress"); progress.classList.remove("hidden");
  let uploaded = 0, failedMsg = "";
  try {
    for (let i = 0; i < selectedFiles.length; i++) {
      const file = selectedFiles[i];
      $("#progressText").textContent = `正在处理第 ${i + 1} / ${selectedFiles.length} 张：${file.name}`;
      $("#progressBar").style.width = `${Math.round((uploaded / selectedFiles.length) * 100)}%`;
      let compressed;
      try { compressed = await compressImage(file); }
      catch (err) { failedMsg = err.message; break; }
      $("#progressText").textContent = `正在上传第 ${i + 1} / ${selectedFiles.length} 张，请别关闭…`;
      try {
        const query = new URLSearchParams({ baseRev: String(currentRev), dayId, location, caption }).toString();
        const data = await api("/api/photo-binary?" + query, { method: "POST", rawBody: compressed.blob });
        applyState(data); uploaded += 1;
      } catch (err) {
        if (err.status === 401) { onAuthLost(); return; }
        failedMsg = err.status === 409 ? "姐姐刚更新了内容，请关掉后重新上传剩下几张" : (err.message || "上传失败");
        if (err.status === 409) await refreshState({ silent: true });
        break;
      }
    }
    $("#progressBar").style.width = "100%";
    if (uploaded === selectedFiles.length) {
      $("#progressText").textContent = `已收好 ${uploaded} 张照片`;
      toast(`已把 ${uploaded} 张照片放进共享相册`);
      setTimeout(() => { if ($("#photoUploadDialog").open) $("#photoUploadDialog").close(); }, 350);
    } else if (uploaded > 0) {
      toast(`已上传 ${uploaded} 张，还有 ${selectedFiles.length - uploaded} 张未成功：${failedMsg}`, "error");
      selectedFiles = selectedFiles.slice(uploaded);
    } else toast(failedMsg || "上传失败，请重试", "error");
  } finally {
    uploadBusy = false; $("#uploadSubmitBtn").disabled = false;
  }
}
async function openPhotoView(id) {
  const photo = state.trip.photos.find((p) => p.id === id); if (!photo) return;
  editingPhotoId = id;
  $("#photoViewImg").removeAttribute("src");
  populatePhotoDaySelect($("#photoMetaDay"), photo.dayId || "");
  $("#photoMetaLocation").value = photo.location || ""; $("#photoMetaCaption").value = photo.caption || "";
  $("#photoViewDialog").showModal();
  try { $("#photoViewImg").src = await fetchPhotoUrl(id); } catch (_) { toast("这张照片的地址暂时取不到", "error"); }
}
async function submitPhotoMeta(e) {
  e.preventDefault(); if (!editingPhotoId || isMutating) return;
  const result = await mutate("savePhotoMeta", { id: editingPhotoId, dayId: $("#photoMetaDay").value, location: $("#photoMetaLocation").value.trim(), caption: $("#photoMetaCaption").value.trim() }, "这张照片的备注已更新");
  if (result) { $("#photoViewDialog").close(); editingPhotoId = null; }
}
async function deleteCurrentPhoto() {
  if (!editingPhotoId || isMutating) return;
  const photo = state.trip.photos.find((p) => p.id === editingPhotoId); if (!photo) return;
  const ok = await askConfirm("删除这张照片？", `照片${photo.caption ? "“" + photo.caption + "”" : ""}会从共享相册移除，并一起删除云端文件。删除后无法恢复。`, "确认删除");
  if (!ok) return;
  isMutating = true; setSync("syncing");
  try {
    const data = await api("/api/delete-photo", { method: "POST", body: JSON.stringify({ baseRev: currentRev, id: editingPhotoId }) });
    photoUrls.delete(editingPhotoId); applyState(data); toast("照片已删除"); $("#photoViewDialog").close(); editingPhotoId = null;
  } catch (err) {
    if (err.status === 401) { onAuthLost(); return; }
    if (err.status === 409) { toast(err.message, "error"); await refreshState({ silent: true }); }
    else toast(err.message || "删除失败，请重试", "error");
    setSync("synced");
  } finally { isMutating = false; }
}

/* ------------------------------- sharing ------------------------------- */
function inviteLink() {
  let path = location.pathname.replace(/index\.html$/, "");
  if (!path.endsWith("/")) path += "/";
  return location.origin + path + "#k=" + encodeURIComponent(token);
}
function openShare() {
  $("#shareLinkInput").value = inviteLink();
  $("#shareStatus").textContent = "姐姐用手机或电脑打开同一个链接，就能和你看同一份实时内容。";
  $("#nativeShareBtn").style.display = navigator.share ? "" : "none";
  $("#shareDialog").showModal();
}
async function copyShare() {
  const input = $("#shareLinkInput"); const text = inviteLink();
  try { await navigator.clipboard.writeText(text); }
  catch (_) { input.focus(); input.select(); document.execCommand("copy"); }
  $("#shareStatus").textContent = "已复制。把它私聊发给姐姐就可以一起编辑了。";
  $("#copyShareBtn").textContent = "已复制 ✓";
  setTimeout(() => { $("#copyShareBtn").textContent = "复制链接"; }, 1800);
}
async function nativeShare() {
  try { await navigator.share({ title: "南洋十日 · 私人旅行手记", text: "一起看我们的马来西亚行程、账本和相册：", url: inviteLink() }); } catch (_) {}
}
async function rotateLink() {
  if (isMutating) return;
  const ok = await askConfirm("重新生成私人链接？", "旧链接会立刻失效，姐姐需要打开你发的新链接。你们已经写下的行程、账本和照片都不会丢。", "生成新链接");
  if (!ok) return;
  isMutating = true; setSync("syncing");
  try {
    const data = await api("/api/rotate", { method: "POST", body: JSON.stringify({ baseRev: currentRev }) });
    token = data.token; currentRev = data.rev; localStorage.setItem(TOKEN_KEY, token);
    $("#shareLinkInput").value = inviteLink();
    $("#shareStatus").textContent = "旧链接已失效。现在把新链接发给姐姐，她需要用这个新链接重新进入。";
    toast("新链接已生成，旧链接已失效"); setSync("synced");
  } catch (err) {
    if (err.status === 401) { onAuthLost(); return; }
    if (err.status === 409) { toast(err.message, "error"); await refreshState({ silent: true }); }
    else toast(err.message || "生成失败，请重试", "error");
    setSync("synced");
  } finally { isMutating = false; }
}

/* ----------------------------- confirm dialog ----------------------------- */
function askConfirm(title, text, okText = "确认") {
  if (confirmResolver) { confirmResolver(false); confirmResolver = null; }
  $("#confirmTitle").textContent = title; $("#confirmText").textContent = text; $("#confirmOk").textContent = okText;
  $("#confirmCancel").textContent = "再想想";
  $("#confirmDialog").showModal();
  return new Promise((resolve) => { confirmResolver = resolve; });
}
function resolveConfirm(value) {
  if ($("#confirmDialog").open) $("#confirmDialog").close();
  if (confirmResolver) { const r = confirmResolver; confirmResolver = null; r(value); }
}

/* ------------------------------ events / tabs ------------------------------ */
function setActiveTabFromHash() {
  const raw = (location.hash || "#itinerary").replace(/^#\/?/, "");
  const tab = ["itinerary", "ledger", "photos"].includes(raw) ? raw : "itinerary";
  activeTab = tab;
  for (const view of $$(".view")) view.classList.toggle("hidden", view.id !== "view-" + tab);
  for (const link of $$(".tab-link")) link.classList.toggle("active", link.dataset.tab === tab);
}
function closeAllDialogs() { for (const d of $$("dialog[open]")) d.close(); }
function bindEvents() {
  window.addEventListener("hashchange", () => {
    const h = location.hash || "";
    if (/^#(?:k|invite)=/.test(h)) { boot(); return; }
    setActiveTabFromHash();
    window.scrollTo({ top: 0, behavior: "smooth" });
  });
  document.addEventListener("visibilitychange", () => { if (!document.hidden && state) { clearTimeout(syncTimer); poll(); } });
  window.addEventListener("online", () => { if (state) { setSync("synced"); poll(); } });
  window.addEventListener("offline", () => setSync("offline"));
  document.addEventListener("click", (e) => {
    const closeBtn = e.target.closest("[data-close]");
    if (closeBtn) { const d = document.getElementById(closeBtn.dataset.close); if (d) d.close(); }
    if (e.target.matches("dialog.modal") && !e.target.id.includes("confirm")) e.target.close();
  });
  $("#shareTop").addEventListener("click", openShare);
  $("#copyShareBtn").addEventListener("click", copyShare);
  $("#nativeShareBtn").addEventListener("click", nativeShare);
  $("#rotateBtn").addEventListener("click", rotateLink);

  // itinerary
  $("#addDayBtn").addEventListener("click", () => openDayModal());
  $("#dayFilters").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-city]"); if (!btn) return;
    cityFilter = btn.dataset.city; renderDays();
  });
  $("#daysList").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-edit-day]"); if (btn) openDayModal(btn.dataset.editDay);
  });
  $("#dayForm").addEventListener("submit", submitDay);
  $("#deleteDayBtn").addEventListener("click", deleteCurrentDay);
  $("#dayDialog").addEventListener("close", () => { editingDayId = null; });

  // ledger
  $("#addExpenseBtn").addEventListener("click", () => openExpenseModal());
  $("#ledgerContent").addEventListener("click", (e) => {
    if (e.target.closest('[data-action="add-expense"]')) { openExpenseModal(); return; }
    const edit = e.target.closest("[data-edit-expense]"); if (edit) { openExpenseModal(edit.dataset.editExpense); return; }
    const del = e.target.closest("[data-delete-expense]"); if (del) deleteExpenseById(del.dataset.deleteExpense);
  });
  $("#ledgerContent").addEventListener("change", (e) => {
    if (e.target.id === "catFilter") { ledgerFilters.category = e.target.value; renderLedger(); }
    if (e.target.id === "payerFilter") { ledgerFilters.payer = e.target.value; renderLedger(); }
  });
  $("#categoryPicker").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-cat]"); if (!btn) return;
    selectedCategory = btn.dataset.cat; renderExpenseCategories();
  });
  $("#splitPicker").addEventListener("change", (e) => {
    const label = e.target.closest(".split-person"); if (label) label.classList.toggle("checked", e.target.checked);
    updateExpensePreview();
  });
  $("#expenseCurrency").addEventListener("change", () => {
    const code = $("#expenseCurrency").value;
    $("#expenseRate").value = code === "CNY" ? "1" : (state.trip.rates?.[code] || "");
    syncRateLock(); updateExpensePreview();
  });
  ["#expenseAmount", "#expenseRate"].forEach((sel) => $(sel).addEventListener("input", updateExpensePreview));
  $("#expenseForm").addEventListener("submit", submitExpense);
  $("#deleteExpenseBtn").addEventListener("click", () => { if (editingExpenseId) deleteExpenseById(editingExpenseId); });
  $("#expenseDialog").addEventListener("close", () => { editingExpenseId = null; });

  // people: click on "三人同行" meta item (second meta-item)
  document.querySelectorAll(".hero-meta .meta-item")[1].addEventListener("click", openPeopleModal);
  document.querySelectorAll(".hero-meta .meta-item")[1].style.cursor = "pointer";
  $("#peopleForm").addEventListener("submit", submitPeople);
  $("#peopleDialog").addEventListener("close", () => {});

  // photos
  $("#addPhotoBtn").addEventListener("click", openPhotoUpload);
  $("#photoContent").addEventListener("click", (e) => {
    if (e.target.closest('[data-action="add-photo"]')) { openPhotoUpload(); return; }
    const mode = e.target.closest("[data-photo-mode]"); if (mode) { photoGroupMode = mode.dataset.photoMode; renderPhotos(); return; }
    const card = e.target.closest("[data-photo-id]"); if (card) openPhotoView(card.dataset.photoId);
  });
  $("#photoDrop").addEventListener("click", () => $("#photoInput").click());
  $("#photoInput").addEventListener("change", (e) => { pickFiles(e.target.files); e.target.value = ""; });
  $("#photoDrop").addEventListener("dragover", (e) => { e.preventDefault(); $("#photoDrop").style.borderColor = "var(--teal)"; });
  $("#photoDrop").addEventListener("dragleave", () => { $("#photoDrop").style.borderColor = ""; });
  $("#photoDrop").addEventListener("drop", (e) => { e.preventDefault(); $("#photoDrop").style.borderColor = ""; pickFiles(e.dataTransfer.files); });
  $("#photoDay").addEventListener("change", () => { const d = state.trip.days.find((x) => x.id === $("#photoDay").value); if (d) $("#photoLocation").value = d.city || ""; });
  $("#photoUploadForm").addEventListener("submit", submitPhotoUpload);
  $("#photoUploadDialog").addEventListener("close", () => { if (!uploadBusy) clearPhotoPick(); });
  $("#photoMetaForm").addEventListener("submit", submitPhotoMeta);
  $("#deletePhotoBtn").addEventListener("click", deleteCurrentPhoto);
  $("#photoViewDialog").addEventListener("close", () => { editingPhotoId = null; const img = $("#photoViewImg"); img.removeAttribute("src"); });

  // confirm
  $("#confirmOk").addEventListener("click", () => resolveConfirm(true));
  $("#confirmCancel").addEventListener("click", () => resolveConfirm(false));
  $("#confirmDialog").addEventListener("cancel", (e) => { e.preventDefault(); resolveConfirm(false); });
  $("#confirmDialog").addEventListener("click", (e) => { if (e.target === $("#confirmDialog")) resolveConfirm(false); });
}

/* --------------------------------- start --------------------------------- */
bindEvents();
boot();
