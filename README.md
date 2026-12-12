<p align="center">
  <img src="./assets/logo.png" alt="Hepcat Bot Mobile" width="140" />
</p>

# Hepcat Bot Mobile

**Hepcat Bot Mobile** 是 [Hepcat Bot](https://github.com/Hepcatw/hepcat-bot) 的独立手机 / Linux ARM64 发行版，基于 **Antigravity CLI (`agy acp`)** 驱动，**完全脱离桌面版 Antigravity IDE 运行**。

适用于 **Android（Root Debian chroot / Termux Linux 容器）** 与 **Linux 服务器（ARM64 / x86_64）**，内置移动端适配的本地 Web 控制台（`127.0.0.1:8091`），可与 SnowLuma / NapCat / DSH（Aurabot）多账号共存运行。

## 核心特性

- **原生 `agy acp` 轻量驱动（免桌面 IDE）**：
  - 通过 [shared/acp-client.mjs](./shared/acp-client.mjs) 长驻 `agy acp --stdio --agent hepcat-chat --include-default-customizations=false` 子进程，JSON-RPC 流式收发回复，零文件轮询延迟。
  - 自动在隔离目录生成轻量自定义 Agent `.agents/agents/hepcat-chat.md`（仅开放 `read_file` 与 `search_web`，裁掉全部编码类工具 Schema），无需手动挂载工作区。
- **严格只读聊天 MCP（`--mode=chat`）**：
  - [mcp/server.mjs](./mcp/server.mjs) 支持 `--mode=chat` 模式，仅向模型暴露 `qq_chat_history`（禁止 `clear`）、`qq_memory_search`、`qq_sticker_list`、`qq_profile_get` 4 个只读工具，把控制面板与管理能力彻底剥离出主对话上下文。
- **手机端自适应 Web 控制面板（`http://127.0.0.1:8091`）**：
  - 通过 [app/web-panel.mjs](./app/web-panel.mjs) 将完整控制面板（[app/panel.html](./app/panel.html)）直接提供给手机浏览器访问，已针对竖屏手机优化单列卡片、顶部横向滑动导航栏与触控输入框。
  - 支持可视化配置主人 QQ、群白名单、人设卡热切换、长期记忆库（SQLite FTS5 + 本地向量）、群友档案、偷图表情包、DeepSeek 后台记忆整理与智能插话筛选。
- **支持与 DSH / Aurabot 多账号共存**：
  - 配合 SnowLuma 多账号 OneBot v11 端口（例如主号 `3000`/`3001`，小号 `3002`/`3003`），可在同一台手机上互不干扰地同时运行两套机器人。

## 环境要求

- **Linux ARM64 / x86_64**（Android 手机推荐使用 Root Debian 12 chroot，实测 `aarch64` + `glibc 2.36` 可直接运行官方 `agy` 1.5.29）
- **Node.js `>= 22.5`**（使用内置 `node:sqlite`）
- **Antigravity CLI (`agy`)**
- 兼容 **OneBot v11** 的 QQ 协议端（如 SnowLuma、NapCat 等）

## 快速部署

### 1. 拉取仓库并安装 `agy`
```bash
git clone https://github.com/Hepcatw/hepcat-bot-mobile.git /opt/hepcat-bot
bash /opt/hepcat-bot/mobile/install-linux.sh
```

### 2. 登录 Antigravity 账号
```bash
# 如需走手机本地代理（例如 v2rayNG 10808 端口）：
export HTTP_PROXY="http://127.0.0.1:10808"
export HTTPS_PROXY="http://127.0.0.1:10808"
export NO_PROXY="127.0.0.1,localhost,::1"

agy login
```
> 在无图形界面的终端里，使用 `agy login --no-browser` 按提示复制授权码即可完成登录。

### 3. 启动 Web 控制台与 ACP 网关
```bash
# 启动移动端 Web 控制台（默认 http://127.0.0.1:8091）
bash /opt/hepcat-bot/mobile/start-panel.sh &

# 启动 Hepcat Bot ACP 网关（如需代理可传入 HEPCAT_PROXY）
HEPCAT_PROXY="http://127.0.0.1:10808" bash /opt/hepcat-bot/mobile/start-acp.sh
```

打开手机浏览器访问 **`http://127.0.0.1:8091`**，填写 SnowLuma 配置目录、机器人 QQ、主人 QQ、群白名单与人设卡，确认无误后关闭试运行（`Dry Run`）即可开聊。

## 环境变量说明

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `HEPCAT_BACKEND` | `acp` | 驱动后端（`acp` / `agentapi` / `auto`） |
| `HEPCAT_AGY_BIN` | `/usr/local/bin/agy` | `agy` 可执行文件路径 |
| `HEPCAT_DATA_DIR` | `~/.hepcat-bot/data` | 运行期配置、SQLite 记忆库、人设卡与偷图目录 |
| `HEPCAT_PROXY` | *(空)* | 可选代理地址（自动设置 `HTTP_PROXY`/`HTTPS_PROXY` 且跳过 `127.0.0.1`） |
| `HEPCAT_WEB_HOST` | `127.0.0.1` | Web 控制台监听地址 |
| `HEPCAT_WEB_PORT` | `8091` | Web 控制台监听端口 |

## 隐私与安全默认策略

- 默认开启 `dryRun: true`（试运行）与 `allowAllGroups: false`（仅服务白名单群），所有用户数据均保存在 `HEPCAT_DATA_DIR` 下，不写入源码目录。

## 致谢与参考来源

- ACP 轻量专属 Agent / 只读 MCP 架构思路，以及「Token 用量」统计维度（24 小时消耗趋势、沉默监听占比、KV Cache 命中率与分群明细看板）参考自 [hlulu123/qq-bot-hakimi](https://github.com/hlulu123/qq-bot-hakimi)。
- 记忆留存规则与本地 ONNX 向量思路参考自 [aureth-labs/dsh-aurabot-qq](https://github.com/aureth-labs/dsh-aurabot-qq)。
- 表情包素材（`assets/stickers/`）整理并压缩自 [urlien/antigravity-meme-picker](https://github.com/urlien/antigravity-meme-picker) 与 [Aster-Sirius-gemigemi/agy-meme](https://github.com/Aster-Sirius-gemigemi/agy-meme)。

## License

[MIT](./LICENSE)
