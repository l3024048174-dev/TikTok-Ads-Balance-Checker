const textarea = document.getElementById("bcids");
const btn = document.getElementById("query");
const copyBtn = document.getElementById("copy");
const progress = document.getElementById("progress");
const progText = document.getElementById("progText");
const progFill = document.getElementById("progFill");
const result = document.getElementById("result");
const reportPreview = document.getElementById("reportPreview");
const tbody = document.getElementById("tbody");
const msgEl = document.getElementById("msg");
const copyStatus = document.getElementById("copyStatus");

let lastResults = [];
let lastReportMeta = { prefix: "", suffix: "" };
let batchPoll;

function parseBcids(input = textarea.value) {
  const lines = input.split(/\r?\n/);
  const seen = new Set();
  const rows = lines.map((line) => line.trim()).filter(Boolean);
  const isName = (s) => {
    const value = s.trim()
      .replace(/^(广告户|广告账户|广告户名称|广告账户名称)\s*[:：]\s*/i, "")
      .replace(/(?:广告户ID|广告账户ID|BCID|ID)\s*[:：]?/gi, "")
      .replace(/^[\s|,:：]+|[\s|,:：-]+$/g, "");
    return value && !/^\d+$/.test(value) && !/^(?:账户)?余额\s*[:：]/.test(value)
      && !/^账户余额见明细/.test(value) && !/^以上为在用账户余额/.test(value)
      && !/^(BCID|ID|广告户ID|广告账户ID|广告户名称|广告账户名称)$/i.test(value)
      ? value
      : "";
  };

  const found = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    // TikTok 广告户 ID 通常为 19 位；仅提取 ID，忽略名称、表头及其他文本。
    const matches = [...row.matchAll(/(?<!\d)(\d{19})(?!\d)/g)];
    if (!matches.length) continue;

    for (const match of matches) {
      const bcid = match[1];
      if (seen.has(bcid)) continue;
      seen.add(bcid);

      const sameRowName = isName(row.replace(/(?<!\d)\d{19}(?!\d)/g, "").replace(/[\s|,:：-]+$/g, ""));
      let adjacentName = "";
      let nameIndex = i;
      if (!sameRowName && i > 0) {
        for (let j = i - 1; j >= 0; j -= 1) {
          adjacentName = isName(rows[j]);
          if (adjacentName) { nameIndex = j; break; }
        }
      }
      if (!sameRowName && !adjacentName) {
        for (let j = i + 1; j < rows.length; j += 1) {
          adjacentName = isName(rows[j]);
          if (adjacentName) { nameIndex = j; break; }
        }
      }
      found.push({ bcid, accountName: sameRowName || adjacentName || "广告户名称未提供", sourceStartIndex: sameRowName ? i : nameIndex, sourceIdIndex: i });
    }
  }
  const accounts = found.map(({ sourceStartIndex, sourceIdIndex, ...account }) => account);
  const firstStart = found.length ? Math.min(...found.map((a) => a.sourceStartIndex)) : rows.length;
  const lastId = found.length ? Math.max(...found.map((a) => a.sourceIdIndex)) : -1;
  const prefix = rows.slice(0, firstStart).join("\n");
  const suffix = rows.slice(lastId + 1).filter((line) => !/^(?:账户)?余额\s*[:：]/.test(line)).join("\n");
  return { accounts, prefix, suffix };
}

async function query() {
  if (btn.disabled) return;
  const input = textarea.value;
  const { accounts } = parseBcids(input);
  if (!accounts.length) {
    msgEl.textContent = "没有识别到 19 位广告户 ID，请粘贴广告户名称和 ID";
    textarea.focus();
    return;
  }
  msgEl.textContent = "识别到 " + accounts.length + " 个广告户 ID，开始查询…";
  btn.disabled = true;
  copyBtn.disabled = true;
  copyStatus.textContent = "";
  try {
    const response = await chrome.runtime.sendMessage({
      type: "queryBatch", input, bcids: accounts.map((a) => a.bcid),
    });
    if (!response?.batch) throw new Error(response?.error || "后台未启动查询");
    showBatch(response.batch);
  } catch (error) {
    msgEl.textContent = "查询失败：" + error.message;
    showBatch();
  }
}

function showBatch(batch) {
  clearTimeout(batchPoll);
  const running = batch?.status === "running";
  btn.disabled = running;
  progress.hidden = !running;
  if (running) {
    result.hidden = true;
    reportPreview.hidden = true;
    copyBtn.disabled = true;
    const pending = Object.entries(batch.pending);
    const active = pending.filter(([, phase]) => phase !== "retryQueued");
    const queued = pending.length - active.length;
    progText.textContent = batch.done + " / " + batch.total + (active.length ? "（" + active.length + " 个查询中）" : "");
    progFill.style.width = Math.round((batch.done / batch.total) * 100) + "%";
    const ids = active.map(([id, phase]) => phase === "retrying" ? id + "（重试）" : id);
    msgEl.textContent = [
      ids.length ? "正在查询：" + ids.join("、") : "正在处理查询任务…",
      queued ? queued + " 个广告户等待首轮结束后重试" : "",
    ].filter(Boolean).join("。");
    batchPoll = setTimeout(refreshBatch, 700);
    return;
  }
  if (batch?.status === "error") {
    msgEl.textContent = "查询失败：" + batch.error;
  }
  if (batch?.status !== "completed") {
    copyBtn.disabled = result.hidden || !lastResults.length;
    return;
  }
  const { accounts, prefix, suffix } = parseBcids(batch.input);
  lastReportMeta = { prefix, suffix };
  const accountNames = new Map(accounts.map((a) => [a.bcid, a.accountName]));
  const successCount = batch.results.filter((entry) => entry.status === "ok").length;
  const elapsedSeconds = Math.max(0, (batch.elapsedMs ?? (Date.now() - batch.startedAt)) / 1000);
  msgEl.textContent = "查询完成，成功 " + successCount + " / " + batch.total + "，总耗时 " + elapsedSeconds.toFixed(1) + " 秒";
  renderResults(batch.results.map((r) => ({
    ...r,
    accountName: accountNames.get(r.bcid) || "广告户名称未提供",
  })));
}

async function refreshBatch(restoreInput = false) {
  try {
    const response = await chrome.runtime.sendMessage({ type: "getBalanceBatch" });
    if (!response || response.error) throw new Error(response?.error || "后台未返回查询状态");
    if (restoreInput && !textarea.value) {
      textarea.value = response.batch?.input || "";
      if (!textarea.value) {
        chrome.storage.local.get("lastBcids").then((saved) => {
          if (!textarea.value && !btn.disabled) textarea.value = saved.lastBcids || "";
        }).catch(() => {});
      }
    }
    showBatch(response.batch);
  } catch {
    msgEl.textContent = "暂时无法读取查询状态，正在重连…";
    batchPoll = setTimeout(() => refreshBatch(restoreInput), 1500);
  }
}

function statusText(r) {
  if (r.status === "ok") return "成功";
  if (r.status === "auth") return "登录失效";
  if (r.status === "nopermission") return "暂无权限";
  if (r.status === "notfound") return "未找到";
  return "失败";
}

function renderResults(results) {
  lastResults = results;
  result.hidden = false;
  tbody.innerHTML = "";
  for (const r of results) {
    const tr = document.createElement("tr");
    tr.className = r.status === "ok" ? "ok" : (r.status === "auth" ? "auth" : (r.status === "nopermission" ? "nopermission" : (r.status === "notfound" ? "nf" : "err")));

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

    const tdStatus = document.createElement("td");
    tdStatus.textContent = statusText(r);
    const source = r.source === "api" ? "读取来源：接口" : r.source === "page" ? "读取来源：付款页" : "";
    const queryTime = Number.isFinite(r.queryMs) ? "查询耗时：" + (r.queryMs / 1000).toFixed(1) + " 秒" : "";
    tdStatus.title = [r.message, source, queryTime, r.pageUrl && "实际页面：" + r.pageUrl].filter(Boolean).join("\n");

    tr.appendChild(tdName);
    tr.appendChild(tdBcid);
    tr.appendChild(tdType);
    tr.appendChild(tdAmount);
    tr.appendChild(tdStatus);
    tbody.appendChild(tr);
  }
  copyBtn.disabled = false;
  reportPreview.innerHTML = buildReportHtml(results);
  reportPreview.hidden = false;

  const nf = results.find((r) => r.status === "notfound" && r.snippet);
  if (nf) {
    msgEl.textContent = "页面文本片段（发我可定位）：" + nf.snippet;
  }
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
copyBtn.addEventListener("click", copyResults);
textarea.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    query();
  }
});

btn.disabled = true;
refreshBatch(true);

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
