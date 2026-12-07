<p align="center">
  <img src="./assets/logo.png" alt="Hepcat Bot" width="160" />
</p>

# Hepcat Bot

**Hepcat Bot** 是一款轻量、开源的 **Antigravity** QQ 机器人插件，基于 **OneBot v11 / SnowLuma** 协议桥接，集成可视化控制台、人设热切换、200+ 语义表情包、SQLite FTS5 长期记忆与群友画像，以及非主人会话 `PreToolUse` 安全护栏。

## 核心特性

- **OneBot v11 / SnowLuma 双向网关**：内置 Sidecar 网关，支持自动发现与配置 SnowLuma 账号，也支持手动配置任意兼容 OneBot v11 的 HTTP / WebSocket 服务端。
- **独立交互控制台（MCP App）**：内置侧边栏 / 全局控制台面板，可实时查看连接状态、活跃会话、记忆库、表情包库，并可视化修改配置与群白名单。
- **人设热切换与隔离工作区**：内置多套人设（`default`、`companion`、`gemini-cat`），支持自定义人设保存与即时热切换；聊天规则与安全钩子隔离在独立工作区，不污染日常开发项目。
- **200+ 内置语义表情包**：全部优化为轻量透明 PNG，支持按情绪/动作标签（如 `<sticker:傲娇>`、`<sticker:吃瓜>`）模糊匹配斗图，并支持收藏自定义表情。
- **拟真聊天体验**：
  - 自动剥离 Markdown 语法（避免群聊出现机器味格式）
  - 支持 `|||` 多气泡拆分与 `<reply:msgId>` 精准引用回复
  - 群图片自动下载与缩放，支持多模态看图回复
- **长期记忆与群友画像**：基于 SQLite FTS5 的分层记忆库与群友印象档案，支持隐私「不再记住」名单。
- **PreToolUse 安全护栏**：对非主人私聊及群聊会话物理拦截本地命令执行、工作区文件读写与高危群管工具，仅放行安全的聊天工具与临时图片读取。

## 环境要求

- [Antigravity](https://antigravity.google/)（支持插件、Sidecar 与 MCP App）
- **Node.js** `>= 22.5`（使用内置 `node:sqlite`，需确保 `node` 在系统 `PATH` 中）
- 兼容 **OneBot v11** 的 QQ 协议端（如 SnowLuma、NapCat、LLOneBot 等）

## 安装方式

将本仓库克隆或复制到 Antigravity 全局插件目录：

- **Windows**: `C:\Users\<你的用户名>\.gemini\config\plugins\hepcat-bot`
- **macOS / Linux**: `~/.gemini/config/plugins/hepcat-bot`

```bash
git clone https://github.com/Hepcatw/hepcat-bot.git ~/.gemini/config/plugins/hepcat-bot
```

重启或重载 Antigravity 插件后，在 Customizations 页面启用 **Hepcat Bot**，即可在侧边栏打开 **Hepcat Bot** 控制台进行配置。

## 快速配置

1. 打开 **Hepcat Bot** 控制台（或在对话中调用 `qq_open_panel`）。
2. 在 **网关与账号** 页面配置 SnowLuma 配置目录（或手动填写 OneBot v11 的 HTTP / WebSocket 地址与 Token）。
3. 在 **模型与回复** 中填入主人 QQ（`ownerQQ`）、机器人昵称（`botName`），并在 **人设卡片** 中选择启用的人设。
4. 在 **群聊与权限** 中添加允许响应的群号（默认开启 `dryRun` 安全试运行模式，确认无误后关闭即可正式回复）。

## MCP 工具列表

| 类别 | 工具名 | 说明 |
| :--- | :--- | :--- |
| 控制台与状态 | `qq_open_panel` / `qq_get_status` / `qq_config_update` | 打开面板、查看运行状态、更新配置 |
| 消息与互动 | `qq_send_message` / `qq_poke` / `qq_chat_history` | 发送消息、戳一戳、查看近期聊天记录 |
| 记忆与画像 | `qq_memory_save` / `qq_memory_search` / `qq_memory_list` / `qq_memory_supersede` / `qq_memory_promote` / `qq_memory_no_memory` / `qq_profile_get` / `qq_profile_save` | 长期记忆管理与群友印象档案 |
| 人设管理 | `qq_persona_list` / `qq_persona_save` | 人设热切换与自定义保存 |
| 表情包 | `qq_sticker_list` / `qq_sticker_send` | 表情包检索与发送 |
| 网关与群管 | `qq_snowluma_status` / `qq_snowluma_autoconfig` / `qq_snowluma_start` / `qq_snowluma_stop` / `qq_group_admin` | SnowLuma 管理与主人专属群管 |

## 项目结构

```text
hepcat-bot/
├── plugin.json              # Antigravity 插件元数据
├── mcp_config.json          # MCP Server 配置
├── app/                     # MCP App 可视化控制台前端
├── assets/                  # Logo 与轻量透明 PNG 内置表情包
├── hooks/                   # PreToolUse 安全拦截钩子
├── mcp/                     # MCP Server 入口
├── personas/                # 内置人设模板
├── rules/                   # [QQ_BRIDGE] 系统提示词规则
├── shared/                  # 配置、记忆、人设、表情、OneBot 等共享模块
└── sidecars/gateway/        # OneBot v11 / SnowLuma 常驻网关 Sidecar
```

## 安全说明

- 默认开启 `dryRun: true` 与 `allowAllGroups: false`，避免误触群聊。
- 所有用户运行期数据（配置、Token、记忆数据库、聊天日志）均保存在 `~/.gemini/antigravity/sidecar_data/hepcat-bot/` 下，不会写入插件源码目录，请勿手动将任何 Token 或 QQ 配置提交至仓库。

## 致谢与素材来源

本仓库内置的表情包素材（`assets/stickers/`）整理并压缩自以下开源项目，特此感谢原作者：

- [urlien/antigravity-meme-picker](https://github.com/urlien/antigravity-meme-picker)
- [Aster-Sirius-gemigemi/agy-meme](https://github.com/Aster-Sirius-gemigemi/agy-meme)

素材版权归原作者所有，如有任何问题请提交 Issue 联系移除。

## License

[MIT](./LICENSE)
