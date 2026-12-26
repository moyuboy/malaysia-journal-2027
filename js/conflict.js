// 可编辑实体的内容快照（纯函数）：只覆盖用户能修改的字段，不把 updatedAt / 操作者署名
// 当作内容变化。保存前与打开弹窗时的快照比对，防止用最新全局 rev 携带旧内容覆盖别人。

export function noteSnapshot(log) {
  return JSON.stringify([typeof log?.note === "string" ? log.note : "", typeof log?.mood === "string" ? log.mood : ""]);
}

export function expenseSnapshot(expense) {
  if (!expense || typeof expense !== "object") return "";
  return JSON.stringify([
    expense.title ?? "", expense.category ?? "", expense.date ?? "", expense.amount ?? "",
    expense.currency ?? "", expense.rate ?? "", expense.payer ?? "",
    Array.isArray(expense.splitBetween) ? expense.splitBetween : [], expense.note ?? "",
  ]);
}

export function daySnapshot(day) {
  if (!day || typeof day !== "object") return "";
  return JSON.stringify([
    day.id ?? "", day.date ?? "", day.city ?? "", day.cityEn ?? "", day.route ?? "", day.title ?? "",
    day.summary ?? "", day.flight ?? "", day.hotel ?? "", day.tip ?? "",
    (Array.isArray(day.schedule) ? day.schedule : []).map((item) => [item?.itemId ?? "", item?.time ?? "", item?.text ?? ""]),
  ]);
}

export function photoMetaSnapshot(photo) {
  if (!photo || typeof photo !== "object") return "";
  return JSON.stringify([photo.id ?? "", photo.date ?? "", photo.location ?? "", photo.caption ?? ""]);
}

export function peopleSnapshot(participants) {
  if (!Array.isArray(participants)) return "";
  return JSON.stringify(participants.map((person) => [person?.id ?? "", person?.name ?? ""]));
}

/** 供测试与表单共用：按操作类型取当前实体并生成内容快照。 */
export function entitySnapshot(trip, kind, id) {
  if (!trip || typeof trip !== "object") return "";
  if (kind === "note") return noteSnapshot((trip.dayLogs || []).find((log) => log?.date === id));
  if (kind === "expense") return expenseSnapshot((trip.expenses || []).find((item) => item?.id === id));
  if (kind === "day") return daySnapshot((trip.days || []).find((item) => item?.id === id));
  if (kind === "photoMeta") return photoMetaSnapshot((trip.photos || []).find((item) => item?.id === id));
  if (kind === "people") return peopleSnapshot(trip.participants);
  return "";
}
