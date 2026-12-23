// API 通讯层（v2）：每个请求捕获当时的 reqToken（防旧请求迟到覆盖新会话），返回结构化错误码。
// 新前端统一走 /api/trips/:id/... 路径；鉴权仍只用 Authorization: Bearer <token>，token 不进 URL 路径。
export class ApiError extends Error {
  constructor(message, { status = 0, code = "UNKNOWN", offline = false } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.offline = offline;
  }
}

export function createApiClient({ baseUrl, getToken }) {
  async function request(path, { method = "GET", body, rawBody, signal } = {}) {
    const reqToken = getToken();
    if (!reqToken) throw new ApiError("缺少私人邀请链接", { status: 401, code: "NO_TOKEN" });
    const headers = { Authorization: `Bearer ${reqToken}` };
    let payload;
    if (rawBody !== undefined) {
      headers["Content-Type"] = rawBody.type || "application/octet-stream";
      payload = rawBody;
    } else if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }

    let res;
    try {
      res = await fetch(baseUrl + path, { method, headers, body: payload, signal, cache: "no-store" });
    } catch (err) {
      if (err?.name === "AbortError") throw new ApiError("操作已取消", { code: "ABORTED" });
      throw new ApiError("网络暂时不可用，请检查连接后重试", { code: "NETWORK", offline: true });
    }

    const text = await res.text().catch(() => "");
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }

    if (!res.ok) {
      const fallbackByStatus = {
        400: "提交内容不符合要求，请检查后再试",
        401: "私人邀请链接无效或已失效",
        404: "这条内容已被删除或不存在",
        405: "当前请求方式不受支持",
        409: "对方刚刚更新了内容，请刷新后再试",
        413: "内容过大，请压缩后再传",
        429: "请求太频繁，请稍后再试",
        500: "服务器开了个小差，请稍后再试",
        507: "这趟旅行的记录太大，暂时无法载入",
      };
      const message = (data && typeof data.error === "string" && data.error) || fallbackByStatus[res.status] || `请求失败（HTTP ${res.status}）`;
      throw new ApiError(message, { status: res.status, code: data?.code || `HTTP_${res.status}` });
    }
    if (!data || typeof data !== "object") throw new ApiError("服务返回了非预期的数据格式", { status: res.status, code: "BAD_JSON" });
    return { data, reqToken };
  }

  const tripPath = (tripId) => `/api/trips/${encodeURIComponent(tripId)}`;

  return {
    // 总站：空间级列表 / 新建
    listTrips: (opts = {}) => request("/api/trips", { method: "GET", signal: opts.signal }),
    createTrip: (input, opts = {}) => request("/api/trips", { method: "POST", body: input, signal: opts.signal }),

    // 单趟旅行：状态读取与写入
    getTripState: (tripId, opts = {}) => request(`${tripPath(tripId)}/state`, { method: "GET", signal: opts.signal }),
    getMediaUrl: (tripId, pid, signal) => request(`${tripPath(tripId)}/media?pid=${encodeURIComponent(pid)}`, { method: "GET", signal }),
    mutate: (tripId, baseRev, op, payload, opts = {}) => request(`${tripPath(tripId)}/mutate`, {
      method: "POST", body: { baseRev, op, payload }, signal: opts.signal,
    }),
    uploadPhoto: (tripId, baseRev, blob, meta = {}, signal) => {
      // 新客户端总是携带 date（可为空串）与 uploadedBy；不再写兼容字段 dayId。
      const query = new URLSearchParams({
        baseRev: String(baseRev),
        date: typeof meta.date === "string" ? meta.date : "",
        uploadedBy: typeof meta.uploadedBy === "string" ? meta.uploadedBy : "",
        location: meta.location || "",
        caption: meta.caption || "",
        width: meta.width ? String(meta.width) : "",
        height: meta.height ? String(meta.height) : "",
      }).toString();
      return request(`${tripPath(tripId)}/photo-binary?${query}`, { method: "POST", rawBody: blob, signal });
    },
    deletePhoto: (tripId, baseRev, id, signal) => request(`${tripPath(tripId)}/delete-photo`, {
      method: "POST", body: { baseRev, id }, signal,
    }),
    archiveTrip: (tripId, baseRev, archived, signal) => request(`${tripPath(tripId)}/archive`, {
      method: "POST", body: { baseRev, archived: !!archived }, signal,
    }),

    // 空间级：重新生成全部旅行的邀请链接
    rotateToken: (baseRev, signal) => request("/api/rotate", {
      method: "POST", body: baseRev === undefined ? {} : { baseRev }, signal,
    }),
  };
}
