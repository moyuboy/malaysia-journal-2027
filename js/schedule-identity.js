// 行程项身份（纯函数）：只有时间和正文都没变的行才继承旧 itemId。
// 新写、改写、改时间甚至换位置后内容不同，都是新安排；打卡不得跟着数组下标或相似文字走。

export function attachStableScheduleIds(incoming, existing) {
  const pool = Array.isArray(existing) ? existing : [];
  const used = new Set();
  return (Array.isArray(incoming) ? incoming : []).map((it) => {
    const next = { time: it.time, text: it.text };
    const match = pool.findIndex((old, index) => !used.has(index) && old
      && typeof old.itemId === "string" && old.itemId
      && old.time === next.time && old.text === next.text);
    if (match >= 0) {
      used.add(match);
      next.itemId = pool[match].itemId;
    }
    return next;
  });
}

/** 保存单日前预估服务端会清掉哪些打卡；用于把日期变化/替换计划项的后果说清楚。 */
export function scheduleCheckinImpact(existingDay, incomingDay, checkins) {
  const existing = Array.isArray(existingDay?.schedule) ? existingDay.schedule : [];
  const incoming = Array.isArray(incomingDay?.schedule) ? incomingDay.schedule : [];
  const dateChanged = Boolean(existingDay && incomingDay && existingDay.date !== incomingDay.date);
  const retained = new Set(dateChanged ? [] : incoming.map((item) => item?.itemId).filter(Boolean));
  const removedIds = new Set(existing.filter((item) => item?.itemId && !retained.has(item.itemId)).map((item) => item.itemId));
  const cleared = (Array.isArray(checkins) ? checkins : []).filter((record) => record && removedIds.has(record.itemId));
  const byStatus = { done: 0, skipped: 0, postponed: 0 };
  for (const record of cleared) if (Object.hasOwn(byStatus, record.status)) byStatus[record.status] += 1;
  return { dateChanged, removedItemCount: removedIds.size, clearedCount: cleared.length, byStatus };
}
