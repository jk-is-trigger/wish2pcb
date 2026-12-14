/**
 * wish2pcb / src/bridge.js
 * ---------------------------------------------------------------------------
 * 嘉立创EDA专业版（EasyEDA Pro）本地桥客户端。
 *
 * 桥（run-api-gateway 扩展 + bridge-server）在 49620-49629 端口区间里挑一个
 * 可用端口监听，两边靠 `/health` 返回的 `service: "easyeda-bridge"` 互相识别。
 * 本模块负责：
 *   1. 扫描端口区间，找到真正属于 easyeda-bridge 的那个端口；
 *   2. GET  /health   查状态（含 EDA 客户端是否已连接）；
 *   3. POST /execute  把一段 JS 代码丢进 EDA 的浏览器运行时执行并取回 result。
 *
 * 约定：`execute()` 只接受「带 return 的代码字符串」，因为桥只在代码里出现
 * return 时才能把结果回传；console.log 不会被采集。
 */

/** 桥端口扫描区间起点 */
export const PORT_START = 49620;
/** 桥端口扫描区间终点 */
export const PORT_END = 49629;
/** 桥的健康检查里用于确认身份的固定字段值 */
export const SERVICE_ID = 'easyeda-bridge';

/** 默认请求超时（毫秒）。自动布线一类长任务由调用方显式传更大的值。 */
const DEFAULT_TIMEOUT_MS = 30_000;

/** 上一次探测到的端口，命中后可以直接复用，省掉一轮 10 个端口的扫描 */
let cachedPort = null;

/**
 * 生成端口的 HTTP 基地址。
 * @param {number} port
 * @returns {string}
 */
function baseUrl(port) {
  return `http://127.0.0.1:${port}`;
}

/**
 * 带超时的 fetch + JSON 解析。
 * 非 2xx 时读取响应体并抛出——桥的错误信息通常写在 body 里，
 * 直接抛 HTTP 状态会把真正的失败原因藏掉。
 *
 * @param {string} url
 * @param {RequestInit} options
 * @param {number} timeoutMs
 * @returns {Promise<any>}
 */
async function fetchJson(url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      // 关键：非 2xx 必须把响应体抛出来，否则上层只能看到「500」看不到 EDA 侧的报错
      throw new Error(
        `桥返回 HTTP ${res.status} ${res.statusText}（${url}）：${text.slice(0, 800) || '（响应体为空）'}`,
      );
    }
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      // 桥理论上只回 JSON；真收到非 JSON 就原样带回去，避免吞掉诊断信息
      return { raw: text };
    }
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`桥请求超时（${timeoutMs}ms）：${url}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 查询单个端口的 /health。
 * 这是一个「探测」语义的函数：任何失败（端口没开、不是本服务、超时）
 * 都归一化成 ok:false，不抛异常，方便在扫描时并发跑。
 *
 * @param {number} port
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<{ ok: boolean, port: number, service?: string, edaConnected?: boolean, raw?: any, reason?: string }>}
 */
export async function health(port = cachedPort ?? PORT_START, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 2_000;
  if (!port) return { ok: false, port: null, reason: '未指定端口且无缓存端口' };
  try {
    const data = await fetchJson(`${baseUrl(port)}/health`, { method: 'GET' }, timeoutMs);
    const service = data?.service;
    if (service !== SERVICE_ID) {
      return { ok: false, port, service, reason: `端口 ${port} 不是 easyeda-bridge` };
    }
    return {
      ok: true,
      port,
      service,
      edaConnected: Boolean(data?.edaConnected),
      raw: data,
    };
  } catch (err) {
    return { ok: false, port, reason: err?.message ?? String(err) };
  }
}

/**
 * 扫描 49620-49629，找出属于 easyeda-bridge 的端口。
 * 并发探测所有端口，取端口号最小的命中项（稳定优先于速度）。
 *
 * @param {{ force?: boolean, timeoutMs?: number }} [opts]
 * @returns {Promise<{ port: number, service: string, edaConnected: boolean, raw: any }>}
 * @throws 当区间内没有任何端口响应该服务
 */
export async function findBridge(opts = {}) {
  const { force = false, timeoutMs = 2_000 } = opts;

  if (!force && cachedPort) {
    const hit = await health(cachedPort, { timeoutMs });
    if (hit.ok) return hit;
    cachedPort = null; // 缓存失效，继续全量扫描
  }

  const ports = [];
  for (let p = PORT_START; p <= PORT_END; p += 1) ports.push(p);

  const results = await Promise.all(ports.map((p) => health(p, { timeoutMs })));
  const hit = results.find((r) => r.ok);

  if (!hit) {
    throw new Error(
      `在 ${PORT_START}-${PORT_END} 区间内没有发现 easyeda-bridge。` +
        `请确认：1) 已安装并加载 run-api-gateway.eext 扩展；2) bridge-server 已启动；` +
        `3) 嘉立创EDA专业版客户端正在运行。`,
    );
  }

  cachedPort = hit.port;
  return hit;
}

/**
 * 清掉端口缓存，下次 findBridge 会重新全量扫描。
 * 用于 EDA 客户端重启、端口漂移之后的复位。
 */
export function resetBridgeCache() {
  cachedPort = null;
}

/**
 * 在 EDA 侧执行一段 JS 代码并取回 result。
 *
 * 传入的 code 运行在 EasyEDA 的浏览器运行时里，签名等价于：
 *   async function (eda) { /* 你的代码，必须用 return 回传结果 *\/ }
 *
 * @param {string} code 必须包含 return 的代码字符串
 * @param {{ timeoutMs?: number, port?: number, windowId?: string }} [opts]
 * @returns {Promise<any>} EDA 侧 return 的值（undefined 归一化为 null）
 * @throws 桥不可达、HTTP 非 2xx、EDA 侧执行报错、超时
 */
export async function execute(code, opts = {}) {
  if (typeof code !== 'string' || code.trim() === '') {
    throw new Error('execute(code) 需要一个非空代码字符串');
  }
  const { timeoutMs = DEFAULT_TIMEOUT_MS, windowId } = opts;

  let port = opts.port ?? cachedPort;
  if (!port) {
    const bridge = await findBridge();
    port = bridge.port;
  }

  const payload = { code };
  if (windowId) payload.windowId = windowId;

  const data = await fetchJson(
    `${baseUrl(port)}/execute`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    timeoutMs,
  );

  // 桥的响应格式在不同版本间略有差异，这里把几种已知形态都收敛掉：
  //   { type: 'result', result }  |  { success: true, result }  |  { result }  |  裸值
  if (data && typeof data === 'object') {
    if (data.type === 'error' || data.success === false) {
      throw new Error(`EDA 侧执行失败：${data.error ?? data.message ?? JSON.stringify(data).slice(0, 500)}`);
    }
    if ('result' in data) return data.result ?? null;
    if ('raw' in data) return data.raw;
  }
  return data ?? null;
}

/**
 * 一次性体检：桥端口 + EDA 客户端连接状态。
 * CLI 的 verify 子命令在动手之前先调它，能给出人话级别的失败原因。
 *
 * @returns {Promise<{ ok: boolean, port: number|null, edaConnected: boolean, reason?: string }>}
 */
export async function probe() {
  try {
    const bridge = await findBridge();
    return { ok: true, port: bridge.port, edaConnected: bridge.edaConnected };
  } catch (err) {
    return { ok: false, port: null, edaConnected: false, reason: err?.message ?? String(err) };
  }
}

export default { findBridge, execute, health, probe, resetBridgeCache, PORT_START, PORT_END, SERVICE_ID };
