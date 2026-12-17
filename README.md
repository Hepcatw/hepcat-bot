<p align="center">
  <img src="./assets/logo.png" alt="Hepcat Bot Mobile" width="140" />
</p>

# Hepcat Bot Mobile

**Hepcat Bot Mobile** 是 [Hepcat Bot](https://github.com/Hepcatw/hepcat-bot) 的独立手机 / Linux ARM64 发行版，基于 **Antigravity CLI (`agy acp`)** 驱动，**完全脱离桌面版 Antigravity IDE 运行**。

适用于 **Android（Root Debian chroot / Termux Linux 容器）** 与 **Linux 服务器（ARM64 / x86_64）**，内置移动端适配的本地 Web 控制台（`127.0.0.1:8091`），可与 SnowLuma / NapCat / DSH（Aurabot）多账号共存运行。

## 核心特性

- **原生 `agy acp` 双进程硬隔离（免桌面 IDE）**：
  - 通过 [shared/acp-client.mjs](./shared/acp-client.mjs) 长驻 `agy acp --stdio --include-default-customizations=false` 子进程，JSON-RPC 流式收发回复，零文件轮询延迟。
  - 自动拆分两个独立 ACP 进程与 Agent 配置：
    - **`hepcat-owner`**（仅限主人私聊）：开放完整读写文件、执行命令等编程与运维工具，可挂载工作区目录（`HEPCAT_ACP_ADD_DIRS`），直接在 QQ 私聊里写代码、改配置、查日志；支持**主人私聊视频一轮直传读取**（≤12MB 通过 ACP `resource` 原画+原声一轮直读，12~30MB 自动回退 `read_file`；群聊自动忽略视频以省流量与 Token）。
    - **`hepcat-chat`**（群聊与非主人私聊）：仅开放 `read_file`（看图）与 `search_web`（搜网），彻底裁掉写文件与终端工具，与主人私聊物理隔离。
- **极致 Token 与缓存优化**：
  - **默认关闭 ACP MCP 挂载**：网关每轮已自动注入 `[RECENT]`、`[PROFILES]`、`[MEMORIES]`，默认不再挂载只读 MCP（省去 3 个 MCP 调度工具 schema 与常驻 `mcp/server.mjs` 子进程；如需按需启用可设 `HEPCAT_ACP_ENABLE_MCP=1`）。
  - **系统提示词去重**：ACP 模式下自动移除工作区中重复的 `AGENTS.md`，消除人设与核心协议双重注入。
  - **缓存与降噪优化**：放宽会话最大轮次至 50 轮以充分吃满模型 KV Cache；群聊未 @ 机器人时自动剥离图片占位符；非主人仅呼唤名字的触发先经 DeepSeek 预过滤。
- **主人私聊工作/聊天模式分离与分会话模型切换**：
  - **`/切换`（`/switch`）**：在主人私聊中一键切换 **日常聊天模式** 与 **独立工作模式**（独立会话与队列，并行互不阻塞，工作模式回复自动带 `[工作]` 前缀，`/reset` 仅重置当前模式）；支持 `/tasks` 实时查看工作/聊天会话运行状态。
  - **分会话模型切换与简写别名**：支持 `/model neon`、`/model opus`、`/model sonnet`、`/model hydrogen`、`/model carbon` 等简写为**当前会话单独指定模型**（群聊、聊天模式、工作模式互不影响），支持 `/model default` 恢复全局、`/model global <模型>` 修改全局默认。
- **本地 ONNX 语义记忆 + 混合检索**：
  - SQLite FTS5 全文检索结合本地 ONNX（`onnxruntime-node` + `bge-small-zh-v1.5`）向量语义检索，后台定时任务自动蒸馏记忆并补算向量。
- **实用斜杠指令与手机端 Web 控制面板（`http://127.0.0.1:8091`）**：
  - 内置主人专属 `/重启`（`/restart`）一键安全重启网关、`/额度`（`/quota`，30s 超时防误断，自动中文化分组并转换北京时间重置提示）查询模型剩余额度、`/token` 实时查看 Token 消耗与缓存命中率（群聊自动按当前群隔离，保护隐私）。
  - 通过 [app/web-panel.mjs](./app/web-panel.mjs) 提供移动端自适应控制面板（[app/panel.html](./app/panel.html)），支持可视化配置群白名单、人设卡热切换、长期记忆库与群友档案（已解除展示条数上限）、偷图表情包、DeepSeek 后台记忆整理，以及「Token 用量」分析看板。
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
| `HEPCAT_ACP_ENABLE_MCP` | *(空 / 关闭)* | 设为 `1` 时仅在主人私聊按需挂载只读 MCP，默认关闭以节省 Token 与内存 |
| `HEPCAT_ACP_ADD_DIRS` | *(空)* | 仅对主人私聊进程（`hepcat-owner`）生效的额外挂载目录，多个路径用逗号分隔 |

## 隐私与安全默认策略

- 默认开启 `dryRun: true`（试运行）与 `allowAllGroups: false`（仅服务白名单群），所有用户数据均保存在 `HEPCAT_DATA_DIR` 下，不写入源码目录。

## 致谢与参考来源

- ACP 轻量专属 Agent / 只读 MCP 架构思路，以及「Token 用量」统计维度（24 小时消耗趋势、沉默监听占比、KV Cache 命中率与分群明细看板）参考自 [hlulu123/qq-bot-hakimi](https://github.com/hlulu123/qq-bot-hakimi)。
- 记忆留存规则与本地 ONNX 向量思路参考自 [aureth-labs/dsh-aurabot-qq](https://github.com/aureth-labs/dsh-aurabot-qq)。
- 表情包素材（`assets/stickers/`）整理并压缩自 [urlien/antigravity-meme-picker](https://github.com/urlien/antigravity-meme-picker) 与 [Aster-Sirius-gemigemi/agy-meme](https://github.com/Aster-Sirius-gemigemi/agy-meme)。

## License

[MIT](./LICENSE)
