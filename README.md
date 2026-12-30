<p align="center">
  <img src="./assets/logo.png" alt="Hepcat Bot" width="140" />
</p>

# Hepcat Bot v2.1.0

**Hepcat Bot** 是基于 **Antigravity CLI (`agy acp`)** 驱动的独立 QQ 机器人网关，**完全脱离桌面版 Antigravity IDE 运行**，配合 OneBot v11 协议端（SnowLuma / NapCat 等）即可收发消息。同时支持 **电脑端（Windows / macOS / Linux）** 与 **手机端（Android Root Debian chroot / Termux proot）**，内置响应式 Web 控制台（`127.0.0.1:8091`）。

[下载 v2.1.0](https://github.com/Hepcatw/hepcat-bot/releases/tag/v2.1.0) · [更新日志](./CHANGELOG.md) · [升级与回退](#升级与回退)

## 聊天和工作怎么切换

在主人私聊中发送 `/切换`，或用 `/工作`、`/聊天` 指定模式，可以在日常聊天与工作模式之间切换。群聊只使用日常聊天能力。

| 会话 | 空闲轮换 | 可以使用的上下文 |
| --- | --- | --- |
| 普通私聊、群聊 | 10 分钟 | 近期对话、获准使用的记忆和相关人物 Wiki |
| 主人工作模式 | 通常超过 30 分钟，大上下文可提前至 15 分钟 | 精简人设、当前任务和授权的工作目录 |

轮换前按内容判断是否需要整理。连续聊天仍有轮数和上下文上限。手机错过定时器时，网关会在下一次收到消息时复查。[查看轮换规则](./sidecars/gateway/lib/session-rotation.mjs)

工作模式通过 [agy-fast](./tools/agy-fast-work.mjs) 搜索代码、查看结构、分段读取、编辑和执行检查。建议用 `HEPCAT_ACP_ADD_DIRS` 指定实际项目目录。工作模式不加载社交记忆，也不把编程任务整理成群友档案。v2.1.0 已移除 Minecraft 代理。

## 日常使用

- 在控制面板配置分群插话概率、冷却和追问次数。直接 @ 与潜水插话、余温接话、提及名字分别处理。
- 支持引用回复、贴表情、图片和语音处理。媒体旁路在摘要不完整时保留原始输入供后续处理。
- 用 `/help` 查看命令，`/status` 看网关状态，`/额度` 查询额度。后台整理和周审计按账号管理。

## 记忆如何更新

例如，群友把周六的约定改到周日。聊天记录保留变更经过，后台从记录提取事实，回答时优先使用仍然有效的约定。发现 Wiki 写错时，在面板打开人物卡，跳转到来源记忆修正，后续编译会重新检查证据。

| 操作 | 对记忆的影响 |
| --- | --- |
| 群里提到某人 | 先识别身份，再按需加载允许展示的详细 Wiki |
| 拉黑用户或群移出白名单 | 历史保留，相关内容暂停召回、后台整理及跨群引用。恢复权限后重新核验 |
| 私聊去重 | 隐藏的重复记忆不计入本次展示或续期 |
| 开启好感度 | 后台评估有明确对象的互动，普通聊天不注入分数，也不为单句额外调用模型算分 |

已取消每日自动结晶，原有记忆继续保留。展示冷却和有效命中续期分别记录。可选的旧记忆压缩与会话轮换独立运行。

空闲时间控制本地会话生命周期，无法保证服务端缓存命中。后台整理和 Wiki 编译可能产生额外模型用量。

## 升级与回退

1. 先记录当前版本和实际使用的 `HEPCAT_DATA_DIR`。停止网关、面板及其他写入该目录的进程，完整备份数据目录和本地启动配置。
2. 在新目录解压 v2.1.0 源码，或在干净的 Git 工作区运行 `git fetch --tags` 和 `git switch --detach v2.1.0`。保留原来的数据目录、模型路径及端口设置。
3. 用原配置启动网关和面板，等待 SQLite 自动迁移完成。核对账号、群白名单、人物档案和历史记录，确认只有一个网关连接该账号。
4. 如需回退，先停服并另存升级后数据，再配套恢复旧代码与升级前备份。备份之后的新消息需要另行保留。

## 环境要求

建议使用已验证的 Node.js 22.20.0。面板默认绑定本机回环地址，请勿直接暴露到公网。

- **Node.js `>= 22.13`**（使用内置 `node:sqlite`，核心代码零额外 `npm install` 依赖）
- **Antigravity CLI (`agy`)**
- **Git**
- 兼容 **OneBot v11** 的 QQ 协议端（如 SnowLuma、NapCat 等）
- *（可选）* `ffmpeg` / `ffprobe`：用于视频信息提取与非 Windows 图片压缩

---

## 安装与启动教程

### 一、电脑端安装（Windows / macOS / Linux）

#### 1. Windows（PowerShell）

1. 安装 **Node.js 22+** 与 **Git**（安装后重开终端，确保 `node -v` ≥ `22.13`）。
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
   git clone --branch v2.1.0 https://github.com/Hepcatw/hepcat-bot.git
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
git clone --branch v2.1.0 https://github.com/Hepcatw/hepcat-bot.git /opt/hepcat-bot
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
git clone --branch v2.1.0 https://github.com/Hepcatw/hepcat-bot.git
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

1. 在 Debian 12 chroot 中确保已安装 `Node.js >= 22.13`、`git`、`curl`（可选 `ffmpeg`）。
2. 拉取仓库并安装 `agy`：
   ```bash
   git clone --branch v2.1.0 https://github.com/Hepcatw/hepcat-bot.git /opt/hepcat-bot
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
2. 在 Debian 容器内安装 `Node.js >= 22.13`、`git`、`curl`，之后完全按照上面的「方案 A」步骤 2～4 拉取仓库、登录 `agy` 并启动面板与网关。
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
| `HEPCAT_BACKEND` | `acp` | 驱动后端（v2.0 起仅支持 `agy acp`，旧版 `agentapi` 轮询已移除） |
| `HEPCAT_AGY_BIN` | `/usr/local/bin/agy` | `agy` 可执行文件路径 |
| `HEPCAT_DATA_DIR` | `~/.hepcat-bot/data`（脚本） | 运行期配置、SQLite 记忆库、人设卡与偷图目录 |
| `HEPCAT_PROXY` | *(空)* | 可选代理地址（启动脚本中自动设置 `HTTP_PROXY`/`HTTPS_PROXY` 且跳过 `127.0.0.1`） |
| `HEPCAT_WEB_HOST` | `127.0.0.1` | Web 控制台监听地址 |
| `HEPCAT_WEB_PORT` | `8091` | Web 控制台监听端口 |
| `HEPCAT_ACP_ENABLE_MCP` | *(空 / 关闭)* | 设为 `1` 时按需挂载 QQ MCP，与工作模式的 agy-fast 独立配置 |
| `HEPCAT_ACP_ADD_DIRS` | `/`（未设置时） | 仅对主人私聊进程（`hepcat-owner`）生效的额外挂载目录；按系统路径分隔符分隔（Linux/macOS 用 `:`，Windows 用 `;`） |

## 隐私与安全默认策略

- 默认开启 `dryRun: true`（试运行）与 `allowAllGroups: false`（仅服务白名单群），所有用户数据均保存在 `HEPCAT_DATA_DIR` 下，不写入源码目录。
- 群聊和非主人会话使用受限工具集，配合 [hooks/guard-hook.mjs](./hooks/guard-hook.mjs) 对工具调用做安全护栏拦截。

## 致谢与参考来源

- ACP 轻量专属 Agent / 只读 MCP 架构思路，以及「Token 用量」统计维度（24 小时消耗趋势、沉默监听占比、KV Cache 命中率与分群明细看板）参考自 [hlulu123/qq-bot-hakimi](https://github.com/hlulu123/qq-bot-hakimi)。
- 记忆留存规则参考自 [aureth-labs/dsh-aurabot-qq](https://github.com/aureth-labs/dsh-aurabot-qq)。
- 表情包素材（`assets/stickers/`）整理并压缩自 [urlien/antigravity-meme-picker](https://github.com/urlien/antigravity-meme-picker) 与 [Aster-Sirius-gemigemi/agy-meme](https://github.com/Aster-Sirius-gemigemi/agy-meme)。

## License

[MIT](./LICENSE)
