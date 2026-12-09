const PAYMENT_BASE = "https://ads.tiktok.com/i18n/account/payment?aadvid=";
const ACCOUNT_ID = /^\d{19}$/;
const CONCURRENCY = 4;
const PAYMENT_TIMEOUT_MS = 45000;
const RETRY_TIMEOUT_MS = 15000;
const PAGE_START_GAP_MS = 650;
let nextPaymentStartAt = 0;

function isPaymentQuery(url, method) {
  const endpoint = new URL(url);
  return /^(GET|POST)$/.test(method)
    && endpoint.origin === "https://ads.tiktok.com"
    && !endpoint.username && !endpoint.password && !endpoint.hash
    && /^\/pa\/api\/spider\/query_payment_(?:account|acc)(?:_info)?\/?$/.test(endpoint.pathname);
}

function canReuseRequest(request, sourceBcid) {
  if (!ACCOUNT_ID.test(sourceBcid) || !isPaymentQuery(request.url, request.method)) return false;
  const body = request.body || "";
  if (request.method === "POST" && !body) return false;
  const params = decodeURIComponent(new URL(request.url).search + " " + body);
  if (/token|secret|password|authorization|cookie|session[_-]?id|signature|x-bogus|x-gnarly/i.test(params)) return false;
  return new RegExp("(?<!\\d)" + sourceBcid + "(?!\\d)").test(params);
}

function requestBodyText(requestBody) {
  if (!requestBody) return "";
  if (requestBody.raw) {
    return requestBody.raw.map((part) => part.bytes
      ? new TextDecoder().decode(new Uint8Array(part.bytes))
      : "").join("");
  }
  if (requestBody.formData) {
    const params = new URLSearchParams();
    for (const [key, values] of Object.entries(requestBody.formData)) {
      for (const value of values) params.append(key, value);
    }
    return params.toString();
  }
  return "";
}

function parseApiBalance(responseText, bcid) {
  // JSON numbers cannot represent a 19-digit advertiser ID exactly.
  const value = JSON.parse(responseText, (key, field, context) => {
    if (/^(advertiser_id|aadvid)$/.test(key) && typeof field === "number") return context?.source;
    return field;
  });
  if (value?.code !== 0 && value?.code !== "0") return null;
  const account = value.data;
  if (!account || (account.advertiser_id ?? account.aadvid) !== bcid || account.currency !== "USD") return null;
  if (!["limited", "unlimited"].includes(account.budget_mode)) return null;
  const hasBudget = account.budget_mode === "limited";
  const amount = String(hasBudget ? account.remaining_budget : account.available_credit);
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(amount) || !Number.isFinite(Number(amount))) return null;
  return {
    bcid, status: "ok", source: "api",
    type: hasBudget ? "剩余预算" : "可用信用额度",
    amount: Number(amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  };
}

async function queryCapturedApi(bcid) {
  const saved = await withTimeout(chrome.storage.local.get("paymentQuery"), 1200);
  const { paymentQuery } = saved || {};
  const sourceBcid = paymentQuery?.sourceBcid;
  const requests = paymentQuery?.requests || [];
  if (!ACCOUNT_ID.test(bcid) || !sourceBcid || !requests.length) return null;

  const signal = AbortSignal.timeout(3500);
  for (const request of requests.slice(0, 3)) {
    try {
      if (signal.aborted) break;
      if (!canReuseRequest(request, sourceBcid)) continue;
      const sourceId = new RegExp("(?<!\\d)" + sourceBcid + "(?!\\d)", "g");
      const url = request.url.replace(sourceId, bcid);
      const body = request.body?.replace(sourceId, bcid);
      if (bcid !== sourceBcid && url === request.url && body === request.body) continue;
      const headers = {};
      if (body) headers["Content-Type"] = body.trimStart().startsWith("{") ? "application/json" : "application/x-www-form-urlencoded;charset=UTF-8";
      const response = await fetch(url, {
        method: request.method,
        headers,
        body: request.method === "GET" ? undefined : body,
        credentials: "include",
        redirect: "error",
        cache: "no-store",
        signal,
      });
      if (!response.ok) continue;
      const contentType = response.headers.get("content-type") || "";
      if (!/json/i.test(contentType)) continue;
      const responseText = await response.text();
      const parsed = parseApiBalance(responseText, bcid);
      if (parsed) return { ...parsed, pageUrl: PAYMENT_BASE + bcid };
    } catch {
      // 请求签名、跨域规则或参数不匹配时，交由页面查询兜底。
    }
  }
  return null;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function withTimeout(operation, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function showBanner() {
  if (document.getElementById("__cb_banner")) return;
  const d = document.createElement("div");
  d.id = "__cb_banner";
  d.setAttribute(
    "style",
    "position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#1e80ff;color:#fff;padding:10px 18px;border-radius:8px;font-size:14px;font-family:-apple-system,Segoe UI,PingFang SC,sans-serif;box-shadow:0 2px 12px rgba(0,0,0,.25);"
  );
  d.textContent = "接口捕获中：请刷新页面或点「查看明细」，完成后回扩展保存接口";
  document.body.appendChild(d);
  setTimeout(() => {
    if (d.parentNode) d.parentNode.removeChild(d);
  }, 8000);
}

function extractBalance(expectedBcid) {
  const norm = (s) => (s || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  const rawText = document.body ? document.body.innerText : "";
  const bodyText = norm(rawText);
  const href = norm(location.href);
  const pageUrl = href;
  const snippet = (rawText || "")
    .split(/\n+/)
    .map((s) => s.trim())
    .filter((l) => /额度|余额|信用|预算|资金|可用|USD|美元|budget|remaining|credit|unlimited/i.test(l))
    .slice(0, 15)
    .join("  /  ")
    .slice(0, 500);

  const isLoginUrl = /login|signin|sign-in|sign_in/i.test(href);
  const hasPayment = /付款|支付|结算|payment|budget/i.test(bodyText);
  if (/\/forbidden(?:[/?#]|$)/i.test(href) || /权限不足|暂无权限|禁止访问|没有当前页面的权限|insufficient permissions?|no permission|access denied|permission denied|not authori[sz]ed/i.test(bodyText)) {
    return { status: "nopermission", message: "暂无权限，请确认 BC 主体", pageUrl, snippet };
  }

  if (isLoginUrl && !hasPayment) {
    return { status: "auth", message: "登录已失效，请在浏览器重新登录 TikTok 广告管理平台", pageUrl };
  }
  if (/请登录|登录后|\b(?:sign|log)\s*in\b/i.test(bodyText) && !hasPayment) {
    return { status: "auth", message: "登录已失效，请在浏览器重新登录 TikTok 广告管理平台", pageUrl };
  }
  if (/无权|没有权限|无权限|访问受限|账户不存在|账号不存在|not found|不存在/i.test(bodyText)) {
    return { status: "notfound", message: "无权限访问或账户不存在", pageUrl, snippet };
  }

  const page = new URL(href);
  if (page.pathname.replace(/\/$/, "") !== "/i18n/account/payment") return null;
  if (page.searchParams.get("aadvid") !== expectedBcid) {
    return { status: "notfound", message: "付款页显示的广告户 ID 与查询 ID 不一致", pageUrl };
  }

  const ready = /付款|支付|结算|payment/i.test(bodyText)
    && /财务资产|交易活动|下次|预算|结算|payment (?:portfolio|funds)|financial assets?|transactions?|next (?:monthly invoice|billing)|budget/i.test(bodyText);
  if (!ready) {
    return null;
  }

  const lines = rawText.split(/\r?\n/).map(norm).filter(Boolean);
  const budgetStart = lines.findIndex((line) => /^(?:预算|budget)(?:\s|[:：]|$)/i.test(line));
  const budgetEnd = lines.findIndex((line, index) => index > budgetStart
    && /^(?:财务资产组合|付款资金|交易活动|financial assets?|payment (?:portfolio|funds|methods?)|transactions?\b)/i.test(line));
  const budgetText = budgetStart >= 0
    ? lines.slice(budgetStart, budgetEnd >= 0 ? budgetEnd : undefined).join(" ")
    : "";
  const remainingLabel = "剩余预算|\\bremaining\\s+budget\\b";
  const hasRemaining = new RegExp(remainingLabel, "i").test(bodyText) || /\bremaining\b/i.test(budgetText);
  const hasBudget = budgetStart >= 0 || hasRemaining
    || /你的.{0,16}预算为|已花费预算|\byour (?:[\w-]+\s+){0,3}budget\s+is\b|\bspent budget\b/i.test(bodyText);
  const unlimited = /(?:^|\s)(?:不限|unlimited)(?=\s|[.!。]|$)/i.test(budgetText);
  const amountAfterLabel = (text, label) => {
    // Only accept a USD amount directly after the label, without crossing another field.
    const pattern = new RegExp(
      "(?:" + label + ")\\s*[：:❔?？]*\\s*(-?)\\s*(\\$\\s*)?(\\d+(?:,\\d{3})*\\.\\d{2})(?![\\d.,])\\s*(USD\\b|美元)?",
      "gi",
    );
    for (const match of text.matchAll(pattern)) {
      if (match[2] || match[4]) return match[1] + match[3];
    }
    return null;
  };

  // The English budget card also uses the short label "Remaining".
  const remaining = amountAfterLabel(budgetText, "剩余预算|\\bremaining(?:\\s+budget)?\\b")
    ?? amountAfterLabel(bodyText, remainingLabel);
  if (remaining !== null) {
    return { status: "ok", type: "剩余预算", amount: remaining, source: "page", pageUrl };
  }

  if (!hasRemaining && (unlimited || !hasBudget)) {
    const credit = amountAfterLabel(
      bodyText,
      "可用(?:信用|信任)额度|可借用(?:用)?额度|\\bavailable\\s+(?:credit|trust)(?:\\s+(?:balance|line|limit|amount))?\\b",
    );
    if (credit !== null) {
      return {
        status: unlimited ? "ok" : "creditCandidate",
        type: "可用信用额度", amount: credit, source: "page", pageUrl,
      };
    }
  }

  const message = hasBudget && !unlimited
    ? "尚未读取到剩余预算金额"
    : "尚未读取到可用信用额度";
  return { status: "notfound", message, pageUrl, snippet, retryable: true };
}

async function queryOne(bcid, retry = false) {
  if (!retry) {
    const apiResult = await queryCapturedApi(bcid).catch(() => null);
    if (apiResult) return apiResult;
  }
  const now = Date.now();
  const startAt = Math.max(now, nextPaymentStartAt);
  nextPaymentStartAt = startAt + PAGE_START_GAP_MS;
  if (startAt > now) await sleep(startAt - now);
  const url = PAYMENT_BASE + bcid;
  let tabId;
  try {
    const openingTab = chrome.tabs.create({ url, active: false });
    const tab = await withTimeout(openingTab, 5000);
    tabId = tab?.id;
    if (tabId == null) {
      // A late tab still belongs to this attempt and must be closed.
      openingTab.then((lateTab) => {
        if (lateTab?.id != null) return chrome.tabs.remove(lateTab.id);
      }).catch(() => {});
      return { bcid, status: "error", message: "打开付款页超时", retryable: true };
    }
  } catch (e) {
    return { bcid, status: "error", message: "打开页面失败：" + (e?.message || e), retryable: true };
  }
  const deadline = Date.now() + (retry ? RETRY_TIMEOUT_MS : PAYMENT_TIMEOUT_MS);
  let lastResult = null;
  let creditCandidate = null;
  let creditCandidateSince = 0;
  try {
    while (Date.now() < deadline) {
      let res = null;
      try {
        const injection = chrome.scripting.executeScript({
          target: { tabId },
          func: extractBalance,
          args: [bcid],
          injectImmediately: true,
        });
        const results = await withTimeout(injection, Math.min(8000, Math.max(0, deadline - Date.now())));
        if (results === null) {
          return { bcid, status: "error", message: "付款页无响应", retryable: true };
        }
        res = results[0]?.result;
      } catch (e) {
        // tab 尚未就绪或正在跳转，继续等待
      }
      if (res?.status === "creditCandidate") {
        if (creditCandidate?.amount !== res.amount) creditCandidateSince = Date.now();
        creditCandidate = res;
        // Without a budget card, allow time for one to appear after credit loads.
        if (Date.now() - creditCandidateSince >= 6000) return { ...res, status: "ok", bcid };
      } else {
        creditCandidate = null;
      }
      if (res && res.status !== "creditCandidate") {
        res.bcid = bcid;
        // TikTok 的付款页是 SPA。初始页面可能已经有“付款/预算”外壳，
        // 但余额区仍在加载；不要把这次暂时的字段缺失当作最终结果。
        if (res.status !== "notfound") return res;
        lastResult = res;
      }
      await sleep(Math.max(0, Math.min(1000, deadline - Date.now())));
    }
    if (lastResult) {
      lastResult.message = "等待付款页超时：" + lastResult.message;
      return lastResult;
    }
    return { bcid, status: "error", message: "等待付款页超时", retryable: true };
  } finally {
    await withTimeout(chrome.tabs.remove(tabId), 1500).catch(() => {});
  }
}

async function queryBatch(bcids, reportProgress = () => {}) {
  const total = bcids.length;
  const results = new Array(total);
  let nextIndex = 0;
  let done = 0;
  const queryTimes = new Array(total).fill(0);

  async function runAccount(index, retry = false) {
    const bcid = bcids[index];
    await reportProgress({ phase: retry ? "retrying" : "started", bcid, done, total });
    const startedAt = Date.now();
    try {
      results[index] = await queryOne(bcid, retry);
    } catch (error) {
      results[index] = { bcid, status: "error", message: "查询失败：" + (error?.message || error) };
    } finally {
      queryTimes[index] += Date.now() - startedAt;
      results[index].queryMs = queryTimes[index];
    }
    if (!retry && results[index].retryable) {
      await reportProgress({ phase: "retryQueued", bcid, done, total });
      return;
    }
    done += 1;
    await reportProgress({ phase: "completed", bcid, done, total, result: results[index] });
  }

  async function runWorker() {
    while (nextIndex < total) {
      await runAccount(nextIndex++);
    }
  }

  await Promise.all(Array.from({ length: Math.min(total, CONCURRENCY) }, runWorker));
  const retryIndexes = results.map((result, index) => result.retryable ? index : -1).filter((index) => index >= 0);
  let nextRetry = 0;
  async function runRetryWorker() {
    while (nextRetry < retryIndexes.length) await runAccount(retryIndexes[nextRetry++], true);
  }
  await Promise.all(Array.from({ length: Math.min(retryIndexes.length, CONCURRENCY) }, runRetryWorker));
  return results;
}

let latestBatch;
const BATCH_STORAGE_KEY = "latestBalanceBatch";

async function getLatestBatch() {
  if (latestBatch) return latestBatch;
  const saved = await chrome.storage.session.get(BATCH_STORAGE_KEY);
  if (latestBatch) return latestBatch;
  const batch = saved[BATCH_STORAGE_KEY];
  if (batch?.status === "running") {
    return { ...batch, status: "error", error: "浏览器中断了后台查询，请重新查询" };
  }
  return batch;
}

async function runBalanceBatch(batch, bcids) {
  const saveStarted = withTimeout(chrome.storage.session.set({ [BATCH_STORAGE_KEY]: batch }), 1500).catch(() => {});
  chrome.storage.local.set({ lastBcids: batch.input }).catch(() => {});
  let progressWrite = Promise.resolve();
  const updateProgress = async ({ phase, bcid, done, result }) => {
    batch.done = done;
    delete batch.pending[bcid];
    if (phase === "started" || phase === "retrying" || phase === "retryQueued") {
      batch.pending[bcid] = phase;
    } else if (phase === "completed") {
      batch.results[batch.bcids.indexOf(bcid)] = result;
    }
    const snapshot = { ...batch, pending: { ...batch.pending }, results: [...batch.results] };
    progressWrite = progressWrite.then(() => withTimeout(
      chrome.storage.session.set({ [BATCH_STORAGE_KEY]: snapshot }),
      2000,
    )).catch(() => {});
    await progressWrite;
    try {
      await chrome.runtime.sendMessage({ type: "batchProgress", batchId: batch.batchId, phase, bcid, done, total: batch.total }).catch(() => {});
    } catch {
      // The popup may be closed.
    }
  };
  let outcome;
  try {
    outcome = { status: "completed", results: await queryBatch(bcids, updateProgress) };
  } catch (error) {
    outcome = { status: "error", error: error?.message || String(error) };
  }
  // Keep the batch available while its final snapshot is being saved.
  await saveStarted;
  const finished = { ...batch, ...outcome, elapsedMs: Date.now() - batch.startedAt, pending: {} };
  await withTimeout(chrome.storage.session.set({ [BATCH_STORAGE_KEY]: finished }), 1500).catch(() => {});
  latestBatch = finished;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "getBalanceBatch") {
    getLatestBatch()
      .then((batch) => sendResponse({ batch }))
      .catch(() => sendResponse({ error: "无法读取查询状态" }));
    return true;
  }
  if (msg?.type === "queryBatch") {
    if (latestBatch?.status === "running") {
      sendResponse({ batch: latestBatch });
      return;
    }
    const bcids = Array.isArray(msg.bcids) ? [...new Set(msg.bcids.filter((id) => typeof id === "string" && ACCOUNT_ID.test(id)))] : [];
    if (!bcids.length) {
      sendResponse({ error: "缺少可查询的广告户 ID" });
      return;
    }
    latestBatch = {
      status: "running",
      batchId: typeof msg.batchId === "string" ? msg.batchId : "",
      input: String(msg.input || ""),
      bcids,
      total: bcids.length,
      startedAt: Date.now(),
      done: 0,
      pending: {},
      results: new Array(bcids.length).fill(null),
    };
    sendResponse({ batch: latestBatch });
    runBalanceBatch(latestBatch, bcids).catch((error) => {
      latestBatch = { ...latestBatch, status: "error", error: error?.message || String(error) };
    });
    return;
  }
  if (msg && msg.type === "captureStart") {
    startCapture(msg.bcid)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg && msg.type === "captureStop") {
    queueCapture(async () => {
      const { captured, captureBcid } = await chrome.storage.session.get(["captured", "captureBcid"]);
      await chrome.storage.session.remove(["captureActive", "captureTabId", "captured", "captureBcid"]);
      if (!captured?.length || !captureBcid) return 0;
      await chrome.storage.local.set({ paymentQuery: { requests: captured, sourceBcid: captureBcid } });
      return captured.length;
    }).then((count) => sendResponse({ count }))
      .catch(() => sendResponse({ error: true }));
    return true;
  }
});

let captureQueue = Promise.resolve();

function queueCapture(operation) {
  const result = captureQueue.then(operation);
  captureQueue = result.catch(() => {});
  return result;
}

async function startCapture(bcid) {
  if (typeof bcid !== "string" || !ACCOUNT_ID.test(bcid)) throw new Error("Invalid advertiser ID");
  const tab = await chrome.tabs.create({ active: false });
  try {
    await queueCapture(() => chrome.storage.session.set({
      captureActive: true, captureTabId: tab.id, captureBcid: bcid, captured: [],
    }));
    await chrome.tabs.update(tab.id, { url: PAYMENT_BASE + bcid, active: true });
  } catch (error) {
    await chrome.tabs.remove(tab.id).catch(() => {});
    throw error;
  }
  setTimeout(() => {
    chrome.scripting.executeScript({ target: { tabId: tab.id }, func: showBanner }).catch(() => {});
  }, 2500);
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.type !== "xmlhttprequest" || !isPaymentQuery(details.url, details.method)) return;
    queueCapture(async () => {
      const state = await chrome.storage.session.get(["captureActive", "captureTabId", "captureBcid", "captured"]);
      if (!state.captureActive || details.tabId !== state.captureTabId) return;
      const request = {
        method: details.method,
        url: details.url,
        body: requestBodyText(details.requestBody),
      };
      if (!canReuseRequest(request, state.captureBcid)) return;
      const list = state.captured || [];
      if (list.some((item) => item.method === request.method && item.url === request.url && item.body === request.body)) return;
      list.push(request);
      await chrome.storage.session.set({ captured: list.slice(-3) });
    }).catch(() => {});
  },
  { urls: ["https://ads.tiktok.com/*"] },
  ["requestBody"]
);
