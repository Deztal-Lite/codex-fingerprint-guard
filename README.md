# Codex Fingerprint Guard（Codex 模型指纹守卫）

发消息前用 **Dubias 开放式模型指纹**确认当前 Codex 回答是否真的来自 `gpt-6.3-astra`。  
高置信判定“不是它”时暂停本轮并展示候选模型；只回复「继续」就放行整个会话。

**v1.0 独立版不依赖 GPT Relay、不需要本机反代、不修改 `model_provider`。**  
它直接复用你 Codex 现有的 ChatGPT 登录，或跟随你已配置的自定义模型提供方发指纹请求。

> 不是 Tibo/鹈鹕/糖果文字题，也不要求模型在正文里“打卡”。它让模型快速写一串随机整数，
> 再用 84 个候选模型的参考指纹给这些数字排序——这类数字题对模型自己的“人格”更敏感。
> **Dubias 是封闭集统计指纹，不是官方身份证明**；请把它当报警器，而不是判决书。

## 它怎么工作

1. `UserPromptSubmit` hook 在该会话第一次发消息前运行（之后按 TTL 复用结果）。
2. 按 `~/.codex/config.toml` 当前选中的 `model_provider` 解析上游，并发请求 3 个指纹样本
   （`effort=low`，3 个样本带同一个 `prompt_cache_key`，尽量保证走同一账号/路由）。
3. 3 个有效样本 → Top-1 匹配 `gpt-6.3-astra` 就放行；高置信匹配成别的模型就暂停并展示排名。

实测（2026-12-19，独立版直接请求 ChatGPT Codex 后端，team 账号）：3/3 样本有效，
27.8 秒完成，Top-1 `gpt-6.3-astra` 99.7%，通过；离线测试 23/23 通过。

### 判定规则

| 指纹结果 | 处理 |
| --- | --- |
| 3 个有效样本，Top-1 是当前模型 | 放行；会话内显示一次结果 |
| 3 个有效样本，Top-1 是别的模型且概率 ≥ 60%，或当前模型概率 < 10% | 默认**拦住本轮**；显示候选与概率 |
| 结果不够确定、只有 1–2 个有效样本、模型回复不认真 | 放行（不拦截），提示“未定” |
| 检测出错（超时、上游报错、指纹库加载失败、凭据缺失） | **fail-open**：放行并提示原因 |
| 拦截后用户只回复「继续」/「continue」/「override」等 | 本会话后续不再拦截；新开会话重新检查 |

健康或“未定”的结果会缓存：默认健康 60 分钟内不重复检测；未定/错误 5 分钟后重试。
拦截后的会话如果继续发别的内容，TTL 内仍会拦住；只有「继续」放行。

每次首检会**额外消耗 3 次模型请求**，产生与正常聊天相同的额度消耗；在自定义提供方上也会计费。

## 上游解析（不依赖反代）

`provider=auto`（默认）按以下规则选择上游，**不会修改 Codex 配置**：

| Codex 配置 | 指纹请求发往哪里 | 认证 |
| --- | --- | --- |
| 没有 `model_provider` 或 `model_provider = "openai"`，且存在 `~/.codex/auth.json` 的 ChatGPT 登录 | `https://chatgpt.com/backend-api/codex` | ChatGPT OAuth 登录（`auth.json`，过期前 5 分钟或 401 时用 refresh_token 续期并写回） |
| `model_provider = "openai"`，无 ChatGPT 登录但有 `OPENAI_API_KEY`（`auth.json` 或环境变量） | `https://api.openai.com/v1` | Bearer API key |
| `model_provider` 是自定义 id（如 `my_relay`），且 `[model_providers.<id>]` 有 `base_url` | 该 `base_url` + `/responses` | `env_key` / `apiKey` / `apiKeyEnv` / `experimental_bearer_token` / `requires_openai_auth`；`http_headers`、`env_http_headers` 也会带上 |

- 如果你正在用 GPT Relay 或别的自定义提供方，`auto` 会**跟随 Codex 当前的路由**（发到同一个上游）——
  这是为了指纹测到的就是 Codex 实际用的那条链路；这是“跟随配置”，不是插件依赖它。
- 想强制脱离自定义提供方、直接用当前 ChatGPT 登录：在设置里写 `"provider": "chatgpt"`，或
  `CODEX_FP_PROVIDER=chatgpt`（手动检查也支持 `--provider chatgpt`）。
- `provider=custom` 则强制使用 `baseUrl`/`apiKey`（可设在 settings.json 或环境变量），
  适合没有 ChatGPT 登录、只想用 API key 的用户。自定义要支持 **Responses 协议**（`wire_api = "responses"`）。
- `CODEX_HOME` 指向别的 Codex 数据目录时同样生效；`CODEX_FP_CODEX_CONFIG`、`CODEX_FP_AUTH_FILE`
  可单独指定这两个文件（手动检查测试也常用）。

## 安装（Codex 插件）

环境要求：**Node.js ≥ 22**、支持插件和 hooks 的 Codex 桌面版（Windows/macOS）。
不需要开启任何反向代理或本地端口。

```powershell
git clone https://github.com/Deztal-Lite/codex-fingerprint-guard.git
cd codex-fingerprint-guard
npm ci

powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

脚本会做：检查 Node、依赖和 Codex CLI → `codex plugin marketplace add <本目录>` →
`codex plugin add codex-fingerprint-guard@codex-fingerprint-guard`。

也可以手动执行等价命令：

```powershell
$codex = (Get-ChildItem "$env:LOCALAPPDATA\OpenAI\Codex\bin" -Recurse -Filter codex.exe |
  Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName
$plugin = (Get-Location).Path
& $codex plugin marketplace add $plugin
& $codex plugin add codex-fingerprint-guard@codex-fingerprint-guard
```

从发布 zip 安装：解压到任意目录，确认其中带 `node_modules`，再执行 `scripts\install.ps1`
（或手动 `plugin marketplace add` + `plugin add`）。

安装之后（重要）：

1. **完全退出并重新打开 Codex**（只关窗口不够，后台 app-server 仍可能拿旧配置）。
2. 在 Codex 的 hooks 审核提示、输入框上方的 Review hooks，或 **设置 → Hooks** 里信任
   `Codex Fingerprint Guard`；信任后再新开一个聊天。
3. **新开一个聊天**：旧聊天的 `model_provider` / 模型可能是创建时固定的，仍会走旧路由。
4. 如果以前装过 `Model Degradation Guard` 或 `gpt-relay-fingerprint`，先卸载旧插件再使用本插件，
   避免多个 hook 同时拦截：

```powershell
& $codex plugin remove <旧插件名>@<旧市场名>
& $codex plugin marketplace remove <旧市场名>
```

## 配置

### 推荐：自动跟随 Codex

一般什么都不用配：插件读取 `~/.codex/config.toml` 和 `~/.codex/auth.json`，与 Codex 自己使用同一上游。
如果你的自定义提供方通过 `env_key` 取 key，**必须让 Codex 和本插件的 hook 都能看到那个环境变量**
（在启动 Codex 的同一用户环境里设置；修改系统环境变量后重开 Codex）。
缺失时插件 fail-open 放行并在提示里说明缺哪个变量。

### 设置文件（可选）

`~/.codex/codex-fingerprint-guard/settings.json`（不存在就全部用默认值）：

```json
{
  "enabled": true,
  "mode": "block",
  "provider": "auto",
  "baseUrl": "",
  "apiKey": "",
  "apiKeyEnv": "",
  "authFile": "",
  "proxy": "auto",
  "ttlMinutes": 60,
  "retrySeconds": 300,
  "count": 3,
  "parallel": 3,
  "effort": "low",
  "timeoutSeconds": 240,
  "models": ["gpt-6.3-astra"],
  "continueWords": ["继续", "继续吧", "继续执行", "continue", "/continue", "放行", "override"]
}
```

- `mode: "warn"`：只显示警告，不拦截；默认 `"block"`。
- `models`：只为这些模型做指纹；切到别的模型会直接放行，不额外请求。
- `ttlMinutes`：健康/异常结果的缓存分钟数；默认 60。
- `retrySeconds`：未定或错误后多久再试；默认 300。
- `count` / `parallel`：1–3，默认 3 / 3。正式判定请保持 3。
- `provider`、`baseUrl`、`apiKey`、`apiKeyEnv`、`authFile`：上游选择，见上一节；`apiKey` 是明文字段，
  建议优先用 `apiKeyEnv` 或环境变量。`baseUrl` 仅在你的 Codex 配置是 openai/无自定义提供方时有强制意义。
- `proxy`：`auto`（默认，按 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` → Windows 系统代理 → macOS 系统代理）、
  `direct`（不走代理）或显式 `http://host:port`。**使用系统代理的用户无需额外配置**。
- `enabled: false` 或环境变量 `CODEX_FP_DISABLE=1`：完全关闭。
- 环境变量覆盖：`CODEX_FP_MODE`、`CODEX_FP_PROVIDER`、`CODEX_FP_BASE_URL`、`CODEX_FP_API_KEY`、
  `CODEX_FP_API_KEY_ENV`、`CODEX_FP_AUTH_FILE`、`CODEX_FP_PROXY`、`CODEX_FP_TTL_MINUTES`、
  `CODEX_FP_RETRY_SECONDS`、`CODEX_FP_TIMEOUT_SECONDS`、`CODEX_FP_EFFORT`、`CODEX_FP_COUNT`、
  `CODEX_FP_PARALLEL`、`CODEX_FP_MODELS`、`CODEX_FP_STATE_DIR`、`CODEX_FP_SETTINGS_FILE`、
  `CODEX_FP_DATA_CACHE`、`CODEX_FP_CODEX_CONFIG`。
- 每个会话的检查结果保存在 `~/.codex/codex-fingerprint-guard/<session_id>.json`；
  只保存候选、概率、样本状态、时间，不保存 prompt、模型回复或密钥。

## 手动检查

```powershell
cd codex-fingerprint-guard
node scripts\check.mjs --model gpt-6.3-astra
node scripts\check.mjs --provider chatgpt --json
node scripts\check.mjs --provider custom --model gpt-6.3-astra
```

- 默认按 Codex 配置解析上游；`--provider auto|chatgpt|custom` 可临时强制。
- 其他参数：`--effort low`；`--json`（机器可读）；`--help`。
- 退出码：`0` 通过；`2` 异常；`1` 未定或出错。
- 结果保存到 `~/.codex/codex-fingerprint-guard/last-manual-check.json`。
- 也可在 Codex 中调用技能 `$fingerprint-check`；它会先征求你同意，因为会额外发 3 次请求。
- 测 ChatGPT 登录但不想动 `~/.codex/auth.json`：把它复制成临时文件，用
  `CODEX_FP_AUTH_FILE=<路径> node scripts\check.mjs --provider chatgpt`。

## 常见问题

**每次发消息都要等 20–60 秒？**  
只有每个会话第一次、或健康结果超过 `ttlMinutes` 后才会。期间不会重复发指纹请求。

**为什么我已经放行过，新聊天又拦？**  
“继续”只对当前 `session_id` 生效，新聊天重新检查是预期行为；要整机临时关闭可设 `mode: "warn"` 或 `enabled: false`。

**为什么还看到“GPT Relay”字样？**  
请确认你用的是本仓库的独立版（新版 `package.json` 名字为 `codex-fingerprint-guard`）。旧版 `gpt-relay-fingerprint`
依赖 `127.0.0.1:8787` 的反代，应在安装新版前卸载。

**它会刷新我的登录吗？**  
仅当 access token 距离过期不足 5 分钟或上游返回 401 时，用 `auth.json` 里的 refresh_token 调
`https://auth.openai.com/oauth/token`，并原子写回同一个 `auth.json`。这是与 Codex 共享的登录文件；
若 Codex 同时在刷新，可能产生一次竞争（Codex 通常会自行恢复）。不保存 token 到插件状态或日志。

**它会不会误报？**  
可能。参考库只有 84 个候选，且这是统计指纹，不是厂商签名。判定门槛故意保守：
只有 Top-1 ≥ 60%（或当前模型 < 10%）才拦；模糊、样本不足、网络错误一律放行并显示原因。
遇到疑似误报：截图候选排名，先回复「继续」完成工作，再把 `mode` 改成 `warn` 或暂时禁用。

**能看/改指纹数据吗？**  
离线快照在 `data/lmfpd-data.bin`（12.4 MB，builtAt `2026-12-18T17:45:14.810Z`），
来自 Dubias/lmfpd 公开数据（见 `node_modules/lmfpd-sdk/README.md`）。更新数据可重新运行
`npx lmfpd` 或替换该文件；不需要联网也能完成一次检测。**数据只是参考库，不包含你的聊天内容。**

**支持哪些模型？**  
默认只对 `gpt-6.3-astra` 启用；其它模型直接放行。可在 settings 的 `models` 增加候选库覆盖的模型，
但跨模型的参考指纹是否可靠需要自行验证。

## 安全与隐私边界

- 指纹请求只会发往你为 Codex 配置的上游（ChatGPT Codex 后端、OpenAI API、或你配置的自定义提供方）；
  不经由本项目作者或第三方的额外服务器。使用 OpenAI 官方接口时，仍受其数据政策约束。
- 插件不落盘对话 prompt/回复；`state` 仅存候选排名、有效样本数与时间。
- API key/token 在内存中使用，不写入 state/log；错误信息会脱敏。`settings.json` 的 `apiKey` 如填写是明文，建议用 env。
- Hook 失败、缺凭据、超时、指纹库异常一律 **fail-open**；不会因为守卫自身故障挡住你的工作。
- 它检测的是“当前指纹更像哪个候选模型”，不能证明服务端未做其它方式的质量降低，也不是官方鉴定。

## 文件

```
.codex-plugin/plugin.json        Codex 插件清单（含 UserPromptSubmit hook）
.agents/plugins/marketplace.json 本地 marketplace 清单
hooks/hooks.json                 hooks 定义
hooks/hook.mjs                   hook 入口（stdin JSON → stdout JSON）
lib/core.mjs                     指纹加载/判定/文案/SSE 包装/日志脱敏
lib/state.mjs                    设置与每会话状态、TTL、放行状态
lib/provider.mjs                 从 Codex 配置/登录解析上游
lib/codex-auth.mjs               ChatGPT OAuth 读取、刷新、写回
lib/proxy.mjs                    代理探测（env/Windows/macOS）与 undici transport
lib/hook-runner.mjs              UserPromptSubmit 状态机
scripts/check.mjs                手动检查 CLI
scripts/install.ps1              Windows 安装脚本
skills/fingerprint-check/SKILL.md
test/fingerprint.test.mjs        离线指纹/状态机测试
test/connection.test.mjs         上游解析与 OAuth 包装测试
data/lmfpd-data.bin              Dubias 指纹参考库快照（12.4 MB）
```

依赖：Node.js ≥ 22、`lmfpd-sdk@0.4.0`、`smol-toml@1.9.1`、`undici@8.14.1`（`npm ci` 安装）。

## 开发与测试

```powershell
npm test
node scripts\check.mjs --provider chatgpt --json
```

离线测试 23 项覆盖：上游配置解析/OAuth 包装/401 刷新/指纹判定/缓存/TTL/继续放行/fail-open 等。
真实健康路径测试会消耗 3 次模型请求，请用自己的账号自测；本地 `auth.json` 所在账号额度用尽时
预期会在请求前返回 `usage_limit_reached`，这属于上游额度状态，不是插件故障。

## 发布 / 贡献

- 代码 MIT；欢迎 issue / PR。新增候选模型、其它语言文档、更多平台安装脚本都可以贡献。
- 若你 fork 后发布，请保留 `LICENSE` 与第三方许可说明，并注明指纹数据来自 Dubias/lmfpd。
- 上传 GitHub 前建议先 `git init && git add . && git commit -m "Codex Fingerprint Guard v1.0.0"`；
  `.gitignore` 已排除 `node_modules` 和临时文件。

## 许可

本插件代码 MIT（见 `LICENSE`）。`lmfpd-sdk`、Dubias 指纹参考数据遵循其各自许可；
见 `node_modules/lmfpd-sdk/LICENSE` 与 `node_modules/lmfpd-sdk/README.md`。
