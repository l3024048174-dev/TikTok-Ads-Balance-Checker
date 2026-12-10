# TikTok Ads Balance Checker

Chrome extension for batch-checking TikTok Ads account balances, with automatic balance selection and optional reuse of captured payment requests.

This is an independent third-party extension and is not affiliated with or endorsed by TikTok. The original wallet-and-balance icon was designed for this project and uses no TikTok logo or artwork. TikTok's [design guidelines](https://developers.tiktok.com/docs/en/getting-started-design-guidelines) were consulted when selecting an original icon.

TikTok 广告余额查询浏览器扩展

粘贴广告户名称和广告户 ID，扩展会从文本中提取 19 位 ID，批量查询 TikTok 广告管理平台付款页余额，并把结果按广告户名称、ID 和余额输出。

## 查询规则

- 固定预算读取预算卡里的「剩余预算」或 `Remaining`。
- 预算为「不限」或 `Unlimited` 时，读取「可用信用额度」或 `Available credit balance`。

支持一次粘贴多个广告户；名称可与 ID 同行，也可放在 ID 相邻行。旧的「余额：」或「账户余额：」行会被忽略，重复 ID 会自动去重。开头说明和末尾备注会保留。点击「复制结果」会按以下格式复制，每个账户之间空一行：

```text
广告户：BF-Example-MY-548-01
广告户ID：7000000000000000001
余额：$1,054.63
```

付款页显示「暂无权限/权限不足」时，余额会标为「确认BC主体！」并以红色显示。

## 安装（Chrome / Edge）

1. 打开扩展管理页：
   - Chrome：地址栏输入 `chrome://extensions`
   - Edge：地址栏输入 `edge://extensions`
2. 打开右上角「开发者模式」
3. 点「加载已解压的扩展程序」，选择包含 `manifest.json` 的文件夹
4. 固定扩展到工具栏（点拼图图标 → 图钉）

## 使用

1. 确认已在**当前浏览器**登录 TikTok 广告管理平台
2. 点扩展图标，粘贴包含广告户名称和 ID 的文本；可粘贴多行或表格行
3. 点「查询全部」（或 Ctrl+Enter）

扩展最多同时查询 3 个广告户，并错开打开付款页。首轮查询全部派发后，空出的名额可用于重试，每户最多重试一次。付款页读完会自动关闭，结果按输入顺序排列。查询完成后会显示总耗时与重试户数，悬停单户状态可查看耗时和重试原因。清单会自动记住，下次打开还在。

粘贴清单后，输入框会提示错误位数的 ID、重复 ID 和缺少名称的账户。无效 ID 会跳过，重复 ID 只查询一次，缺少名称的账户仍可按 ID 查询。

切换窗口时，查询会继续在后台运行。重新打开扩展可查看当前进度或本次浏览器会话中最近一次的结果。查询中可点击「取消查询」，保留已经完成的结果并关闭扩展创建的临时付款页。完成或取消后，可点击「仅重试失败」，重新查询未成功的账户，并保留已成功结果。

结果表会显示成功余额的读取时间与来源。扩展在本机保存最近 500 个账户的成功余额，查询中或查询失败时，表格可显示带有读取时间的「历史余额」。历史余额不会写入复制的结果。点击「复制结果」后，按钮下方会显示复制状态。

## 状态说明

| 状态 | 含义 | 处理 |
|---|---|---|
| 成功 | 已读出余额 | — |
| 登录失效 | 当前浏览器未登录或登录过期 | 先登录再试 |
| 暂无权限 | 页面显示权限不足 | 检查当前账号是否有对应 BC 主体权限 |
| 未找到 | 页面里没找到预算/额度字段 | 确认 BCID 正确、有访问权限，或账户类型特殊 |
| 失败 | 打开页面失败或超时 | 检查网络后重试 |

## 调优

- **后台页渲染限流**：TikTok 偶发对后台标签页限流，导致读不到。若大量「失败/超时」，把 `background.js` 里 `chrome.tabs.create({ url, active: false })` 的 `active` 改成 `true`（前台打开，读完自动关，会闪标签页）。
- **余额字段加载较慢**：付款页首次打开后最多等待 45 秒，重试时最多等待 15 秒。悬停失败账户的状态可查看原因。

## 接口加速

普通查询会从扩展为该次查询打开的付款页中自动捕获可复用的余额请求，并将不含令牌、密码、签名或会话 ID 的请求模板保存在本机扩展存储中。后续查询会自动尝试复用模板并解析余额，无需每次点击「开始捕获」或「保存接口」。首次查询仍需等待付款页返回余额，自动捕获主要用于加快后续查询。若自动捕获不可用，仍可手动点击「开始捕获」，刷新付款页或点「查看明细」，然后点击「保存接口」。接口请求还在等待时，扩展会在约 0.75 秒后安排打开付款页，优先采用先通过校验的结果。

接口连续两次无法返回可用结果或超过 0.75 秒仍未返回时，扩展会暂停优先尝试接口 5 分钟，期间使用付款页查询。已经发出的并发请求仍会继续处理，之后会重新尝试接口。

接口需要动态签名、特殊参数或 TikTok 改变响应格式时，自动请求可能无法使用，此时页面读取仍会提供结果。自动捕获只监听扩展本次查询打开的付款页。捕获的请求不会上传，也不需要复制给别人。

## 文件结构

```
TikTok-Ads-Balance-Checker/
├── manifest.json   扩展配置
├── background.js   后台逻辑：接口复用、批量开标签页、注入提取、汇总返回
├── popup.html      界面
├── popup.css       样式
├── popup.js        交互
├── icons/          扩展图标
└── assets/         图标源文件
```
