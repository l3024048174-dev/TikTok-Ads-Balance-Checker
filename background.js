const PAYMENT_BASE = "https://ads.tiktok.com/i18n/account/payment?aadvid=";
const ACCOUNT_ID = /^\d{19}$/;
const CONCURRENCY = 3;
const PAYMENT_TIMEOUT_MS = 45000;
const RETRY_TIMEOUT_MS = 15000;
const PAGE_START_GAP_MS = 350;
const API_HEAD_START_MS = 750;
const API_TIMEOUT_MS = 3500;
const API_FAILURE_LIMIT = 2;
const API_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_CACHED_BALANCES = 500;
const automaticCaptureTabs = new Map();
let nextPaymentStartAt = 0;

function isPaymentQuery(url, method) {
  const endpoint = new URL(url);
  return /^(GET|POST)$/.test(method)
    && endpoint.origin === "https://ads.tiktok.com"
    && !endpoint.username && !endpoint.password && !endpoint.hash
    && /^\/pa\/api\/spider\/query_payment_(?:account|acc)(?:_info)?\/?$/.test(endpoint.pathname);
}

function canReuseRequest(request, sourceBcid) {
  try {
    if (!ACCOUNT_ID.test(sourceBcid) || !isPaymentQuery(request.url, request.method)) return false;
    const body = request.body || "";
    if (typeof body !== "string" || (request.method === "POST" && !body)) return false;
    const params = decodeURIComponent(new URL(request.url).search + " " + body);
    if (/token|secret|password|authorization|cookie|session[_-]?id|signature|x-bogus|x-gnarly/i.test(params)) return false;
    return new RegExp("(?<!\\d)" + sourceBcid + "(?!\\d)").test(params);
  } catch {
    return false;
  }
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

async function queryCapturedApi(bcid, paymentQuery, cancelSignal) {
  const { sourceBcid, requests } = paymentQuery;
  if (!ACCOUNT_ID.test(bcid) || !Array.isArray(requests) || !requests.length) return null;

  const signal = AbortSignal.any([cancelSignal, AbortSignal.timeout(API_TIMEOUT_MS)]);
  for (const request of requests.slice(0, 3)) {
    try {
      if (signal.aborted) break;
      const requestSourceBcid = request.sourceBcid || sourceBcid;
      if (!canReuseRequest(request, requestSourceBcid)) continue;
      const sourceId = new RegExp("(?<!\\d)" + requestSourceBcid + "(?!\\d)", "g");
      const url = request.url.replace(sourceId, bcid);
      const body = request.body?.replace(sourceId, bcid);
      if (bcid !== requestSourceBcid && url === request.url && body === request.body) continue;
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
      if (parsed) return { ...parsed, pageUrl: PAYMENT_BASE + bcid, queriedAt: Date.now() };
    } catch {
      // 请求签名、跨域规则或参数不匹配时，交由页面查询兜底。
    }
  }
  return null;
}

async function withTimeout(operation, timeoutMs, signal) {
  let timer;
  let cancel;
  try {
    return await Promise.race([
      ...(operation ? [operation] : []),
      new Promise((resolve) => {
        cancel = () => resolve(null);
        timer = setTimeout(cancel, timeoutMs);
        if (signal?.aborted) cancel();
        else signal?.addEventListener("abort", cancel, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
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
  // Match a budget setting, not mentions of "unlimited" elsewhere on the page.
  const budgetSetting = budgetStart < 0 ? "" : lines.slice(budgetStart, budgetStart + 2).join(" ");
  const budgetSectionLines = budgetStart < 0 ? [] : lines.slice(budgetStart, budgetEnd >= 0 ? budgetEnd : undefined);
  const unlimited = /^(?:预算\s*[:：]?\s*(?:你的(?:单次)?预算为\s*)?不限|budget\s*[:：]?\s*(?:your (?:one.time |daily |lifetime )?budget is\s+)?unlimited)(?=$|[\s.!。])/i.test(budgetSetting)
    || budgetSectionLines.some((line) => /^(?:不限|unlimited)$/i.test(line));
  const limitedEvidence = /已花费预算|\b(?:spent budget|budget spent)\b|预算为\s*[$\d]|\byour (?:[\w-]+\s+){0,3}budget is\s*[$\d]/i.test(bodyText);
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

  if (!hasRemaining && !limitedEvidence && unlimited) {
    const credit = amountAfterLabel(
      bodyText,
      "可用(?:信用|信任)额度|可借用(?:用)?额度|\\bavailable\\s+(?:credit|trust)(?:\\s+(?:balance|line|limit|amount))?\\b",
    );
    if (credit !== null) {
      return {
        status: "ok",
        type: "可用信用额度", amount: credit, source: "page", pageUrl,
      };
    }
  }

  let message = "尚未确认预算模式";
  if (unlimited) message = "尚未读取到可用信用额度";
  else if (hasBudget) message = "尚未读取到剩余预算金额";
  return { status: "notfound", message, pageUrl, snippet, retryable: true };
}

async function queryOne(bcid, retry, paymentQuery, apiHealth, batchSignal) {
  if (batchSignal.aborted) return null;
  if (retry || !paymentQuery?.requests?.length || Date.now() < apiHealth.cooldownUntil) {
    return queryPaymentPage(bcid, retry, batchSignal);
  }

  const controller = new AbortController();
  const signal = AbortSignal.any([batchSignal, controller.signal]);
  let apiSettled = false;
  let failureRecorded = false;
  const recordApiFailure = () => {
    if (failureRecorded || signal.aborted) return;
    failureRecorded = true;
    if (Date.now() >= apiHealth.cooldownUntil && ++apiHealth.failures >= API_FAILURE_LIMIT) {
      apiHealth.failures = 0;
      apiHealth.cooldownUntil = Date.now() + API_COOLDOWN_MS;
    }
  };
  const api = queryCapturedApi(bcid, paymentQuery, signal).catch(() => null).then((value) => {
    apiSettled = true;
    if (signal.aborted) return null;
    if (value) {
      apiHealth.failures = 0;
      apiHealth.cooldownUntil = 0;
    } else {
      recordApiFailure();
    }
    return value;
  });
  let page;
  try {
    const fastResult = await withTimeout(api, API_HEAD_START_MS, signal);
    if (fastResult || signal.aborted) return fastResult;
    if (!apiSettled) recordApiFailure();

    page = queryPaymentPage(bcid, retry, signal);
    const first = await Promise.race([api, page]);
    if (first?.status === "ok") return first;
    // Preserve the API fallback when the page fails before the request finishes.
    return (await withTimeout(api, API_TIMEOUT_MS, signal)) ?? (await page);
  } finally {
    controller.abort();
    await page?.catch(() => {});
  }
}

async function queryPaymentPage(bcid, retry, signal) {
  if (signal?.aborted) return null;
  const now = Date.now();
  const startAt = Math.max(now, nextPaymentStartAt);
  nextPaymentStartAt = startAt + PAGE_START_GAP_MS;
  if (startAt > now) await withTimeout(null, startAt - now, signal);
  if (signal?.aborted) return null;
  const url = PAYMENT_BASE + bcid;
  let tabId;
  try {
    const openingTab = chrome.tabs.create({ url: "about:blank", active: false });
    const tab = await withTimeout(openingTab, 5000, signal);
    tabId = tab?.id;
    if (tabId == null) {
      // A late tab still belongs to this attempt and must be closed.
      openingTab.then((lateTab) => {
        if (lateTab?.id != null) return chrome.tabs.remove(lateTab.id);
      }).catch(() => {});
      if (signal?.aborted) return null;
      return { bcid, status: "error", message: "打开付款页超时", retryable: true };
    }
    automaticCaptureTabs.set(tabId, bcid);
    const navigation = await withTimeout(chrome.tabs.update(tabId, { url }), 5000, signal);
    if (!navigation) throw new Error("打开付款页超时");
  } catch (e) {
    if (tabId != null) {
      automaticCaptureTabs.delete(tabId);
      await withTimeout(chrome.tabs.remove(tabId), 1500).catch(() => {});
    }
    if (signal?.aborted) return null;
    return { bcid, status: "error", message: "打开页面失败：" + (e?.message || e), retryable: true };
  }
  const deadline = Date.now() + (retry ? RETRY_TIMEOUT_MS : PAYMENT_TIMEOUT_MS);
  let lastResult = null;
  let creditAmount;
  let creditSince;
  try {
    while (!signal?.aborted && Date.now() < deadline) {
      let res = null;
      try {
        const injection = chrome.scripting.executeScript({
          target: { tabId },
          func: extractBalance,
          args: [bcid],
          injectImmediately: true,
        });
        const results = await withTimeout(injection, Math.min(8000, Math.max(0, deadline - Date.now())), signal);
        if (signal?.aborted) return null;
        if (results === null) {
          return { bcid, status: "error", message: "付款页无响应", retryable: true };
        }
        res = results[0]?.result;
      } catch (e) {
        // tab 尚未就绪或正在跳转，继续等待
      }
      // A budget card can briefly display a default before its account data arrives.
      if (res?.status === "ok" && res.type === "可用信用额度") {
        if (creditAmount !== res.amount) {
          creditAmount = res.amount;
          creditSince = Date.now();
        }
        if (Date.now() - creditSince < 2500) res = null;
      } else {
        creditAmount = undefined;
      }
      if (res) {
        res.bcid = bcid;
        // TikTok 的付款页是 SPA。初始页面可能已经有“付款/预算”外壳，
        // 但余额区仍在加载；不要把这次暂时的字段缺失当作最终结果。
        if (res.status !== "notfound") return { ...res, queriedAt: Date.now() };
        lastResult = res;
      }
      const waitMs = Math.max(0, Math.min(500, deadline - Date.now()));
      await withTimeout(null, waitMs, signal);
    }
    if (signal?.aborted) return null;
    if (lastResult) {
      lastResult.message = "等待付款页超时：" + lastResult.message;
      return lastResult;
    }
    return { bcid, status: "error", message: "等待付款页超时", retryable: true };
  } finally {
    automaticCaptureTabs.delete(tabId);
    await withTimeout(chrome.tabs.remove(tabId), 1500).catch(() => {});
  }
}

async function queryBatch(bcids, reportProgress = () => {}, batchSignal = new AbortController().signal) {
  const total = bcids.length;
  const results = new Array(total);
  const retryIndexes = [];
  let nextIndex = 0;
  let nextRetry = 0;
  let done = 0;
  const saved = await withTimeout(chrome.storage.local.get("paymentQuery"), 1200, batchSignal).catch(() => null);
  const paymentQuery = saved?.paymentQuery;
  const healthSaved = paymentQuery?.requests?.length
    ? await withTimeout(chrome.storage.session.get("apiHealth"), 1200, batchSignal).catch(() => null)
    : null;
  const apiHealth = { failures: 0, cooldownUntil: 0, ...healthSaved?.apiHealth };

  async function runAccount(index, retry = false) {
    const bcid = bcids[index];
    const firstAttempt = results[index];
    await reportProgress({ phase: retry ? "retrying" : "started", bcid, done, total });
    const startedAt = Date.now();
    try {
      results[index] = await queryOne(bcid, retry, paymentQuery, apiHealth, batchSignal);
    } catch (error) {
      results[index] = batchSignal?.aborted
        ? { bcid, status: "cancelled", message: "已取消查询" }
        : { bcid, status: "error", message: "查询失败：" + (error?.message || error) };
    } finally {
      const attemptMs = Date.now() - startedAt;
      if (!results[index]) results[index] = { bcid, status: "cancelled", message: "已取消查询" };
      results[index].queryMs = (firstAttempt?.queryMs ?? 0) + attemptMs;
      if (results[index].status === "ok") results[index].queriedAt ??= Date.now();
      if (retry) {
        results[index].retryMs = attemptMs;
        results[index].firstAttemptMessage = firstAttempt?.message || "首次查询失败";
      }
    }
    if (!batchSignal?.aborted && !retry && results[index].retryable) {
      await reportProgress({ phase: "retryQueued", bcid, done, total });
      retryIndexes.push(index);
      return;
    }
    done += 1;
    await reportProgress({ phase: "completed", bcid, done, total, result: results[index] });
  }

  async function runWorker() {
    while (!batchSignal?.aborted && nextIndex < total) {
      await runAccount(nextIndex++);
    }
    // Once all first attempts have been dispatched, use free slots for retries.
    while (!batchSignal?.aborted && nextRetry < retryIndexes.length) {
      await runAccount(retryIndexes[nextRetry++], true);
    }
  }

  await Promise.all(Array.from({ length: Math.min(total, CONCURRENCY) }, runWorker));
  if (paymentQuery?.requests?.length) {
    await withTimeout(chrome.storage.session.set({ apiHealth }), 1200, batchSignal).catch(() => {});
  }
  return bcids.map((bcid, index) => {
    const result = results[index];
    if (batchSignal.aborted && (!result || result.retryable)) {
      return { bcid, status: "cancelled", message: "已取消查询" };
    }
    return result;
  });
}

let latestBatch;
const BATCH_STORAGE_KEY = "latestBalanceBatch";
let activeBatchController;

async function saveBalanceCache(cache, results) {
  const successful = results.filter((entry) => entry.status === "ok" && Number.isFinite(entry.queriedAt));
  if (!successful.length) return;
  for (const entry of successful) {
    cache[entry.bcid] = {
      bcid: entry.bcid,
      status: "ok",
      type: entry.type,
      amount: entry.amount,
      source: entry.source,
      queriedAt: entry.queriedAt,
    };
  }
  const recent = Object.fromEntries(Object.entries(cache)
    .sort(([, a], [, b]) => b.queriedAt - a.queriedAt)
    .slice(0, MAX_CACHED_BALANCES));
  await chrome.storage.local.set({ balanceCache: recent });
}

async function getLatestBatch() {
  if (latestBatch) return latestBatch;
  const saved = await chrome.storage.session.get(BATCH_STORAGE_KEY);
  if (latestBatch) return latestBatch;
  const batch = saved[BATCH_STORAGE_KEY];
  if (batch?.status === "running") {
    return {
      ...batch,
      status: "cancelled",
      pending: {},
      results: batch.bcids.map((bcid, index) => batch.results[index] ?? {
        bcid, status: "cancelled", message: "后台查询已中断",
      }),
    };
  }
  return batch;
}

async function runBalanceBatch(batch, bcids, controller) {
  const saveStarted = withTimeout(chrome.storage.session.set({ [BATCH_STORAGE_KEY]: batch }), 1500).catch(() => {});
  chrome.storage.local.set({ lastBcids: batch.input }).catch(() => {});
  const saved = await withTimeout(chrome.storage.local.get("balanceCache"), 1200, controller.signal).catch(() => null);
  const cached = saved?.balanceCache || {};
  batch.historicalResults = Object.fromEntries(batch.bcids
    .filter((bcid) => cached[bcid]?.status === "ok")
    .map((bcid) => [bcid, cached[bcid]]));
  // Reopened popups read the live batch while snapshots are written in order.
  let progressWrite = saveStarted;
  const updateProgress = ({ phase, bcid, done, result }) => {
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
  };
  let outcome;
  try {
    const queriedResults = await queryBatch(bcids, updateProgress, controller.signal);
    const results = [...batch.results];
    for (const result of queriedResults) {
      const index = batch.bcids.indexOf(result.bcid);
      if (index >= 0) results[index] = result;
    }
    batch.results = results;
    outcome = {
      status: controller.signal.aborted ? "cancelled" : "completed",
      results,
      retryCount: queriedResults.filter((result) => Number.isFinite(result.retryMs)).length,
    };
    if (saved) await saveBalanceCache(cached, queriedResults).catch(() => {});
  } catch (error) {
    outcome = { status: "error", error: error?.message || String(error) };
  }
  // Keep the batch available while its final snapshot is being saved.
  await progressWrite;
  const finished = { ...batch, ...outcome, elapsedMs: Date.now() - batch.startedAt, pending: {} };
  await chrome.storage.session.set({ [BATCH_STORAGE_KEY]: finished }).catch(() => {});
  latestBatch = finished;
  if (activeBatchController === controller) activeBatchController = undefined;
}

function startBalanceBatch(input, bcids, targets = bcids, previousResults = []) {
  const retryOnly = targets !== bcids;
  const pendingIds = new Set(targets);
  const controller = new AbortController();
  activeBatchController = controller;
  const batch = {
    status: "running",
    batchId: crypto.randomUUID(),
    input,
    bcids,
    total: bcids.length,
    targetTotal: targets.length,
    retryOnly,
    startedAt: Date.now(),
    done: 0,
    pending: {},
    historicalResults: {},
    results: bcids.map((bcid, index) => pendingIds.has(bcid) ? null : previousResults[index]),
  };
  latestBatch = batch;
  runBalanceBatch(batch, targets, controller).catch((error) => {
    latestBatch = { ...batch, status: "error", error: error?.message || String(error) };
    activeBatchController = undefined;
  });
  return batch;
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
    sendResponse({ batch: startBalanceBatch(String(msg.input || ""), bcids) });
    return;
  }
  if (msg?.type === "retryFailed") {
    getLatestBatch().then((saved) => {
      const previous = latestBatch || saved;
      if (previous?.status === "running" || (previous && previous.batchId !== msg.batchId)) {
        return sendResponse({ batch: previous });
      }
      if (!["completed", "cancelled"].includes(previous?.status)) {
        return sendResponse({ error: "没有可重试的查询结果" });
      }
      const targets = previous.results.filter((entry) => entry && entry.status !== "ok").map((entry) => entry.bcid);
      if (!targets.length) return sendResponse({ error: "没有需要重试的广告户" });
      sendResponse({ batch: startBalanceBatch(previous.input, previous.bcids, targets, previous.results) });
    }).catch(() => sendResponse({ error: "无法读取上一次查询结果" }));
    return true;
  }
  if (msg?.type === "cancelBatch") {
    if (latestBatch?.status === "running" && latestBatch.batchId === msg.batchId && activeBatchController) {
      latestBatch.cancelRequested = true;
      activeBatchController.abort();
    }
    sendResponse({ batch: latestBatch });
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
      await chrome.storage.local.set({
        paymentQuery: {
          requests: captured.map((request) => ({ ...request, sourceBcid: captureBcid })),
          sourceBcid: captureBcid,
        },
      });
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

function paymentRequestKey(request, sourceBcid) {
  const sourceId = new RegExp("(?<!\\d)" + sourceBcid + "(?!\\d)", "g");
  return [request.method, request.url.replace(sourceId, "{advertiser_id}"), (request.body || "").replace(sourceId, "{advertiser_id}")].join("\n");
}

async function saveAutomaticRequest(request, sourceBcid) {
  const saved = await chrome.storage.local.get("paymentQuery");
  const paymentQuery = saved?.paymentQuery || {};
  const reusableRequests = (Array.isArray(paymentQuery.requests) ? paymentQuery.requests : [])
    .map((item) => ({ ...item, sourceBcid: item?.sourceBcid || paymentQuery.sourceBcid }))
    .filter((item) => canReuseRequest(item, item.sourceBcid));
  const incoming = { ...request, sourceBcid };
  const incomingKey = paymentRequestKey(incoming, sourceBcid);
  const requests = [incoming, ...reusableRequests
    .filter((item) => paymentRequestKey(item, item.sourceBcid) !== incomingKey)];
  await chrome.storage.local.set({
    paymentQuery: { requests: requests.slice(0, 3), sourceBcid },
  });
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
    const automaticBcid = automaticCaptureTabs.get(details.tabId);
    queueCapture(async () => {
      const state = await chrome.storage.session.get(["captureActive", "captureTabId", "captureBcid", "captured"]);
      const manualCapture = !!state.captureActive && details.tabId === state.captureTabId;
      const sourceBcid = manualCapture ? state.captureBcid : automaticBcid;
      if (!sourceBcid) return;
      const request = {
        method: details.method,
        url: details.url,
        body: requestBodyText(details.requestBody),
      };
      if (!canReuseRequest(request, sourceBcid)) return;
      if (manualCapture) {
        const list = state.captured || [];
        if (list.some((item) => item.method === request.method && item.url === request.url && item.body === request.body)) return;
        list.push(request);
        await chrome.storage.session.set({ captured: list.slice(-3) });
        return;
      }
      await saveAutomaticRequest(request, sourceBcid);
    }).catch(() => {});
  },
  { urls: ["https://ads.tiktok.com/*"] },
  ["requestBody"]
);
