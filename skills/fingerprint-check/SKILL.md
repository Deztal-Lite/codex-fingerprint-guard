---
name: fingerprint-check
description: 手动执行一次 Dubias 模型指纹检查，确认当前 Codex 回答是否真的像 gpt-6.3-astra。当用户说 $fingerprint-check、指纹检查、模型指纹体检时使用。
---

# Codex 指纹手动检查

这个技能直接使用 Codex 当前配置的 ChatGPT 登录或自定义模型提供方，发 3 个模型指纹样本并给出候选排名。它会真实消耗请求额度，**运行前先告诉用户这是额外 3 次请求，约 20–120 秒（长则 4 分钟）**，等用户确认后再跑。

## 运行

Windows PowerShell（先确保 `PLUGIN_ROOT` 环境变量指向本插件目录）：

```powershell
node "$env:PLUGIN_ROOT\scripts\check.mjs" --model gpt-6.3-astra
```

如果 `PLUGIN_ROOT` 没有设置，可在 Codex 的插件列表里找到本插件安装路径，或运行 `codex plugin list --json` 后使用它的 `scripts\check.mjs`。

脚本会根据 `~/.codex/config.toml` 和 `~/.codex/auth.json` 自动判断上游；也可以临时指定 `--provider chatgpt`、`--provider custom`，或用 `CODEX_FP_PROVIDER` / `CODEX_FP_BASE_URL` / `CODEX_FP_API_KEY` 覆盖（详见 README）。

需要机器可读输出时加 `--json`。退出码：`0` = 指纹通过；`2` = 指纹异常；`1` = 未定或出错。

## 怎么读

- **通过**：Top-1 是期望模型且有效样本足够。
- **异常**：Top-1 高概率是别的候选。可能是降智路由，可能是参考库没覆盖当前版本，也可能只是采样噪声。
- **未定**：有效样本不足，不能当结论。

不要把“通过/异常”说成官方身份证明。Dubias 是封闭集统计指纹；说明候选排名、概率和样本数，让用户自己判断是否继续或换账号。
