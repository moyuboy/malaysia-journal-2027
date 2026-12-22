// API 通信层：每个请求捕获当时的 reqToken（防旧请求迟到覆盖新会话），返回结构化错误码。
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
        413: "内容过大，请压缩后再试",
        429: "请求太频繁，请稍后再试",
      };
      // 网关拒绝时可能没有 CORS，res.ok 到达这里说明非网关拒绝或网关已回 CORS；带上状态码避免误报离线。
      const message = (data && typeof data.error === "string" && data.error) || fallbackByStatus[res.status] || `请求失败（HTTP ${res.status}）`;
      throw new ApiError(message, { status: res.status, code: data?.code || `HTTP_${res.status}` });
    }
    if (!data || typeof data !== "object") throw new ApiError("服务返回了非预期的数据格式", { status: res.status, code: "BAD_JSON" });
    return { data, reqToken };
  }

  return {
    getState: (opts) => request("/api/state", { method: "GET", signal: opts?.signal }),
    getMediaUrl: (pid, signal) => request(`/api/media?pid=${encodeURIComponent(pid)}`, { method: "GET", signal }),
    mutate: (baseRev, op, payload, signal) => request("/api/mutate", { method: "POST", body: { baseRev, op, payload }, signal }),
    uploadPhoto: (baseRev, blob, meta, signal) => {
      const query = new URLSearchParams({
        baseRev: String(baseRev),
        dayId: meta.dayId || "",
        location: meta.location || "",
        caption: meta.caption || "",
        width: meta.width ? String(meta.width) : "",
        height: meta.height ? String(meta.height) : "",
      }).toString();
      return request(`/api/photo-binary?${query}`, { method: "POST", rawBody: blob, signal });
    },
    deletePhoto: (baseRev, id, signal) => request("/api/delete-photo", { method: "POST", body: { baseRev, id }, signal }),
    rotateToken: (baseRev, signal) => request("/api/rotate", { method: "POST", body: { baseRev }, signal }),
  };
}
