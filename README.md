# Codex Fingerprint Guard

**中文说明** · [English](#english)

> 发消息前，先给模型做一次“指纹验真”。  
> A quick model-fingerprint check before Codex answers.

[GitHub](https://github.com/Deztal-Lite/codex-fingerprint-guard) · [旧版 / Older v1.0.1 Release](https://github.com/Deztal-Lite/codex-fingerprint-guard/releases/tag/v1.0.1) · MIT

---

## 中文说明

### 这是什么

它像一张模型“试纸”：每次发消息前，让当前模型快速写几串随机数，再把这些数字与参考库中的候选模型指纹比对（随包快照目前覆盖 84 个候选模型）。**同一个对话中途换了路由，也会被下一条消息的检测发现。**

- 当前模型是 `gpt-6.3-astra`，却高置信地“更像”别的模型 → **暂停这一轮**，展示候选模型排名。
- 回复 `继续`（或 `continue`） → **只放行这一条**；下一条消息仍会重新检测。
- 正常匹配、结果不确定、网络错误或没登录 → **放行**，并给出简短提示。

不修改你的 `model_provider`，也不保存聊天内容。

### 安装（最新版源码，3 步）

**要求：** Node.js 22+、Git、支持插件与 hooks 的 Codex 桌面版。原安装流程已在 Windows + Codex `0.179.0-alpha.5.1` 实测。

> 参考库可选自动更新已合并到 `main`。目前 [v1.0.1 Release](https://github.com/Deztal-Lite/codex-fingerprint-guard/releases/tag/v1.0.1) 的旧 ZIP 尚不包含此功能；要使用它，请按以下步骤从最新版源码安装。

1. 打开 PowerShell，下载最新版并安装依赖：

   ```powershell
   git clone https://github.com/Deztal-Lite/codex-fingerprint-guard.git
   cd codex-fingerprint-guard
   npm ci
   ```

2. 在插件目录打开 PowerShell：

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
   ```

3. **完全退出再重开 Codex**（只关窗口不够），在 hooks 审核提示里信任 **Codex Fingerprint Guard**，然后**新开一个聊天**。

> 如果装过旧插件 `Model Degradation Guard` 或 `gpt-relay-fingerprint`，先卸载，避免多个 hook 同时拦截。

### 已安装旧版？

先完全退出 Codex。为避免继续使用旧版插件缓存，在 PowerShell 中卸载旧插件及其本地 marketplace（需能运行 `codex` CLI）：

```powershell
codex plugin remove codex-fingerprint-guard@codex-fingerprint-guard
codex plugin marketplace remove codex-fingerprint-guard
```

- 如果此前用 Release ZIP 安装，按上面的 3 步重新从源码安装。
- 如果此前通过 Git 克隆安装，在原仓库目录执行以下命令：

```powershell
git switch main
git pull --ff-only
npm ci
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

保留个人设置文件。重新安装后完全退出并重开 Codex，信任 hooks，再新开聊天。

### 开启参考库自动更新（可选）

默认关闭，使用随包离线参考库。希望自动获取较新的指纹参考数据时：

1. 在 PowerShell 打开设置文件（如未创建，记事本会提示新建）：

   ```powershell
   $dir = Join-Path $HOME '.codex\codex-fingerprint-guard'
   New-Item -ItemType Directory -Path $dir -Force | Out-Null
   notepad (Join-Path $dir 'settings.json')
   ```

2. 如果是新文件，粘贴以下内容并保存为 `settings.json`（UTF-8 无 BOM）；如果已有设置，只添加或修改 `autoUpdateData`，保留其他字段及正确的 JSON 逗号。

   ```json
   {
     "autoUpdateData": true
   }
   ```

3. 正常发送一条会触发指纹检测的消息。没有近期检查记录时，插件会在实际检测时检查参考库；之后通常间隔至少 24 小时才再次检查，不会在后台定时下载。若下载失败，会保留可用的本地快照。

想关闭时改回 `false`。这只更新参考库，不更新插件代码；关闭后不会再联系参考数据源，仍可使用本地参考库。更新源及隐私说明见下方「注意事项」。

### 用起来会怎样

- **默认每条消息都会检测**：会多等约 20–60 秒，并额外消耗 3 次模型请求，换来的是同一会话中途换路由也能发现。
- 被拦后回复「继续」只放行这一条；下一条消息仍会重新检测。如果想省时间和额度，可以设 `ttlMinutes` / `retrySeconds` 开启缓存（默认 `0` 表示不缓存）。
- 拿不准时不拦；检测出错也不拦（fail-open），不会耽误工作。

### 指纹请求走哪里

默认 `provider=auto` 会**跟随 Codex 当前的模型配置**：

| 你的 Codex 当前配置 | 指纹请求发往 |
| --- | --- |
| 默认 OpenAI / ChatGPT 登录 | 直接用 `~/.codex/auth.json` 的 ChatGPT 登录 |
| 自定义提供方 | 跟随它的 `base_url`、API Key、请求头和代理 |

指纹请求只会发往你为 Codex 配置的同一上游。想强制用当前 ChatGPT 登录，可设 `CODEX_FP_PROVIDER=chatgpt`；想强制直连某个兼容服务，可设 `provider: "custom"` 并填写 `baseUrl` 和 API Key（需要支持 Responses 协议）。

### 支持哪些模型

默认只检测 `gpt-6.3-astra`，由 `settings.json` 的 `models` 控制。随包快照包含 **84 个候选模型**，覆盖 GPT、Claude、Gemini、DeepSeek 等系列，例如 `gpt-6.2-astra`、`gpt-6-astra`、`gpt-6.1-terra`、`gpt-6-sol`。

```json
{ "models": ["gpt-6.3-astra", "gpt-6.2-astra"] }
```

目前只有 `gpt-6.3-astra` 做过真实账号验证；其他模型是否准确取决于 Dubias 参考库。**不在候选库里的模型不要加入 `models`**，否则可能被误判为异常。未加入 `models` 的模型会直接放行，不做检测。

### 可选设置

设置文件：`~/.codex/codex-fingerprint-guard/settings.json`（不存在则全部用默认值）

```json
{
  "enabled": true,
  "mode": "block",
  "provider": "auto",
  "proxy": "auto",
  "ttlMinutes": 0,
  "retrySeconds": 0,
  "autoUpdateData": false,
  "models": ["gpt-6.3-astra"]
}
```

- `mode`：`block` 拦截（默认）；`warn` 只提示、不拦截。
- `provider`：`auto` 跟随 Codex（默认）；`chatgpt` 强制用 ChatGPT 登录；`custom` 用 `baseUrl` + `apiKey` / `apiKeyEnv`。
- `proxy`：`auto` 自动（环境变量 → 系统代理）；`direct` 不使用；也可填 `http://host:port`。
- `models`：只检测这些模型；其他模型直接放行。
- `ttlMinutes` / `retrySeconds`：默认 `0`，每条消息都重新检测；设为正数可分别缓存健康/异常结果（分钟）和未定/错误结果（秒）。
- `autoUpdateData`：默认 `false`，只读取本地缓存，不访问参考数据源；设为 `true` 后，在下一次实际检测时检查参考库（已有 24 小时内的检查记录则跳过），之后按 24 小时间隔检查（可用 `CODEX_FP_AUTO_UPDATE` 覆盖）。第一版没有手动立即更新入口。
- 其他：`count` / `parallel` 默认 3；`effort` 默认 `low`；`timeoutSeconds` 默认 240。
- 常用环境变量：`CODEX_FP_DISABLE=1` 关闭、`CODEX_FP_MODE`、`CODEX_FP_PROVIDER`、`CODEX_FP_PROXY`、`CODEX_FP_AUTH_FILE`。
- 快速关闭：设 `"enabled": false` 或 `CODEX_FP_DISABLE=1`。

### 手动测试

```powershell
node scripts\check.mjs --model gpt-6.3-astra
node scripts\check.mjs --provider chatgpt --json
```

退出码：`0` 通过；`2` 异常；`1` 未定或出错。结果会写入 `~/.codex/codex-fingerprint-guard/last-manual-check.json`。

### 注意事项

- **这是统计指纹，不是官方鉴定**，可能有误报。只有 3 个样本都有效、且 Top-1 ≥ 60% 或当前模型 < 10% 时才会拦。遇到误报，回复「继续」放行这一条即可，或改成 `mode: "warn"`。
- **隐私**：不保存 prompt、模型回复或 API key。状态文件只记录候选概率、样本数和时间；OAuth token 只在内存中使用，必要时刷新并写回 `~/.codex/auth.json`。
- **数据**：随包附带 `data/lmfpd-data.bin` 离线快照（约 12.4 MB，来自 Dubias/lmfpd 公开数据）。自动更新默认关闭；开启后实际检测时检查参考库（距上次检查不足 24 小时则跳过），由 `lmfpd-sdk` 依次尝试更新源 `https://lm.ikale.io/data/` 和备用源 `https://cdn.jsdmirror.com/npm/lmfpd-data@latest/`。只有下载、SDK 校验并通过缓存内记录的 SHA-256 内容校验，且上游 `builtAt` 更新时才原子替换缓存；并发 hook 进程使用临时锁文件 `<缓存路径>.update.lock`（默认为 `data/lmfpd-data.bin.update.lock`）协调更新检查，以减少重复下载和旧快照覆盖新快照的风险。下载失败、校验失败或镜像数据较旧时保留现有快照，在本地快照可用时不影响正常检测，并延后 24 小时再试（本地缓存缺失或损坏且下载失败时同样会记录 `.last-check` 退避 24 小时）。缓存默认位于安装插件目录下的 `data/lmfpd-data.bin`，同目录下的 `lmfpd-data.bin.last-check` 记录上次检查尝试时间；可用 `CODEX_FP_DATA_CACHE` 覆盖缓存路径（此时时间戳文件为 `<缓存路径>.last-check`，锁文件为 `<缓存路径>.update.lock`）。数据检查不发送 API Key、提示词或模型回复，但可能向所访问的数据源暴露 IP（可能访问备用源，因此不承诺每天只暴露一次 IP）。
- **平台**：安装脚本针对 Windows；其他平台可手动执行 `codex plugin marketplace add` 与 `codex plugin add`。

### 开发

```powershell
npm test        # 44 个离线测试
```

测试覆盖配置解析、OAuth 包装、401 刷新、指纹判定、逐条检测、可选 TTL 缓存、参考库自动更新与离线回退、继续只放行本轮和 fail-open。真实健康路径测试需要联网，会消耗 3 次模型请求。

### 许可与来源

- 插件代码：MIT（见 `LICENSE`）。
- `lmfpd-sdk` 与 Dubias 指纹参考数据遵循各自的许可，详见 `node_modules/lmfpd-sdk/LICENSE` 和 `node_modules/lmfpd-sdk/README.md`。
- 指纹参考数据来自 [Dubias / lmfpd](https://github.com/Ikaleio/dubias) 公开数据集（文档：<https://lm.ikale.io>）；欢迎 issue / PR。

---

## English

### What it is

A “litmus test” for the model behind Codex. Before every message, the plugin asks the model to write a few random-number strings and compares them with the reference bank (the bundled snapshot currently covers 84 candidate models). **A route change in the middle of the same conversation is caught by the next message's check.**

- Current model is `gpt-6.3-astra`, but it confidently looks like another model → **pause this turn** and show the candidate ranking.
- Reply `继续` (or `continue`) → **allow only this prompt**; the next message is checked again.
- Normal match, unclear result, network error, or missing login → **allow** with a short notice.

Your `model_provider` is left untouched, and no chat content is stored.

### Install (latest source, 3 steps)

**Requirements:** Node.js 22+, Git, and a Codex desktop build that supports plugins and hooks. The original install process was tested on Windows with Codex `0.179.0-alpha.5.1`.

> Optional reference-data updates are now merged into `main`. The older [v1.0.1 Release](https://github.com/Deztal-Lite/codex-fingerprint-guard/releases/tag/v1.0.1) ZIP does not include this feature yet. Install from the latest source below to use it.

1. Open PowerShell, clone the latest source, and install dependencies:

   ```powershell
   git clone https://github.com/Deztal-Lite/codex-fingerprint-guard.git
   cd codex-fingerprint-guard
   npm ci
   ```

2. Open PowerShell in the plugin directory:

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
   ```

3. **Quit Codex completely and reopen it** (closing the window is not enough), trust **Codex Fingerprint Guard** in the hooks review prompt, then **start a new chat**.

> If you previously installed `Model Degradation Guard` or `gpt-relay-fingerprint`, remove it first so two hooks do not block each other.

### Updating an existing installation

Quit Codex completely. To avoid using a cached copy of the old plugin, remove it and its local marketplace in PowerShell (the `codex` CLI must be available):

```powershell
codex plugin remove codex-fingerprint-guard@codex-fingerprint-guard
codex plugin marketplace remove codex-fingerprint-guard
```

- If you installed from the release ZIP, follow the three source-install steps above.
- If you originally cloned the repository, run these commands in the existing checkout:

```powershell
git switch main
git pull --ff-only
npm ci
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

Keep your personal settings file. After reinstalling, quit and reopen Codex, trust the hooks, and start a new chat.

### Enable automatic reference-data updates (optional)

This is off by default; the bundled offline reference bank is used instead. To opt in to newer reference data:

1. Open the settings file in PowerShell (Notepad will offer to create it if it doesn't exist):

   ```powershell
   $dir = Join-Path $HOME '.codex\codex-fingerprint-guard'
   New-Item -ItemType Directory -Path $dir -Force | Out-Null
   notepad (Join-Path $dir 'settings.json')
   ```

2. For a new file, paste the following and save it as `settings.json` (UTF-8 without BOM). If you already have settings, only add or edit `autoUpdateData`, keeping the other fields and valid JSON commas.

   ```json
   {
     "autoUpdateData": true
   }
   ```

3. Send a message that triggers a fingerprint check. If there is no recent check record, the plugin checks for updated reference data during detection. Further checks are normally at least 24 hours apart, not scheduled background downloads. A failed download keeps the usable local snapshot.

To opt out again, set the value to `false`. This updates only reference data, not the plugin itself. Disabling it stops contact with reference-data hosts and continues using the local reference bank. See Notes and safety below for sources and privacy details.

### What happens when you chat

- **Every message is checked by default**: expect roughly 20–60 extra seconds and 3 extra model requests, so a mid-session route change cannot hide.
- When blocked, reply 「继续」 to allow only that prompt; the next message is checked again. To save time and tokens, set `ttlMinutes` / `retrySeconds` to enable caching (default `0` = no cache).
- Unclear results and detector errors are fail-open: the prompt is not blocked.

### Where fingerprint requests go

With the default `provider=auto`, the plugin **follows your current Codex model configuration**:

| Your Codex configuration | Where fingerprint requests go |
| --- | --- |
| Default OpenAI / ChatGPT login | Directly through the ChatGPT login in `~/.codex/auth.json` |
| A custom provider | Its `base_url`, API key, headers, and proxy |

Fingerprint requests go only to the same upstream configured for your Codex. To force the current ChatGPT login, set `CODEX_FP_PROVIDER=chatgpt`. To force a specific compatible endpoint, set `provider: "custom"` with `baseUrl` and an API key (Responses API required).

### Supported models

By default the guard checks only `gpt-6.3-astra`, controlled by `models` in `settings.json`. The bundled snapshot contains **84 candidate models** across GPT, Claude, Gemini, DeepSeek, and more — e.g. `gpt-6.2-astra`, `gpt-6-astra`, `gpt-6.1-terra`, `gpt-6-sol`.

```json
{ "models": ["gpt-6.3-astra", "gpt-6.2-astra"] }
```

Only `gpt-6.3-astra` has been validated with a real account; accuracy for other models depends on the Dubias reference data. **Do not add model IDs that are not in the candidate bank** to `models`; they may be misclassified as mismatches. Models not listed in `models` are allowed without a check.

### Optional settings

Settings file: `~/.codex/codex-fingerprint-guard/settings.json` (all defaults apply if absent)

```json
{
  "enabled": true,
  "mode": "block",
  "provider": "auto",
  "proxy": "auto",
  "ttlMinutes": 0,
  "retrySeconds": 0,
  "autoUpdateData": false,
  "models": ["gpt-6.3-astra"]
}
```

- `mode`: `block` blocks; `warn` only warns.
- `provider`: `auto` follows Codex; `chatgpt` forces the ChatGPT login; `custom` uses `baseUrl` + `apiKey` / `apiKeyEnv`.
- `proxy`: `auto` (environment → system proxy), `direct`, or `http://host:port`.
- `models`: only check these models; other models are allowed immediately.
- `ttlMinutes` / `retrySeconds`: default `0` checks every message; positive values cache healthy/mismatch results (minutes) and inconclusive/error results (seconds).
- `autoUpdateData`: defaults to `false`, which only reads the local cache and does not contact reference-data hosts; when `true`, the next actual detection checks for updates unless a check was recorded within the last 24 hours (`CODEX_FP_AUTO_UPDATE` can override it). There is no manual update-now control in the first version.
- Other fields: `count` / `parallel` default to 3; `effort` defaults to `low`; `timeoutSeconds` defaults to 240.
- Common environment overrides: `CODEX_FP_DISABLE=1`, `CODEX_FP_MODE`, `CODEX_FP_PROVIDER`, `CODEX_FP_PROXY`, `CODEX_FP_AUTH_FILE`.
- To disable quickly: set `"enabled": false` or `CODEX_FP_DISABLE=1`.

### Manual check

```powershell
node scripts\check.mjs --model gpt-6.3-astra
node scripts\check.mjs --provider chatgpt --json
```

Exit codes: `0` pass; `2` mismatch; `1` unclear or error. The result is saved to `~/.codex/codex-fingerprint-guard/last-manual-check.json`.

### Notes and safety

- **This is a statistical fingerprint, not an official model attestation.** False positives are possible. A block requires 3 valid samples and either Top-1 ≥ 60% or the current model's probability < 10%. If it flags a normal answer, reply 「继续」 to allow just that prompt, or switch to `mode: "warn"`.
- **Privacy:** prompts, replies, and API keys are never stored. State files only contain candidate probabilities, sample counts, and timestamps. OAuth tokens are used only in memory and, when needed, refreshed and written back to `~/.codex/auth.json`.
- **Data:** a bundled `data/lmfpd-data.bin` snapshot (about 12.4 MB, from the public Dubias/lmfpd data) is used by default. Auto-update is off by default; when enabled, checks occur during actual detection when at least 24 hours have passed since the last recorded attempt, with `lmfpd-sdk` trying the primary source `https://lm.ikale.io/data/` and the backup source `https://cdn.jsdmirror.com/npm/lmfpd-data@latest/` in order. The cache is atomically replaced only after the download passes SDK validation and its SHA-256 content checksum matches the value recorded in the bundle, and only when the upstream `builtAt` is newer. Concurrent hook processes coordinate update checks with a temporary lock file `<cache>.update.lock` (`data/lmfpd-data.bin.update.lock` by default) to reduce the risk of duplicate downloads or downgrade races. Failed downloads or validation, or an older mirror snapshot, keep the existing snapshot, do not affect normal detection when a usable local snapshot exists, and postpone the next check for 24 hours (including when the local cache is missing or corrupted and the download fails, which still records `.last-check` to back off for 24 hours). By default the cache is `data/lmfpd-data.bin` in the installed plugin directory, and `lmfpd-data.bin.last-check` beside it records the last check attempt; `CODEX_FP_DATA_CACHE` can override the cache path (the stamp is then `<cache>.last-check` and the lock file is `<cache>.update.lock`). Data checks do not send an API key, prompt, or model reply, but they may expose your IP to any data source contacted (the backup may be used, so no promise is made of only one IP exposure per day).
- **Platform:** the install script targets Windows. On other platforms, run `codex plugin marketplace add` and `codex plugin add` manually.

### Development

```powershell
npm test        # 44 offline tests
```

The tests cover config resolution, OAuth wrapping, 401 refresh, fingerprint verdicts, per-message checks, optional TTL caching, reference-data auto-update and offline fallback, per-prompt “continue” overrides, and fail-open behavior. A live healthy-path test uses the network and consumes 3 model requests.

### License & credits

- Plugin code: MIT (see `LICENSE`).
- `lmfpd-sdk` and the Dubias reference data follow their own licenses; see `node_modules/lmfpd-sdk/LICENSE` and `node_modules/lmfpd-sdk/README.md`.
- Fingerprint reference data comes from the public [Dubias / lmfpd](https://github.com/Ikaleio/dubias) dataset (docs: <https://lm.ikale.io>). Issues and PRs are welcome.
