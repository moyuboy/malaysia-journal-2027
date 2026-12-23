// 旅行 v2 领域纯函数：日期归属、总站排序、下一程航班、住宿提醒与每日切片。
// 无 DOM、无网络、无外部依赖；所有函数都不修改入参（返回新数组/新对象，原记录引用保持不变）。
// 日期一律使用设备本地日历："YYYY-MM-DD" 字符串只做定宽比较，不经过 UTC 解析。

export const MOODS = Object.freeze([
  Object.freeze({ id: "happy", label: "开心", emoji: "😊" }),
  Object.freeze({ id: "relaxed", label: "松弛", emoji: "😌" }),
  Object.freeze({ id: "amazed", label: "震撼", emoji: "🤩" }),
  Object.freeze({ id: "tired", label: "有点累", emoji: "😮‍💨" }),
  Object.freeze({ id: "mixed", label: "百感交集", emoji: "🥹" }),
]);

const MOOD_BY_ID = new Map(MOODS.map((mood) => [mood.id, mood]));

/** 心情稳定码 → {id,label,emoji}；未知/空/非字符串 → null。 */
export function moodOf(id) {
  return typeof id === "string" && MOOD_BY_ID.has(id) ? MOOD_BY_ID.get(id) : null;
}

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MS_PER_DAY = 86_400_000;
const FLIGHT_STATE = Object.freeze({ upcoming: "upcoming", inflight: "inflight" });

function isLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

/** 是否为真实存在、严格 YYYY-MM-DD 的日历日期（拒绝 2027-02-29、2027-04-31 等）。 */
export function isValidYmd(ymd) {
  if (typeof ymd !== "string") return false;
  const m = YMD_RE.exec(ymd);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1 || month < 1 || month > 12) return false;
  const maxDay = DAYS_IN_MONTH[month - 1] + (month === 2 && isLeapYear(year) ? 1 : 0);
  return day >= 1 && day <= maxDay;
}

/** 本地日历日期 "YYYY-MM-DD"；非法 Date 返回 ""。默认取当前时刻。 */
export function ymdLocal(date = new Date()) {
  let value = date;
  if (value == null) value = new Date();
  let dt;
  try {
    dt = value instanceof Date ? value : new Date(value);
  } catch {
    return "";
  }
  if (!(dt instanceof Date) || Number.isNaN(dt.getTime())) return "";
  const year = String(dt.getFullYear()).padStart(4, "0");
  return `${year}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
}

/** 严格 YMD → 本地零点 Date；非法返回 null。 */
export function parseYmd(ymd) {
  if (!isValidYmd(ymd)) return null;
  const year = Number(ymd.slice(0, 4));
  const month = Number(ymd.slice(5, 7));
  const day = Number(ymd.slice(8, 10));
  // 先取 2000 年再 setFullYear：避免 0–99 年被 JS 映射到 1900–1999 年。
  const dt = new Date(2000, 0, 1, 0, 0, 0, 0);
  dt.setFullYear(year, month - 1, day);
  dt.setHours(0, 0, 0, 0);
  return dt;
}

function epochDay(ymd) {
  const year = Number(ymd.slice(0, 4));
  const month = Number(ymd.slice(5, 7));
  const day = Number(ymd.slice(8, 10));
  const dt = new Date(0);
  dt.setUTCHours(0, 0, 0, 0);
  dt.setUTCFullYear(year, month - 1, day);
  return Math.round(dt.getTime() / MS_PER_DAY);
}

function ymdFromEpochDay(dayNumber) {
  const dt = new Date(dayNumber * MS_PER_DAY);
  return `${String(dt.getUTCFullYear()).padStart(4, "0")}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/** 两个 YMD 的有符号天数差：to − from（from 早于 to 为正）；任一非法 → null。 */
export function daysBetween(fromYmd, toYmd) {
  if (!isValidYmd(fromYmd) || !isValidYmd(toYmd)) return null;
  return epochDay(toYmd) - epochDay(fromYmd);
}

/**
 * 行程起止日（含两端）的全部日期；可传 trip（读 startDate/endDate）或两个 YMD。
 * 非法 / 起止颠倒 / 超过 366 天 → []。不修改入参。
 */
export function listTripDates(startOrTrip, end) {
  let startYmd = startOrTrip;
  let endYmd = end;
  if (startOrTrip && typeof startOrTrip === "object") {
    startYmd = startOrTrip.startDate;
    endYmd = startOrTrip.endDate;
  }
  if (!isValidYmd(startYmd) || !isValidYmd(endYmd) || startYmd > endYmd) return [];
  const startDay = epochDay(startYmd);
  const count = epochDay(endYmd) - startDay + 1;
  if (count < 1 || count > 366) return [];
  const dates = [];
  for (let i = 0; i < count; i += 1) dates.push(ymdFromEpochDay(startDay + i));
  return dates;
}

function tripRange(trip) {
  if (!trip || typeof trip !== "object") return null;
  const { startDate, endDate } = trip;
  if (!isValidYmd(startDate) || !isValidYmd(endDate) || startDate > endDate) return null;
  return { startDate, endDate };
}

/**
 * 旅行阶段："upcoming" | "active" | "completed" | "archived"。
 * status === "archived" 优先；否则按设备本地 today 与起止日比较（含两端为 active）。
 * trip 或起止日非法时回退 "completed"；today 非法时回退实际本地今天。
 */
export function tripPhase(trip, today = ymdLocal()) {
  if (!trip || typeof trip !== "object") return "completed";
  if (trip.status === "archived") return "archived";
  const { startDate, endDate } = trip;
  if (!isValidYmd(startDate) || !isValidYmd(endDate) || startDate > endDate) return "completed";
  const day = isValidYmd(today) ? today : ymdLocal();
  if (!day) return "completed";
  if (day < startDate) return "upcoming";
  if (day > endDate) return "completed";
  return "active";
}

const PHASE_RANK = Object.freeze({ active: 0, upcoming: 1, completed: 2, archived: 3 });

function compareCodeUnits(a, b) {
  const sa = a == null ? "" : String(a);
  const sb = b == null ? "" : String(b);
  if (sa === sb) return 0;
  return sa < sb ? -1 : 1;
}

/** 有效日期排在非法日期之前；方向 dir=1 升序、dir=-1 降序（非法日期始终在最后）。 */
function compareYmdDir(a, b, dir) {
  const av = isValidYmd(a);
  const bv = isValidYmd(b);
  if (av !== bv) return av ? -1 : 1;
  if (!av || a === b) return 0;
  return (a < b ? -1 : 1) * dir;
}

/** createdAt（ISO 字符串或毫秒数）→ 时间戳；缺失/非法 → -Infinity（降序时自然排最后）。 */
function timestampOf(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : -Infinity;
  if (typeof value !== "string" || !value) return -Infinity;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

function compareCreatedAtDesc(a, b) {
  const ta = timestampOf(a && a.createdAt);
  const tb = timestampOf(b && b.createdAt);
  if (ta === tb) return 0;
  return ta > tb ? -1 : 1;
}

function compareTripsWithinPhase(phase, a, b) {
  if (phase === "active") return compareYmdDir(a.startDate, b.startDate, -1);
  if (phase === "upcoming") return compareYmdDir(a.startDate, b.startDate, 1);
  // completed / archived：最近结束的在前
  return compareYmdDir(a.endDate, b.endDate, -1);
}

/**
 * 总站排序比较器（直接传给 Array.prototype.sort，负数表示 a 在前）：
 * active(startDate 降序) → upcoming(startDate 升序) → completed(endDate 降序) → archived(endDate 降序，最后)；
 * 同阶段同日期：createdAt 降序，再 id 按码点升序（不依赖 locale）。null/非法对象排最后。
 */
export function compareTripsForHome(a, b, today = ymdLocal()) {
  const aOk = !!a && typeof a === "object";
  const bOk = !!b && typeof b === "object";
  if (!aOk && !bOk) return 0;
  if (!aOk) return 1;
  if (!bOk) return -1;
  const phaseA = tripPhase(a, today);
  const phaseB = tripPhase(b, today);
  const rankDiff = (PHASE_RANK[phaseA] ?? 3) - (PHASE_RANK[phaseB] ?? 3);
  if (rankDiff) return rankDiff;
  const dateDiff = compareTripsWithinPhase(phaseA, a, b);
  if (dateDiff) return dateDiff;
  const createdDiff = compareCreatedAtDesc(a, b);
  if (createdDiff) return createdDiff;
  return compareCodeUnits(a.id, b.id);
}

const TIME_RE = /^(\d{1,2}):(\d{2})$/;

/** "YYYY-MM-DD" + "HH:mm"（本地钟点）→ Date；非法返回 null。 */
function parseLocalDateTime(ymd, time) {
  if (!isValidYmd(ymd) || typeof time !== "string") return null;
  const m = TIME_RE.exec(time.trim());
  if (!m) return null;
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  if (hours > 23 || minutes > 59) return null;
  const year = Number(ymd.slice(0, 4));
  const month = Number(ymd.slice(5, 7));
  const day = Number(ymd.slice(8, 10));
  const dt = new Date(2000, 0, 1, 0, 0, 0, 0);
  dt.setFullYear(year, month - 1, day);
  dt.setHours(hours, minutes, 0, 0);
  return dt;
}

/**
 * 下一程航班：按出发时间升序取第一班「尚未到达」（arr >= now）的有效航班。
 * 返回 null 或 { flight, state: "upcoming"|"inflight", dep: Date, arr: Date }：
 * - dep > now → "upcoming"；dep <= now（含已到达那一刻）→ "inflight"。
 * - 航班缺失/全部到达/全部非法 → null；confirmed / tbc 都参与。
 * - status === "archived" → null；now 的本地日期晚于 trip.endDate（已完成，仅当 endDate 有效）→ null。
 * - flight 为原对象引用；dep/arr 每次返回新的 Date。now 可为 Date 或 Date 可解析值。
 */
export function getNextFlight(trip, now = new Date()) {
  if (!trip || typeof trip !== "object" || !Array.isArray(trip.flights)) return null;
  if (trip.status === "archived") return null;
  let nowDate;
  try {
    nowDate = now instanceof Date ? now : new Date(now);
  } catch {
    return null;
  }
  const nowMs = nowDate.getTime();
  if (!Number.isFinite(nowMs)) return null;
  const nowYmd = ymdLocal(nowDate);
  if (isValidYmd(trip.endDate) && nowYmd && nowYmd > trip.endDate) return null;

  const candidates = [];
  trip.flights.forEach((flight, index) => {
    if (!flight || typeof flight !== "object") return;
    const dep = parseLocalDateTime(flight.depDate, flight.depTime);
    const arr = parseLocalDateTime(flight.arrDate, flight.arrTime);
    if (!dep || !arr) return;
    if (arr.getTime() < dep.getTime()) return; // 到达早于出发：非法，忽略
    candidates.push({ flight, dep, arr, index });
  });
  candidates.sort((x, y) => (x.dep.getTime() - y.dep.getTime())
    || (x.arr.getTime() - y.arr.getTime())
    || (x.index - y.index));
  const next = candidates.find((c) => c.arr.getTime() >= nowMs);
  if (!next) return null;
  const state = nowMs >= next.dep.getTime() ? FLIGHT_STATE.inflight : FLIGHT_STATE.upcoming;
  return { flight: next.flight, state, dep: next.dep, arr: next.arr };
}

/**
 * 尚未结束的待定住宿段：status === "pending" 且 checkOut > today（严格），按 checkIn 升序。
 * 返回数组（原 stay 对象引用），不是对象。archived 或 today > trip.endDate（已完成）→ []。
 * 起止日 / checkIn / checkOut 非法的段被忽略；today 非法时回退实际本地今天。
 */
export function getPendingStays(trip, today = ymdLocal()) {
  if (!trip || typeof trip !== "object" || !Array.isArray(trip.stays)) return [];
  if (trip.status === "archived") return [];
  const day = isValidYmd(today) ? today : ymdLocal();
  if (!day) return [];
  if (isValidYmd(trip.endDate) && day > trip.endDate) return [];
  const entries = [];
  trip.stays.forEach((stay, index) => {
    if (!stay || typeof stay !== "object" || stay.status !== "pending") return;
    if (!isValidYmd(stay.checkIn) || !isValidYmd(stay.checkOut)) return;
    if (!(stay.checkOut > day)) return;
    entries.push({ stay, index });
  });
  entries.sort((x, y) => compareYmdDir(x.stay.checkIn, y.stay.checkIn, 1)
    || compareYmdDir(x.stay.checkOut, y.stay.checkOut, 1)
    || compareCodeUnits(x.stay.id, y.stay.id)
    || (x.index - y.index));
  return entries.map((entry) => entry.stay);
}

/** 任务板旧称别名，与 getPendingStays 完全等价。 */
export const getStayPending = getPendingStays;

/** 按日期找当天计划（原对象引用）；没有/非法 → null。 */
export function findDayForDate(trip, date) {
  if (!trip || typeof trip !== "object" || !Array.isArray(trip.days) || !isValidYmd(date)) return null;
  for (const day of trip.days) {
    if (day && typeof day === "object" && day.date === date) return day;
  }
  return null;
}

function emptyProgress() {
  return { total: 0, done: 0, skipped: 0, postponed: 0, pending: 0 };
}

function emptyDayView(date) {
  return {
    date: typeof date === "string" ? date : "",
    day: null,
    items: [],
    progress: emptyProgress(),
    expenses: [],
    expenseTotalCnyCents: 0,
    photos: [],
    log: null,
  };
}

function viewAllowed(trip, date) {
  if (!trip || typeof trip !== "object" || !isValidYmd(date)) return false;
  const range = tripRange(trip);
  if (!range) return true;
  return date >= range.startDate && date <= range.endDate;
}

function buildCheckinMap(trip) {
  const byItem = new Map();
  if (!trip || !Array.isArray(trip.checkins)) return byItem;
  for (const rec of trip.checkins) {
    if (!rec || typeof rec !== "object") continue;
    const itemId = typeof rec.itemId === "string" ? rec.itemId : "";
    if (!itemId || byItem.has(itemId)) continue;
    byItem.set(itemId, rec);
  }
  return byItem;
}

const CHECKIN_STATUSES = new Set(["done", "skipped", "postponed"]);

function buildDayItems(day, checkinByItem) {
  const items = [];
  const progress = emptyProgress();
  const schedule = day && Array.isArray(day.schedule) ? day.schedule : [];
  for (const raw of schedule) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const itemId = typeof raw.itemId === "string" ? raw.itemId : "";
    const checkin = itemId && checkinByItem.has(itemId) ? checkinByItem.get(itemId) : null;
    const status = checkin && CHECKIN_STATUSES.has(checkin.status) ? checkin.status : "pending";
    items.push({
      ...raw,
      itemId,
      time: typeof raw.time === "string" ? raw.time : "",
      text: typeof raw.text === "string" ? raw.text : "",
      checkin,
      status,
      by: checkin && typeof checkin.by === "string" ? checkin.by : "",
      at: checkin && typeof checkin.at === "string" ? checkin.at : "",
    });
    progress.total += 1;
    progress[status] += 1;
  }
  return { items, progress };
}

/** 每条账目对总花费的贡献（分）：与账本同口径，四舍五入到分、忽略非正/非安全整数。 */
function expenseCents(expense) {
  if (!expense || typeof expense !== "object") return 0;
  const cents = Math.round(Number(expense.cnyCents));
  if (!Number.isFinite(cents) || cents <= 0 || !Number.isSafeInteger(cents)) return 0;
  return cents;
}

/**
 * 每日页切片（纯读取，不判断写权限；写权限/相对日由调用方按 today 决定）。
 * 返回 { date, day, items, progress, expenses, expenseTotalCnyCents, photos, log }：
 * - date 回显字符串入参（非字符串 → ""）；trip 非法、日期非真实 YMD 或（起止日有效时）超出区间 → 空默认。
 * - 区间内任意真实日期都可用；没有计划日也有花费/照片/小记切片。
 * - items：{...schedule项, itemId, time, text, checkin|null, status, by, at}；checkin 按 itemId 匹配。
 *   status ∈ "done"|"skipped"|"postponed"|"pending"；progress = {total,done,skipped,postponed,pending}。
 * - expenses：当日账目（原对象），按 createdAt 降序（同时间保持原顺序）；expenseTotalCnyCents 为其 cnyCents 之和。
 * - photos：原数组顺序筛选。显式非空 p.date 优先；否则 legacy p.date 为空时，仅 p.dayId === 当日计划 id 归入本日。
 * - log：dayLogs 中 date 相等的首条（原对象）或 null。
 */
export function getDayView(trip, date) {
  if (!viewAllowed(trip, date)) return emptyDayView(date);
  const day = findDayForDate(trip, date);
  const { items, progress } = buildDayItems(day, buildCheckinMap(trip));

  const expenseEntries = [];
  if (Array.isArray(trip.expenses)) {
    trip.expenses.forEach((expense, index) => {
      if (expense && typeof expense === "object" && expense.date === date) {
        expenseEntries.push({ expense, index });
      }
    });
  }
  expenseEntries.sort((x, y) => compareCreatedAtDesc(x.expense, y.expense) || (x.index - y.index));
  const expenses = expenseEntries.map((entry) => entry.expense);
  let expenseTotalCnyCents = 0;
  for (const expense of expenses) expenseTotalCnyCents += expenseCents(expense);

  const photos = [];
  if (Array.isArray(trip.photos)) {
    const dayId = day && typeof day.id === "string" && day.id ? day.id : "";
    for (const photo of trip.photos) {
      if (!photo || typeof photo !== "object") continue;
      const explicitDate = typeof photo.date === "string" && photo.date ? photo.date : "";
      const effectiveDate = explicitDate || (dayId && photo.dayId === dayId ? date : "");
      if (effectiveDate === date) photos.push(photo);
    }
  }

  let log = null;
  if (Array.isArray(trip.dayLogs)) {
    for (const entry of trip.dayLogs) {
      if (entry && typeof entry === "object" && entry.date === date) {
        log = entry;
        break;
      }
    }
  }

  return { date, day, items, progress, expenses, expenseTotalCnyCents, photos, log };
}

/** 某日打卡进度汇总（与 getDayView(...).progress 同口径）；非法/区间外 → 全 0。 */
export function summarizeDayProgress(trip, date) {
  if (!viewAllowed(trip, date)) return emptyProgress();
  const day = findDayForDate(trip, date);
  return buildDayItems(day, buildCheckinMap(trip)).progress;
}

/**
 * 从当前 trip 数据现算的摘要（不信任 stats 时使用）：
 * { expenseCount, photoCount, totalCnyCents, flightCount, pendingStays }。
 * expenseCount/photoCount/flightCount 为数组长度；pendingStays 为所有 status === "pending" 的住宿段数。
 */
export function computeTripSummary(trip) {
  const t = trip && typeof trip === "object" ? trip : {};
  const expenses = Array.isArray(t.expenses) ? t.expenses : [];
  const photos = Array.isArray(t.photos) ? t.photos : [];
  const flights = Array.isArray(t.flights) ? t.flights : [];
  const stays = Array.isArray(t.stays) ? t.stays : [];
  let totalCnyCents = 0;
  for (const expense of expenses) totalCnyCents += expenseCents(expense);
  let pendingStays = 0;
  for (const stay of stays) {
    if (stay && typeof stay === "object" && stay.status === "pending") pendingStays += 1;
  }
  return {
    expenseCount: expenses.length,
    photoCount: photos.length,
    totalCnyCents,
    flightCount: flights.length,
    pendingStays,
  };
}

/**
 * 总花费/照片数等：优先采用服务器 stats 的 expenseCount/photoCount/totalCnyCents
 * （字段为有限非负数时逐项采用），缺失或非法的字段回退到从 arrays 现算的值。
 * 返回只含这三个字段的新对象。
 */
export function tripStats(trip) {
  const summary = computeTripSummary(trip);
  const server = trip && typeof trip === "object" && trip.stats && typeof trip.stats === "object" ? trip.stats : null;
  const usable = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
  const pick = (key) => (server && usable(server[key]) ? server[key] : summary[key]);
  return {
    expenseCount: pick("expenseCount"),
    photoCount: pick("photoCount"),
    totalCnyCents: pick("totalCnyCents"),
  };
}
