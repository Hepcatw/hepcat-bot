<p align="center">
  <img src="./assets/logo.png" alt="Hepcat Bot" width="160" />
</p>

# Hepcat Bot

**Hepcat Bot** 是一款轻量、低 Token 消耗、开源的 **Antigravity** QQ 机器人插件，基于 **OneBot v11 / SnowLuma** 协议桥接。内置可视化控制台、人设热切换、200+ 透明 PNG 语义表情包与两步偷图收藏、**SQLite FTS5 + 本地 CPU ONNX 语义向量混合检索**、**DeepSeek 后台记忆整理与智能插话筛选**、多种 **0 主模型 Token 本地互动**，以及非主人会话 `PreToolUse` 安全护栏。

## 核心特性

- **OneBot v11 / SnowLuma 双向网关**：内置 Sidecar 网关，支持自动发现与配置 SnowLuma 账号，也支持手动配置任意兼容 OneBot v11 的 HTTP / WebSocket 服务端；严格按群白名单过滤，非白名单群不记录日志、不触发记忆总结。
- **可视化交互控制台（MCP App）**：
  - 精简无冗余顶栏，支持 Bot 真实 QQ 头像与一键开关/刷新。
  - **按群聊 / 私聊折叠分组展示**：记忆库、群友档案与隐私名单均支持按群聊（带群名与群头像）折叠展开，群内同一个人自动归并并显示 QQ 头像（后端本地缓存 Base64，无惧 Webview CSP 限制），支持一键升永久、标过时、点击回填编辑与删除档案。
- **极低消耗长期记忆系统**：
  - **6 档留存 + 艾宾浩斯遗忘曲线**：支持 `永久 / 重要 / 一般 / 小事 / 琐碎 / 短暂`，支持隐私「不再记住」名单。
  - **本地 CPU ONNX 语义向量检索（0 Token、0 API 费）**：可选接入 `bge-small-zh-v1.5-int8` 本地 ONNX 模型，与 SQLite FTS5 混合打分，换个说法也能搜到旧记忆；无模型时自动平滑降级为 FTS5。
  - **DeepSeek 后台异步整理（0 主模型消耗）**：复用前置安全审核的 DeepSeek / OpenAI 兼容 API（支持官方 API 与本机反代自动拉起），按配置的新消息阈值（默认 40 条）与冷却间隔（默认 30 分钟）增量提炼事实、自动淘汰过时/重复旧记忆，并**在保留旧印象的基础上合并更新群友档案**。
  - **`<mem:...>` 内联静默记事 + 同会话去重**：回复末尾可顺手附带 `<mem:级别|内容>` 静默入库（0 额外工具往返），同一会话内已注入的 `[MEMORIES]` 不重复塞入上下文。
- **0 主模型 Token 轻量本地互动**：
  - **秒级本地反戳**：被戳一戳时直接本地反戳回去或甩傲娇/嫌弃表情包（冷却时间与反戳概率均可在面板自由调节）。
  - **两步交互偷图（`/偷图` / `/收图`）**：引用图片或带图发 `/偷图`，列出所有常用情绪标签与已有自定义标签，直接回复标签即可下载入库，并与内置表情同等概率抽选；支持 `/偷图标签` 与面板一键查看已收图标签。
  - **新人入群欢迎**：自动 @新人发送欢迎语 + 表情包（可开关、可调防刷屏冷却）。
  - **免费天气与周末倒计时**：接入免 Key 的 Open-Meteo 天气接口，支持 `/天气 [城市]`、`/倒计时`（或 `/周末`）、`/早报` 指令，以及每日定时早安天气与周末倒计时播报。
- **DeepSeek 群聊智能插话筛选（0 主模型消耗）**：开启群聊随机插话时，先由 DeepSeek 快速判断话题是否值得接话，不值得则直接跳过，避免主模型白跑 `NO_REPLY`。
- **人设热切换与安全护栏**：
  - 默认不附带任何人设卡；首次使用请在控制台「人设卡片」页点「＋ 新增人设」填写 ID、名称与正文，保存即启用。之后可继续新增多套人设并在卡片间热切换，各自使用隔离工作区；卡片右上角「×」二次确认后可删除，删除当前启用卡会自动切到另一张。
  - 非主人私聊及群聊会话由 `PreToolUse` 钩子物理拦截本地命令执行、工作区文件读写与高危群管工具，并可选开启 DeepSeek 前置语义安全审核。

## 安全说明

本插件默认按“只演练、不越界”的方式跑：能看到消息、能跑逻辑，但不会真的往 QQ 发东西，也不会碰白名单以外的群。

- **`dryRun: true`（试运行）**：默认开启。所有出站消息在 `shared/outbound.mjs` 就被拦下（返回 `wouldSend`，不调用 OneBot 发送端），不会真的发到 QQ；欢迎语、主动搭话、早报等定时任务也会直接跳过。适合刚接好协议端时先看日志、调人设，确认无误后在控制台或 `/dryrun` 关掉再正式聊天。注意：主消息流程仍会调用模型、消耗 token，只是回复不落地。
- **`allowAllGroups: false`（只服务白名单群）**：默认关闭“全部群”。只有 `allowedGroups` 里的群号会触发回复、写聊天日志和记忆整理；其他群的消息一律忽略（不回复、不记录、不总结），避免插件被拉进陌生群后乱说话。要让某个群生效，把群号加进 `allowedGroups`，或显式把 `allowAllGroups` 打开（不建议）。
- 所有用户运行期数据（配置、Token、记忆数据库、头像缓存、聊天日志、本地向量模型）均保存在 `~/.gemini/antigravity/sidecar_data/hepcat-bot/` 下，不会写入插件源码目录。
- `cat-workspace/AGENTS.md` 与 `cat-workspace/.agents/hooks.json` 由插件在运行时按当前启用的人设生成，保存在 `~/.gemini/antigravity/sidecar_data/hepcat-bot/cat-workspace/` 下，不写入全局 `rules/AGENTS.md`，不会污染普通编程工作区。

## 常用 QQ 指令

| 指令 | 权限 | 说明（均为 0 主模型 Token） |
| :--- | :--- | :--- |
| `/偷图` 或 `/收图 [标签]` | 主人 | 引用或附带图片收录到本地表情库；不带标签时先列出可用情绪标签，再回复标签入库 |
| `/偷图标签` / `/收图列表` | 主人 | 列出已收录自定义表情的总数与全部标签统计 |
| `/整理记忆` / `/distill` | 主人 | 立即触发一次 DeepSeek 后台记忆整理与群友档案更新 |
| `/记忆 [页码]` | 主人 | 按群聊/私聊分组查看当前记忆库 |
| `/早报` | 主人 | 立即预览今日天气与周末倒计时早报 |
| `/天气 [城市]` | 白名单会话 | 查询免费 Open-Meteo 实时天气（默认使用面板配置城市） |
| `/倒计时` / `/周末` | 白名单会话 | 查询今日日期与距离周末倒计时 |
| `记住：xxx` / `忘掉：xxx` / `以后别记住我` | 白名单会话 | 自然语言快捷记事、忘事与隐私免记录开关 |
| `/status` / `/pause` / `/resume` / `/reset` | 主人 | 查看状态、暂停/恢复响应、重置当前会话上下文 |

## 环境要求

- [Antigravity](https://antigravity.google/)（支持插件、Sidecar 与 MCP App）
- **Node.js** `>= 22.5`（使用内置 `node:sqlite`，需确保 `node` 在系统 `PATH` 中）
- 兼容 **OneBot v11** 的 QQ 协议端（如 SnowLuma、NapCat、LLOneBot 等）
- *（可选）* 如需开启本地 ONNX 语义向量记忆：在插件目录安装 `onnxruntime-node`，并将 `bge-small-zh-v1.5` 的 `model_int8.onnx` 与 `vocab.txt` 放至数据目录 `models/` 下即可自动启用。

## 安装方式

将本仓库克隆或复制到 Antigravity 全局插件目录：

- **Windows**: `C:\Users\<你的用户名>\.gemini\config\plugins\hepcat-bot`
- **macOS / Linux**: `~/.gemini/config/plugins/hepcat-bot`

```bash
git clone https://github.com/Hepcatw/hepcat-bot.git ~/.gemini/config/plugins/hepcat-bot
```

重启或重载 Antigravity 插件后，在 Customizations 页面启用 **Hepcat Bot**，即可在侧边栏打开 **Hepcat Bot** 控制台进行配置。

> [!IMPORTANT]
> **首次使用必做：挂载隔离工作区 `cat-workspace`（仅需操作一次）**
>
> 为避免 QQ 人设与 `[QQ_BRIDGE]` 协议污染你平时的编程工作区，Antigravity 出于安全边界不允许插件静默添加项目文件夹，请在首次启用插件后手动执行一次：
> 1. 在 Antigravity 左侧「项目列表」中点开 **`hepcat-bot/gateway`**。
> 2. 在「文件夹列表」中添加以下 `cat-workspace` 目录（也可在 Hepcat Bot 控制台顶部提示条中一键复制路径）：
>    - **Windows**：`C:\Users\<你的用户名>\.gemini\antigravity\sidecar_data\hepcat-bot\cat-workspace`
>    - **macOS / Linux**：`~/.gemini/antigravity/sidecar_data/hepcat-bot/cat-workspace`
> 3. 添加后 Antigravity 会持久记住，后续升级插件或重启软件均无需重复操作。

## 项目结构

```text
hepcat-bot/
├── plugin.json              # Antigravity 插件元数据
├── mcp_config.json          # MCP Server 配置
├── app/                     # MCP App 可视化控制台前端
├── assets/                  # Logo 与轻量透明 PNG 内置表情包
├── hooks/                   # PreToolUse 安全拦截钩子
├── mcp/                     # MCP Server 入口（含头像/群信息本地缓存）
├── rules/                   # [QQ_BRIDGE] 系统提示词规则
├── shared/                  # 配置、记忆、DeepSeek整理、ONNX向量、天气/插话、表情、OneBot 等共享模块
└── sidecars/gateway/        # OneBot v11 / SnowLuma 常驻网关 Sidecar
```

## 致谢与素材来源

- 表情包素材（`assets/stickers/`）整理并压缩自 [urlien/antigravity-meme-picker](https://github.com/urlien/antigravity-meme-picker) 与 [Aster-Sirius-gemigemi/agy-meme](https://github.com/Aster-Sirius-gemigemi/agy-meme)。
- 记忆留存规则与本地 ONNX 向量思路参考自 [aureth-labs/dsh-aurabot-qq](https://github.com/aureth-labs/dsh-aurabot-qq)。
- ACP 轻量专属 Agent / 只读 MCP 架构思路，以及「Token 用量」统计维度（24 小时消耗趋势、沉默监听占比、KV Cache 命中率与分群明细看板）参考自 [hlulu123/qq-bot-hakimi](https://github.com/hlulu123/qq-bot-hakimi)。

## License

[MIT](./LICENSE)
