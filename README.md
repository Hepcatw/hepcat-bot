<p align="center">
  <img src="./assets/logo.png" alt="Hepcat Bot" width="140" />
</p>

# Hepcat Bot

**Hepcat Bot** 是基于 **Antigravity CLI (`agy acp`)** 驱动的独立 QQ 机器人网关，**完全脱离桌面版 Antigravity IDE 运行**，配合 OneBot v11 协议端（SnowLuma / NapCat 等）即可收发消息。同时支持 **电脑端（Windows / macOS / Linux）** 与 **手机端（Android Root Debian chroot / Termux proot）**，内置响应式 Web 控制台（`127.0.0.1:8091`）。

> [!NOTE]
> 本仓库原名 `hepcat-bot-mobile`，现已升级为 **Hepcat Bot 主版本**。如果你需要旧版依赖桌面 Antigravity IDE Sidecar / MCP App 的插件方案（`v1.4.7`），请访问 **[Hepcatw/hepcat-bot-agy-plugin](https://github.com/Hepcatw/hepcat-bot-agy-plugin)**。

## 核心特性

- **原生 `agy acp` 双进程硬隔离（免桌面 IDE）**：
  - 通过 [shared/acp-client.mjs](./shared/acp-client.mjs) 长驻 `agy acp --stdio --include-default-customizations=false` 子进程，JSON-RPC 流式收发回复，零文件轮询延迟。
  - 自动拆分两个独立 ACP 进程与 Agent 配置：
    - **`hepcat-owner`**（仅限主人私聊）：开放完整读写文件、执行命令等编程与运维工具，可通过 `HEPCAT_ACP_ADD_DIRS` 控制挂载目录，直接在 QQ 私聊里写代码、改配置、查日志；支持**主人私聊视频一轮直传读取**（≤12MB 通过 ACP `resource` 原画+原声一轮直读，12~30MB 自动回退 `read_file`；群聊自动忽略视频以省流量与 Token）。
    - **`hepcat-chat`**（群聊与非主人私聊）：仅开放 `read_file`（看图）与 `search_web`（搜网），彻底裁掉写文件与终端工具，与主人私聊物理隔离。
- **Token、缓存与分层会话轮换**：
  - **默认关闭 ACP MCP 挂载**：网关每轮已自动注入 `[RECENT]`、`[PROFILES]`、`[MEMORIES]`，默认不再挂载只读 MCP（省去调度工具 schema 与常驻 `mcp/server.mjs` 子进程；如需按需启用可设 `HEPCAT_ACP_ENABLE_MCP=1`）。
  - **系统提示词去重 & 首轮近期上下文**：ACP 模式下自动移除工作区中重复的 `AGENTS.md`；新会话首轮自动多带一段近期聊天记录（默认 20 条），兼顾连贯性与零额外调用。
  - **按步骤追踪上下文 & 分层轮换策略**：
    - 主人私聊：软上限 `60 轮 + 闲置 15m` / `ctx ≥ 150k + 闲置 50m` / 兜底 `闲置 2h`；满 `120 轮` **仅发送提醒，不再强切**，避免做任务中途断片。
    - 群聊：软上限 `100 轮` 或 `ctx ≥ 60k` 且闲置 `20m`；硬上限 `150 轮` 或 `ctx ≥ 100k`；兜底 `闲置 2h`。
  - **群聊降噪**：未 @ 机器人时自动剥离图片占位符，减少无关视觉与上下文干扰。
- **主人私聊工作/聊天双模式、分会话模型与自动思考档位路由**：
  - **`/切换`（`/switch`）**：在主人私聊中一键切换 **日常聊天模式** 与 **独立工作模式**（独立会话与队列，并行互不阻塞，工作模式回复自动带 `[工作]` 前缀，`/reset` 仅重置当前模式）；支持 `/tasks` 实时查看运行状态。
  - **分会话模型切换与简写别名**：支持 `/model helium`、`/model neon`、`/model hydrogen`、`/model carbon`、`/model opus`、`/model sonnet` 等简写为**当前会话单独指定模型**，支持 `/model default` 恢复全局、`/model global <模型>`（或 `/model 全局 <模型>`）修改全局默认。
  - **思考档位自动路由 & 当轮点名切档**：启用 `autoThinkingRouter` 后，主人私聊全量走本地零延迟规则引擎（已彻底移除外包 DeepSeek / OpenAI 兼容模型依赖）自动选 `low` / `medium` / `high`；消息里直接点名（如“用 xhigh 档位检查一下”）可直接切到 `low` / `medium` / `high` / `xhigh`。
  - **本地智能群聊插话引擎（[sidecars/gateway/lib/chime-engine.mjs](./sidecars/gateway/lib/chime-engine.mjs)）**：零额外模型调用，结合对话跟进窗口、自定义插话关键词（支持在控制台实时编辑）、群热度评分与随机概率控制插话频率，防刷屏且不会在冷启动时死锁。
- **SQLite 长期记忆 v2、后台蒸馏器 & 周额度重置前自动整理**：
  - 使用 Node.js 内置 `node:sqlite`（JS BM25 + 可选本地 ONNX 向量检索，已移除冗余 FTS5 写放大触发器并优化群友档案复合索引）进行长期记忆与群友档案存储检索（仓库默认不内置 ONNX 依赖与向量模型，如需本地语义检索可自行放置 `onnxruntime-node` 与 `bge-small-zh-v1.5` 模型文件至 `HEPCAT_DATA_DIR/models` 后自动启用）。
  - **记忆蒸馏器 v2（[shared/memory-distiller.mjs](./shared/memory-distiller.mjs) & [shared/memory-v2-helpers.mjs](./shared/memory-v2-helpers.mjs)）**：通过网关本地 Unix Socket IPC 复用常驻 ACP 进程（不再依赖外部模型 API），支持控制台一键触发「现在整理一次」与「运行老化维护」，低成本后台提炼、去重合并与分级留存（保护永久记忆 T0）。
  - **周额度重置前自动整理（[sidecars/gateway/lib/weekly-audit.mjs](./sidecars/gateway/lib/weekly-audit.mjs)）**：在 Gemini 周额度重置前 2 小时内自动开启独立临时 ACP 会话（`gemini-helium-medium`），去重合并低价值与过期记忆，并保护永久记忆（T0）。
- **实用斜杠指令、B 站工具与 Web 控制面板（`http://127.0.0.1:8091`）**：
  - 主人常用指令：`/help`、`/status`、`/tasks`、`/切换`、`/model`、`/think`、`/额度`（自动中文化并转换北京时间重置提示）、`/token`（群聊仅统计本群）、`/上下文`、`/收图`（二步确认收表情包）、`/天气`、`/记忆`、`/档案`、`/加白`、`/退白`、`/监控`、`/重启` 等。
  - 内置 `tools/bilictl.py` 命令行工具，方便在私聊/终端中按需管理 B 站账号操作（凭据独立保存于数据目录）。
  - 通过 [app/web-panel.mjs](./app/web-panel.mjs) 提供移动端自适应控制面板（[app/panel.html](./app/panel.html)），包含运行总览、Token 用量、会话记录、网关与账号、群聊与权限、人设卡片、表情包库、模型与回复、长期记忆、群友档案与隐私。

## 环境要求

- **Node.js `>= 22.5`**（使用内置 `node:sqlite`，核心代码零额外 `npm install` 依赖）
- **Antigravity CLI (`agy`)**
- **Git**
- 兼容 **OneBot v11** 的 QQ 协议端（如 SnowLuma、NapCat 等）
- *（可选）* `ffmpeg` / `ffprobe`：用于视频信息提取与非 Windows 图片压缩

---

## 安装与启动教程

### 一、电脑端安装（Windows / macOS / Linux）

#### 1. Windows（PowerShell）

1. 安装 **Node.js 22+** 与 **Git**（安装后重开终端，确保 `node -v` ≥ `22.5`）。
2. 安装并登录 **Antigravity CLI (`agy`)**：
   ```powershell
   # 官方安装脚本（PowerShell）
   irm https://antigravity.google/cli/install.ps1 | iex

   # 如需走本地代理，先设置（端口按实际修改）：
   $env:HTTP_PROXY="http://127.0.0.1:7890"
   $env:HTTPS_PROXY="http://127.0.0.1:7890"
   $env:NO_PROXY="127.0.0.1,localhost,::1"

   # 登录 Google 账号
   agy login
   ```
   验证：`agy --version` 能正常输出版本号即可；可用 `(Get-Command agy).Source` 查看完整路径。
3. 克隆仓库：
   ```powershell
   git clone https://github.com/Hepcatw/hepcat-bot.git
   cd hepcat-bot
   ```
4. 开**两个 PowerShell 窗口**分别启动 Web 面板和网关（把 `$env:HEPCAT_ACP_ADD_DIRS` 改成你要让主人私聊访问的工作目录，多个路径用 `;` 分隔）：
   ```powershell
   # 窗口 1：启动 Web 控制台（http://127.0.0.1:8091）
   $env:HEPCAT_DATA_DIR="$HOME\.hepcat-bot\data"
   node app/web-panel.mjs
   ```
   ```powershell
   # 窗口 2：启动 ACP 网关
   $env:HEPCAT_BACKEND="acp"
   $env:HEPCAT_AGY_BIN=(Get-Command agy).Source
   $env:HEPCAT_DATA_DIR="$HOME\.hepcat-bot\data"
   $env:HEPCAT_ACP_ADD_DIRS="$HOME\Desktop"   # 按需修改，多目录用 ; 分隔
   # 如需代理取消注释：
   # $env:HTTP_PROXY="http://127.0.0.1:7890"
   # $env:HTTPS_PROXY="http://127.0.0.1:7890"
   # $env:NO_PROXY="127.0.0.1,localhost,::1"
   node sidecars/gateway/gateway.mjs
   ```

#### 2. Linux 桌面 / 服务器（x86_64 / ARM64）

```bash
# 1. 拉取仓库并检查 Node / 安装 agy
git clone https://github.com/Hepcatw/hepcat-bot.git /opt/hepcat-bot
bash /opt/hepcat-bot/mobile/install-linux.sh

# 2. 登录 Antigravity 账号（无图形界面请加 --no-browser）
# 如需走本地代理：
# export HTTP_PROXY="http://127.0.0.1:7890" HTTPS_PROXY="http://127.0.0.1:7890" NO_PROXY="127.0.0.1,localhost,::1"
agy login

# 3. 启动 Web 控制台（默认 http://127.0.0.1:8091）
bash /opt/hepcat-bot/mobile/start-panel.sh &

# 4. 启动 ACP 网关（如需代理可传 HEPCAT_PROXY）
bash /opt/hepcat-bot/mobile/start-acp.sh
```

#### 3. macOS

```bash
# 1. 安装 Node.js 22+（如 brew install node）与 agy
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy login

# 2. 克隆仓库
git clone https://github.com/Hepcatw/hepcat-bot.git
cd hepcat-bot

# 3. 启动 Web 控制台（另开终端启动网关）
HEPCAT_DATA_DIR="$HOME/.hepcat-bot/data" node app/web-panel.mjs

# 4. 启动 ACP 网关（显式传入 agy 路径，防止不在 /usr/local/bin）
HEPCAT_BACKEND=acp \
HEPCAT_AGY_BIN="$(which agy)" \
HEPCAT_DATA_DIR="$HOME/.hepcat-bot/data" \
HEPCAT_ACP_ADD_DIRS="$HOME" \
node sidecars/gateway/gateway.mjs
```

---

### 二、手机端安装（Android）

#### 方案 A：Root Debian 12 chroot（推荐）

实测 `aarch64` + `glibc 2.36` 可直接稳定运行官方 `agy`：

1. 在 Debian 12 chroot 中确保已安装 `Node.js >= 22.5`、`git`、`curl`（可选 `ffmpeg`）。
2. 拉取仓库并安装 `agy`：
   ```bash
   git clone https://github.com/Hepcatw/hepcat-bot.git /opt/hepcat-bot
   bash /opt/hepcat-bot/mobile/install-linux.sh
   ```
3. 挂上手机本地代理（如 Clash / v2rayNG 的 `10808` 或 `7890` 端口）后登录：
   ```bash
   export HTTP_PROXY="http://127.0.0.1:10808"
   export HTTPS_PROXY="http://127.0.0.1:10808"
   export NO_PROXY="127.0.0.1,localhost,::1"
   agy login --no-browser
   ```
   按终端提示在手机浏览器完成授权并粘贴授权码。
4. 启动 Web 控制台与 ACP 网关：
   ```bash
   bash /opt/hepcat-bot/mobile/start-panel.sh &
   HEPCAT_PROXY="http://127.0.0.1:10808" bash /opt/hepcat-bot/mobile/start-acp.sh
   ```

#### 方案 B：无 Root（Termux + `proot-distro` Debian）

1. 在 Termux 中安装 Debian 容器并进入：
   ```bash
   pkg update && pkg install -y proot-distro
   proot-distro install debian
   proot-distro login debian
   ```
2. 在 Debian 容器内安装 `Node.js >= 22.5`、`git`、`curl`，之后完全按照上面的「方案 A」步骤 2～4 拉取仓库、登录 `agy` 并启动面板与网关。
3. 建议在 Android 系统设置里关闭 Termux 省电限制，并在 Termux 通知栏开启 `Acquire Wakelock` 防止后台休眠被杀。

---

### 三、首次配置（电脑与手机通用）

1. 确保 OneBot v11 协议端（SnowLuma / NapCat 等）已登录 QQ 并开启 HTTP 与 WebSocket 服务。
2. 浏览器打开 **`http://127.0.0.1:8091`**，依次填写：
   - **网关与账号**：OneBot HTTP / WS 地址与 Token（或直接填写 SnowLuma 配置目录自动识别）、机器人 QQ、主人 QQ
   - **群聊与权限**：加入白名单群号（默认关闭“允许所有群”）
   - **人设卡片**：新增或选择启用的人设卡
   - **模型与回复**：默认模型、是否开启 `autoThinkingRouter`、群聊插话关键词与表情包优先概率
3. 确认消息与日志正常后，关闭试运行（`Dry Run`）即可正式开聊。

### 四、跨平台注意事项

- `/重启`、`/手机`、`/服务` 依赖 Linux/手机脚本与命令（`/bin/bash`、`df`、`pgrep`、`/opt/hepcat-bot/start-acp.sh`、`/root/ctl.sh` 等）；电脑端请直接用终端 `Ctrl+C` 重启或交给 systemd / pm2 / 计划任务托管。
- 视频信息提取与非 Windows 图片压缩依赖 `ffmpeg` / `ffprobe`；Windows 图片压缩已内置 PowerShell `System.Drawing` 回退。
- `<draw>` 自动生图与群聊 `NO_REPLY` 吃瓜表情目前硬编码了 `/usr/local/bin/gen-image` 与 `/root/.hepcat-bot/data/...`；文件不存在时会自动跳过，不影响正常对话。
- `HEPCAT_ACP_ADD_DIRS` 在未设置时默认挂载 `/`；Windows 下请显式指定工作目录（多个路径用 `;` 分隔）。

## 环境变量说明

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `HEPCAT_BACKEND` | `acp`（由启动脚本设置） | 驱动后端（`acp` / `agentapi` / `auto`） |
| `HEPCAT_AGY_BIN` | `/usr/local/bin/agy` | `agy` 可执行文件路径 |
| `HEPCAT_DATA_DIR` | `~/.hepcat-bot/data`（脚本） | 运行期配置、SQLite 记忆库、人设卡与偷图目录 |
| `HEPCAT_PROXY` | *(空)* | 可选代理地址（启动脚本中自动设置 `HTTP_PROXY`/`HTTPS_PROXY` 且跳过 `127.0.0.1`） |
| `HEPCAT_WEB_HOST` | `127.0.0.1` | Web 控制台监听地址 |
| `HEPCAT_WEB_PORT` | `8091` | Web 控制台监听端口 |
| `HEPCAT_ACP_ENABLE_MCP` | *(空 / 关闭)* | 设为 `1` 时仅在主人私聊按需挂载只读 MCP，默认关闭以节省 Token 与内存 |
| `HEPCAT_ACP_ADD_DIRS` | `/`（未设置时） | 仅对主人私聊进程（`hepcat-owner`）生效的额外挂载目录；按系统路径分隔符分隔（Linux/macOS 用 `:`，Windows 用 `;`） |

## 隐私与安全默认策略

- 默认开启 `dryRun: true`（试运行）与 `allowAllGroups: false`（仅服务白名单群），所有用户数据均保存在 `HEPCAT_DATA_DIR` 下，不写入源码目录。
- 群聊/非主人进程仅开放 `read_file` 与 `search_web`，并配合 [hooks/guard-hook.mjs](./hooks/guard-hook.mjs) 对工具调用做安全护栏拦截。

## 致谢与参考来源

- ACP 轻量专属 Agent / 只读 MCP 架构思路，以及「Token 用量」统计维度（24 小时消耗趋势、沉默监听占比、KV Cache 命中率与分群明细看板）参考自 [hlulu123/qq-bot-hakimi](https://github.com/hlulu123/qq-bot-hakimi)。
- 记忆留存规则参考自 [aureth-labs/dsh-aurabot-qq](https://github.com/aureth-labs/dsh-aurabot-qq)。
- 表情包素材（`assets/stickers/`）整理并压缩自 [urlien/antigravity-meme-picker](https://github.com/urlien/antigravity-meme-picker) 与 [Aster-Sirius-gemigemi/agy-meme](https://github.com/Aster-Sirius-gemigemi/agy-meme)。

## License

[MIT](./LICENSE)
