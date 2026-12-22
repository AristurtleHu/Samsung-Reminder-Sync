# Samsung Reminder → Google Calendar 同步

把三星云「提醒」（Samsung Reminder）导出并增量同步到 Google 日历里一个叫 **Todo** 的日历。
零第三方依赖，只需要 Node 22+ 和本机已安装的 Samsung Internet for Windows、Google Chrome。

## 文件

| 文件 | 作用 |
|---|---|
| `export.mjs` | 借 Samsung Internet 里已登录的三星账号，从三星云 API 拉取全部提醒，输出 `out/reminders.json`、`out/reminders.raw.json`、`out/samsung-reminders.ics` |
| `sync-to-gcal.mjs` | 把 `reminders.json` 增量同步到 Google 日历（新建 / 更新 / 删除） |
| `fake-reminders.json` | 4 条假数据，用来测试同步链路，不碰真实提醒 |
| `README.md` | 本文件 |

运行时会在脚本目录下生成：

```
out/
├── reminders.json        # 归一化后的提醒（同步用）
├── reminders.raw.json    # 三星云原始字段
├── samsung-reminders.ics # 可导入任意日历的 ICS
└── gcal-state.json       # 增量同步状态（calendarId + 每条提醒的 eventId/hash）
.gcal-chrome-profile/     # 独立 Chrome profile（和日常 Chrome 隔离，首次 --login 生成）
```

---

## 一、环境准备（第一次用）

### 1. 安装 Node.js 22+

到 <https://nodejs.org/> 下载 LTS 安装即可。命令行确认：

```bash
node -v      # 需要 v22 或更高
```

> 用到内置 `fetch` / `WebSocket`，不需要 `npm install`。

### 2. 安装 Samsung Internet for Windows（导出脚本用）

`export.mjs` 靠 Samsung Internet 自带的已签名日历扩展拿三星云 token，所以必须装它并登录三星账号。

1. 下载安装包：<https://browser.samsung.com/media/x64_SamsungBrowserSetup.exe>
2. 双击安装，或静默安装（PowerShell / CMD）：

   ```powershell
   .\x64_SamsungBrowserSetup.exe /S
   ```

   默认装到：`C:\Program Files\Samsung\Internet\Application\samsunginternet.exe`
3. 打开 Samsung Internet，登录**存有提醒的那个三星账号**（设置 → 账号 → 添加账号 → 三星账号）
4. 登录后**完全关闭** Samsung Internet 再跑脚本（脚本会自己用隐藏窗口重新启动它）

> 如果不想让脚本自己启动，也可以手动开 CDP 端口 9226 后用 `--no-launch` 复用：
> `samsunginternet.exe --remote-debugging-port=9226`

### 3. 安装 Google Chrome（同步脚本用）

到 <https://www.google.com/chrome/> 安装。脚本会用**独立 profile**（`.gcal-chrome-profile/`）启动 Chrome，不会动你日常在用的 Chrome 窗口。

### 4. 登录 Google（只需一次）

```bash
node sync-to-gcal.mjs --login
```

会弹出一个独立的 Chrome 窗口：

1. 选/输入你的 Google 账号，完成登录
2. 如果有两步验证，**勾选「在此计算机上不再询问」/「记住此设备」**（关键！不勾的话拿到的 cookie 不完整，API 会 401）
3. 登录成功后脚本会等待页面跳转稳定、调一次 Calendar API 验证通过，然后自动关掉这个窗口

---

## 二、快速开始

```bash
# 1) 首次：登录 Google（打开独立 Chrome 窗口，登录成功后自动验证并关闭）
node sync-to-gcal.mjs --login

# 2) 用假数据试跑（只读，不写 Google）
node sync-to-gcal.mjs --data ./fake-reminders.json --dry-run

# 3) 真实同步：先导出三星提醒，再同步到 Google 日历
node export.mjs && node sync-to-gcal.mjs

# 4) 离线自检（不联网、不开浏览器）
node export.mjs --self-test
node sync-to-gcal.mjs --self-test
```

---

## 三、两个脚本分别干什么

### `export.mjs` — 从三星云拉取提醒

1. 启动隐藏的 Samsung Internet（CDP 9226），复用你已登录三星账号的 profile
2. 打开已签名的日历扩展页 `chrome-extension://bhbojgnklikmfoopegjhgfbklnpbjboa/src/index.html`
3. 在扩展页里调 `chrome.credentials.getAccessToken({provider:'samsung'})`，拿到 `x-sc-access-token` / `x-sc-uid` / `x-sc-dvc-id`
4. 分页拉取提醒 id（`GET /data/v2/com.samsung.android.app.reminder`，每页 500 条），再每批 100 条拉详情（`POST .../get`）
5. 归一化：标题、备注、清单、完成态、`startMs`、`rrule`（没有时回退 `alarmRepeatType`）
6. 写出 `out/reminders.raw.json`、`out/reminders.json`、`out/samsung-reminders.ics`
7. 关闭浏览器

**ICS 标题**：已完成**或**有重复周期的加 `✓ ` 前缀；全天事件用 `VALUE=DATE`，定时事件 30 分钟 UTC；未完成的重复项写 `RRULE`。

### `sync-to-gcal.mjs` — 同步到 Google 日历

1. 读 `--data` 的提醒 JSON（默认 `out/reminders.json`）
2. 用独立 profile 启动 headless Chrome（CDP 9333），通过 CDP 读 Google cookie（`SAPISID` 等），用 `SAPISIDHASH` 签名调 `https://clients6.google.com/calendar/v3`
3. 在 Google 日历里找名为 `Todo` 的日历，没有就创建
4. 按 `extendedProperties.private.samsungReminderId` 对应到 `gcal-state.json`：
   - 没有记录 → 新建事件
   - 事件 hash 变了 → PATCH 更新
   - hash 一样 → 跳过
   - 状态里有、这次提醒列表里没有 → 删除（`--no-delete` 可关）
5. 写回 `out/gcal-state.json`

**标题规则**：

- **已完成**或**有重复周期**的提醒：标题前加 `✓ `（例如 `✓ 买牛奶`）
- 其它提醒：标题原样
- 已完成的提醒在 Google 日历里标为石墨灰（`colorId: 8`）
- 未完成的重复提醒会带 `RRULE`（支持按月某几天、每周几等）
- 清单（checklist）写在事件描述里：`☑ 已做` / `☐ 未做`
- 描述里附带备注、地点；无日期的提醒按创建日期兜底并注明

---

## 四、参数

### `export.mjs`

| 参数 | 说明 |
|---|---|
| `--out <dir>` | 输出目录（默认 `./out`） |
| `--port <n>` | Samsung Internet CDP 端口（默认 9226） |
| `--profile <dir>` | Samsung Internet profile 目录（默认 `%LOCALAPPDATA%\Samsung\Internet\User Data`） |
| `--browser <exe>` | Samsung Internet 可执行文件路径 |
| `--no-launch` | 不自己启动浏览器，复用已开的 CDP |
| `--strike` | 给已完成标题加 U+0336 删除线（默认关，改用 `✓ ` 前缀） |
| `--self-test` | 离线自检 |
| `--debug` | 详细日志 |

### `sync-to-gcal.mjs`

| 参数 | 说明 |
|---|---|
| `--data <file>` | 提醒 JSON（默认 `./out/reminders.json`） |
| `--calendar <name>` | 目标 Google 日历名（默认 `Todo`） |
| `--state <file>` | 同步状态文件（默认 `./out/gcal-state.json`） |
| `--profile <dir>` | 独立 Chrome profile 目录（默认 `./.gcal-chrome-profile`） |
| `--port <n>` | CDP 端口（默认 9333） |
| `--login` | 打开 Chrome 窗口登录 Google，验证通过后自动关闭 |
| `--dry-run` | 只读：验证登录 + 打印计划动作，不写 Google |
| `--no-delete` | 不删除 Google 里「提醒已消失」的事件 |
| `--no-launch` | 要求 Chrome 已在 CDP 端口监听 |
| `--self-test` | 离线自检 |
| `--debug` | 详细日志 |

---

## 五、定时同步

定时任务本质上就是定期执行：

```bash
cd <脚本目录> && node export.mjs && node sync-to-gcal.mjs
```

首次运行前先执行一次 `node sync-to-gcal.mjs --login` 完成 Google 登录。
如果 Google 会话过期（API 返回 401），重新 `--login` 一次即可（记得勾选「记住此设备」）。

---

## 六、排障

| 现象 | 处理 |
|---|---|
| `SAMSUNG_ACCOUNT_NOT_SIGNED_IN` | 打开 Samsung Internet 登录三星账号后重试 |
| `SAMSUNG_BROWSER_BUSY` | 完全关掉 Samsung Internet 再重试 |
| `SAPISID cookie not found` | 跑一次 `node sync-to-gcal.mjs --login` |
| Google Calendar HTTP 401 | 会话过期或登录时没勾「记住此设备」，重新 `--login` 并勾上 |
| `Dedicated profile not signed in yet` | 还没 `--login`，先登录 |
| `credential unavailable` | Samsung Internet 里日历扩展没登录三星账号，打开它登录一次 |

---

## 七、隐私说明

- `out/reminders*.json`、`out/samsung-reminders.ics` 含真实提醒内容
- 测试请用 `--data ./fake-reminders.json`
