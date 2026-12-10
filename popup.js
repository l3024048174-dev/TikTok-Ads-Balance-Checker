const textarea = document.getElementById("bcids");
const btn = document.getElementById("query");
const copyBtn = document.getElementById("copy");
const cancelBtn = document.getElementById("cancel");
const retryBtn = document.getElementById("retry");
const inputCheck = document.getElementById("inputCheck");
const progress = document.getElementById("progress");
const progText = document.getElementById("progText");
const progFill = document.getElementById("progFill");
const result = document.getElementById("result");
const reportPreview = document.getElementById("reportPreview");
const tbody = document.getElementById("tbody");
const msgEl = document.getElementById("msg");
const copyStatus = document.getElementById("copyStatus");
const REPORT_FOOTER = "以上为在用账户余额，后台显示数据存在缓冲，最终数据以BC商务中心显示为准";

let lastResults = [];
let lastReportMeta = { prefix: "", suffix: "" };
let batchPoll;
let shownBatch;
let batchRequest = 0;

function parseBcids(input = textarea.value) {
  const lines = input.split(/\r?\n/).map((line, index) => ({ text: line.trim(), number: index + 1 }))
    .filter((line) => line.text);
  const seen = new Set();
  const rows = lines.map((line) => line.text);
  const invalidLines = [];
  let duplicates = 0;
  const isName = (s) => {
    const value = s.trim()
      .replace(/(?:^|[\s|,，])(?:广告(?:户|账[户号])?\s*ID|BCID|ID)(?=\s|[:：]|$)\s*[:：]?\s*/gi, " ")
      .trim()
      .replace(/^广告(?:户|账[户号])(?:名称|名)?\s*[:：]\s*/i, "")
      .replace(/^[\s|,，:：]+|[\s|,，:：-]+$/g, "");
    return value && !/^\d+$/.test(value) && !/^(?:账户)?余额\s*[:：]/.test(value)
      && !/^账户余额见明细/.test(value) && !/^以上为在用账户余额/.test(value)
      && !/^(?:BCID|ID|广告(?:户|账[户号])?(?:\s*ID|名称|名))$/i.test(value)
      ? value
      : "";
  };

  // 同时支持名称在 ID 前、后或同行，ID 始终按字符串处理。
  const parsedRows = lines.map(({ text, number }) => {
    const explicitId = text.match(/(?:^|[\s|,，])(?:广告(?:户|账[户号])?\s*ID|BCID|ID)\s*[:：]\s*([^\s|,，]*)/i);
    const longNumbers = [...text.matchAll(/(?<!\d)\d{10,}(?!\d)/g)];
    const invalid = explicitId
      ? !/^\d{19}$/.test(explicitId[1])
      : (/^\d+$/.test(text) && text.length !== 19)
        || (!/^(?:账户)?余额\s*[:：]/.test(text) && longNumbers.some((match) => match[0].length !== 19));
    if (invalid) invalidLines.push(number);
    return {
      invalid,
      matches: invalid ? [] : [...text.matchAll(/(?<!\d)(\d{19})(?!\d)/g)],
      accountName: invalid ? "" : isName(text.replace(/(?<!\d)\d{19}(?!\d)/g, "")),
    };
  });
  const usedNameRows = new Set();
  const found = [];
  for (let i = 0; i < parsedRows.length; i += 1) {
    const { matches, accountName: sameRowName } = parsedRows[i];
    if (!matches.length) continue;

    let adjacentName = "";
    let nameIndex = i;
    if (!sameRowName) {
      for (const step of [-1, 1]) {
        for (let j = i + step; j >= 0 && j < parsedRows.length; j += step) {
          if (parsedRows[j].invalid || parsedRows[j].matches.length || usedNameRows.has(j)) break;
          if (parsedRows[j].accountName) {
            adjacentName = parsedRows[j].accountName;
            nameIndex = j;
            usedNameRows.add(j);
            break;
          }
        }
        if (adjacentName) break;
      }
    }

    for (const match of matches) {
      found.push({
        bcid: match[1],
        accountName: sameRowName || adjacentName || "广告户名称未提供",
        sourceStartIndex: Math.min(i, nameIndex),
        sourceEndIndex: Math.max(i, nameIndex),
      });
    }
  }
  const accounts = [];
  for (const { sourceStartIndex, sourceEndIndex, ...account } of found) {
    if (seen.has(account.bcid)) {
      duplicates += 1;
      continue;
    }
    seen.add(account.bcid);
    accounts.push(account);
  }
  const firstStart = found.length ? Math.min(...found.map((a) => a.sourceStartIndex)) : rows.length;
  const lastEnd = found.length ? Math.max(...found.map((a) => a.sourceEndIndex)) : -1;
  const prefix = rows.slice(0, firstStart).filter((_, index) => !parsedRows[index].invalid).join("\n");
  const suffix = rows.slice(lastEnd + 1).filter((line, index) =>
    !parsedRows[lastEnd + 1 + index].invalid && !/^(?:账户)?余额\s*[:：]/.test(line)).join("\n");
  return { accounts, prefix, suffix, invalidLines, duplicates };
}

function validateInput() {
  const { accounts, invalidLines, duplicates } = parseBcids();
  const missingNames = accounts.filter((account) => account.accountName === "广告户名称未提供").length;
  const visibleLines = invalidLines.slice(0, 5).join("、");
  inputCheck.textContent = [
    invalidLines.length && `第 ${visibleLines} 行${invalidLines.length > 5 ? "等 " + invalidLines.length + " 行" : ""}的 ID 需为 19 位数字，查询时会跳过。`,
    duplicates && `${duplicates} 个重复 ID 只查一次。`,
    missingNames && `${missingNames} 个广告户缺少名称，可按 ID 查询。`,
  ].filter(Boolean).join(" ");
  return accounts;
}

function buildReportSuffix(suffix) {
  const notes = [];
  let footer = REPORT_FOOTER + "~";
  for (const line of suffix.split("\n").filter(Boolean)) {
    if (line.replace(/(?:\\?~|～|。)$/, "") === REPORT_FOOTER) {
      footer = line.replace(/\\~$/, "~");
    } else {
      notes.push(line);
    }
  }
  return [notes.join("\n"), footer].filter(Boolean).join("\n\n");
}

async function query() {
  if (btn.disabled) return;
  const input = textarea.value;
  const accounts = validateInput();
  if (!accounts.length) {
    msgEl.textContent = "没有识别到 19 位广告户 ID，请粘贴广告户名称和 ID";
    textarea.focus();
    return;
  }
  msgEl.textContent = "识别到 " + accounts.length + " 个广告户 ID，开始查询…";
  await sendBatchCommand({ type: "queryBatch", input, bcids: accounts.map((a) => a.bcid) });
}

async function sendBatchCommand(message) {
  const request = ++batchRequest;
  clearTimeout(batchPoll);
  btn.disabled = true;
  copyBtn.disabled = true;
  retryBtn.disabled = true;
  cancelBtn.disabled = true;
  copyStatus.textContent = "";
  try {
    const response = await chrome.runtime.sendMessage(message);
    if (request !== batchRequest) return;
    if (!response?.batch) throw new Error(response?.error || "后台未启动查询");
    showBatch(response.batch);
  } catch (error) {
    if (request !== batchRequest) return;
    showBatch(shownBatch);
    msgEl.textContent = "查询失败：" + error.message;
  }
}

function showBatch(batch) {
  clearTimeout(batchPoll);
  shownBatch = batch;
  const running = batch?.status === "running";
  const finished = ["completed", "cancelled"].includes(batch?.status);
  btn.disabled = running;
  cancelBtn.hidden = !running;
  cancelBtn.disabled = !!batch?.cancelRequested;
  retryBtn.hidden = !finished || !batch.results.some((entry) => entry && entry.status !== "ok");
  retryBtn.disabled = retryBtn.hidden;
  progress.hidden = !running;
  if (running || finished) {
    const { accounts, prefix, suffix } = parseBcids(batch.input);
    lastReportMeta = { prefix, suffix: buildReportSuffix(suffix) };
    const accountNames = new Map(accounts.map((a) => [a.bcid, a.accountName]));
    const rows = batch.bcids.map((bcid, index) => ({
      bcid,
      status: batch.pending[bcid] || "queued",
      ...batch.results[index],
      accountName: accountNames.get(bcid) || "广告户名称未提供",
      historical: batch.historicalResults?.[bcid],
    }));
    renderResults(rows, running);
  }
  if (running) {
    const pending = Object.entries(batch.pending);
    const active = pending.filter(([, phase]) => phase !== "retryQueued");
    const queued = pending.length - active.length;
    const targetTotal = batch.targetTotal ?? batch.total;
    progText.textContent = (batch.retryOnly ? "重试 " : "") + batch.done + " / " + targetTotal
      + (active.length ? "（" + active.length + " 个查询中）" : "");
    progFill.style.width = Math.round((batch.done / targetTotal) * 100) + "%";
    const ids = active.map(([id, phase]) => phase === "retrying" ? id + "（重试）" : id);
    msgEl.textContent = batch.cancelRequested ? "正在取消查询并关闭临时付款页…" : [
      ids.length ? "正在查询：" + ids.join("、") : "正在处理查询任务…",
      queued ? queued + " 个广告户等待空闲名额重试" : "",
    ].filter(Boolean).join("。");
    batchPoll = setTimeout(refreshBatch, 700);
    return;
  }
  if (!finished) {
    copyBtn.disabled = true;
    result.hidden = true;
    reportPreview.hidden = true;
    if (batch?.status === "error") msgEl.textContent = "查询失败：" + batch.error;
    return;
  }
  const successCount = batch.results.filter((entry) => entry?.status === "ok").length;
  const elapsedText = Number.isFinite(batch.elapsedMs) ? "，总耗时 " + (batch.elapsedMs / 1000).toFixed(1) + " 秒" : "";
  const retryText = Number.isInteger(batch.retryCount) ? "，重试 " + batch.retryCount + " 户" : "";
  const completion = batch.status === "cancelled" ? "已取消查询" : batch.retryOnly ? "重试完成" : "查询完成";
  msgEl.textContent = completion + "，成功 " + successCount + " / " + batch.total + elapsedText + retryText;
}

async function refreshBatch(restoreInput = false) {
  const request = batchRequest;
  try {
    const response = await chrome.runtime.sendMessage({ type: "getBalanceBatch" });
    if (request !== batchRequest) return;
    if (!response || response.error) throw new Error(response?.error || "后台未返回查询状态");
    if (restoreInput && !textarea.value) {
      textarea.value = response.batch?.input || "";
      if (!textarea.value) {
        chrome.storage.local.get("lastBcids").then((saved) => {
          if (!textarea.value && !btn.disabled) {
            textarea.value = saved.lastBcids || "";
            validateInput();
          }
        }).catch(() => {});
      }
      validateInput();
    }
    showBatch(response.batch);
  } catch {
    if (request !== batchRequest) return;
    msgEl.textContent = "暂时无法读取查询状态，正在重连…";
    batchPoll = setTimeout(() => refreshBatch(restoreInput), 1500);
  }
}

function statusText(r) {
  if (r.status === "ok") return "成功";
  if (r.status === "auth") return "登录失效";
  if (r.status === "nopermission") return "暂无权限";
  if (r.status === "notfound") return "未找到";
  if (r.status === "cancelled") return "已取消";
  if (r.status === "started") return "查询中";
  if (r.status === "retrying") return "重试中";
  if (r.status === "retryQueued") return "等待重试";
  if (r.status === "queued") return "等待查询";
  return "失败";
}

const readTimeFormat = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function renderResults(results, running) {
  lastResults = running ? [] : results;
  result.hidden = false;
  tbody.innerHTML = "";
  for (const r of results) {
    const tr = document.createElement("tr");
    tr.className = { ok: "ok", auth: "auth", nopermission: "nopermission", notfound: "nf", error: "err" }[r.status] || "";

    const tdName = document.createElement("td");
    tdName.textContent = r.accountName || "广告户名称未提供";

    const tdBcid = document.createElement("td");
    tdBcid.textContent = r.bcid;
    tdBcid.className = "mono";

    const tdType = document.createElement("td");
    tdType.textContent = r.type || "-";

    const tdAmount = document.createElement("td");
    tdAmount.className = "amt";
    tdAmount.textContent = r.status === "ok" ? "$" + r.amount : (r.status === "nopermission" ? "确认BC主体！" : "-");
    if (r.status !== "ok" && r.historical) {
      const history = document.createElement("span");
      history.className = "historical-balance";
      history.textContent = "历史余额 $" + r.historical.amount;
      if (Number.isFinite(r.historical.queriedAt)) {
        const timestamp = document.createElement("span");
        timestamp.className = "read-info";
        timestamp.textContent = readTimeFormat.format(r.historical.queriedAt);
        history.appendChild(timestamp);
      }
      tdAmount.appendChild(history);
    }

    const tdStatus = document.createElement("td");
    tdStatus.className = "result-detail";
    tdStatus.textContent = statusText(r);
    const source = r.source === "api" ? "接口" : r.source === "page" ? "付款页" : "";
    if (source || Number.isFinite(r.queriedAt)) {
      const readInfo = document.createElement("span");
      readInfo.className = "read-info";
      readInfo.textContent = [
        source,
        Number.isFinite(r.queriedAt) ? "读取于 " + readTimeFormat.format(r.queriedAt) : "",
      ].filter(Boolean).join(" · ");
      tdStatus.appendChild(readInfo);
    }
    const queryTime = Number.isFinite(r.queryMs) ? "查询耗时：" + (r.queryMs / 1000).toFixed(1) + " 秒" : "";
    const retryTime = Number.isFinite(r.retryMs)
      ? "首轮 " + ((r.queryMs - r.retryMs) / 1000).toFixed(1) + " 秒，重试 " + (r.retryMs / 1000).toFixed(1) + " 秒"
      : "";
    const retryReason = r.firstAttemptMessage && "重试原因：" + r.firstAttemptMessage;
    tdStatus.title = [
      r.message, queryTime, retryTime, retryReason, r.pageUrl && "实际页面：" + r.pageUrl, r.snippet && "页面片段：" + r.snippet,
    ]
      .filter(Boolean).join("\n");

    tr.appendChild(tdName);
    tr.appendChild(tdBcid);
    tr.appendChild(tdType);
    tr.appendChild(tdAmount);
    tr.appendChild(tdStatus);
    tbody.appendChild(tr);
  }
  copyBtn.disabled = running || !results.length;
  reportPreview.hidden = running;
  if (!running) reportPreview.innerHTML = buildReportHtml(results);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[ch]);
}

function buildReportHtml(results) {
  const prefix = lastReportMeta.prefix
    ? `<div>${escapeHtml(lastReportMeta.prefix).replace(/\n/g, "<br>")}</div>`
    : "";
  const blocks = results.map((r) => {
    const balance = r.status === "ok"
      ? "$" + escapeHtml(r.amount)
      : (r.status === "nopermission" ? '<span class="permission-note" style="color:#dc2626;font-weight:700">确认BC主体！</span>' : "-");
    return `<div>广告户：${escapeHtml(r.accountName || "广告户名称未提供")}<br>广告户ID：${escapeHtml(r.bcid)}<br>余额：${balance}</div>`;
  }).join("<br><br>");
  const suffix = lastReportMeta.suffix
    ? `<div>${escapeHtml(lastReportMeta.suffix).replace(/\n/g, "<br>")}</div>`
    : "";
  return [prefix, blocks, suffix].filter(Boolean).join("<br><br>");
}

async function copyResults() {
  if (!lastResults.length) return;
  const count = lastResults.length;
  copyStatus.textContent = "";
  const blocks = lastResults.map((r) => {
    const balance = r.status === "ok" ? "$" + r.amount : (r.status === "nopermission" ? "确认BC主体！" : "-");
    return ["广告户：" + (r.accountName || "广告户名称未提供"), "广告户ID：" + r.bcid, "余额：" + balance].join("\n");
  });
  const text = [lastReportMeta.prefix, blocks.join("\n\n"), lastReportMeta.suffix].filter(Boolean).join("\n\n");
  const html = buildReportHtml(lastResults);
  try {
    if (navigator.clipboard.write && typeof ClipboardItem !== "undefined") {
      await navigator.clipboard.write([new ClipboardItem({
        "text/plain": new Blob([text], { type: "text/plain" }),
        "text/html": new Blob([html], { type: "text/html" }),
      })]);
    } else {
      await navigator.clipboard.writeText(text);
    }
    copyStatus.classList.remove("copy-error");
    copyStatus.textContent = "✓ 复制成功，已复制 " + count + " 条结果";
  } catch {
    copyStatus.classList.add("copy-error");
    copyStatus.textContent = "复制失败，请手动选中结果文本复制";
  }
}

btn.addEventListener("click", query);
cancelBtn.addEventListener("click", () => sendBatchCommand({ type: "cancelBatch", batchId: shownBatch?.batchId }));
retryBtn.addEventListener("click", () => sendBatchCommand({ type: "retryFailed", batchId: shownBatch?.batchId }));
copyBtn.addEventListener("click", copyResults);
textarea.addEventListener("input", validateInput);
textarea.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    query();
  }
});

const capStart = document.getElementById("capStart");
const capStop = document.getElementById("capStop");

capStart.addEventListener("click", async () => {
  const { accounts } = parseBcids();
  if (!accounts.length) {
    msgEl.textContent = "请先粘贴一个广告户 ID，接口捕获需要用它作为请求模板";
    textarea.focus();
    return;
  }
  msgEl.textContent = "正在开启抓取…";
  let ok = false;
  try {
    const r = await chrome.runtime.sendMessage({ type: "captureStart", bcid: accounts[0]?.bcid || "" });
    ok = !!(r && r.ok);
  } catch (e) {
    ok = false;
  }
  if (!ok) {
    msgEl.textContent = "开启失败，请先到 chrome://extensions 重新加载扩展再试";
    return;
  }
  capStop.disabled = false;
  msgEl.textContent = "接口捕获已开启，付款页已打开。刷新页面或点「查看明细」后回来保存接口";
});

capStop.addEventListener("click", async () => {
  capStop.disabled = true;
  let resp = null;
  try {
    resp = await chrome.runtime.sendMessage({ type: "captureStop" });
  } catch (e) {}
  if (!resp || resp.error) {
    msgEl.textContent = "保存接口失败，请重新捕获";
    return;
  }
  if (!resp.count) {
    msgEl.textContent = "没有捕获到可用请求，请重新开始并刷新付款页或点「查看明细」";
    return;
  }
  msgEl.textContent = "已在本机保存 " + resp.count + " 个查询请求。接口响应可核对时自动采用，其他情况读取付款页";
});

if (chrome.storage) {
  chrome.storage.session
    .get("captureActive")
    .then((v) => {
      if (v && v.captureActive) {
        capStop.disabled = false;
        msgEl.textContent = "接口捕获进行中，完成付款页操作后回来点「保存接口」";
      }
    })
    .catch(() => {});
}

btn.disabled = true;
refreshBatch(true);
