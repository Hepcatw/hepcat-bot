<p align="center">
  <img src="./assets/logo.png" alt="Hepcat Bot" width="140" />
</p>

# Hepcat Bot v2.2

**Hepcat Bot** 是基于 **Antigravity CLI (`agy acp`)** 驱动的独立 QQ 机器人网关，**完全脱离桌面版 Antigravity IDE 运行**，配合任意 OneBot v11 协议端（SnowLuma / NapCat / Lagrange 等）即可收发消息。同时支持 **电脑端（Windows / macOS / Linux）** 与 **手机端（Android Root Debian chroot / Termux proot）**，内置移动端自适应 Web 控制台（默认 `http://127.0.0.1:8091`）。

> [!TIP]
> **v2.2（Memory v5 架构）核心升级**：彻底淘汰本地向量模型、重排器、本地 4B 校验模型、余弦联想图与每轮硬塞记忆/跨群摘要的旧架构；全面升级为 **零预塞 · 按需只读记忆工具（人物 / 日期 / 事件 / 原文核证）+ FTS5 全文账本 + 客观人物 Wiki + 云端事实审核 + 无向量规则周度审计 + 可视化检索调用日志**，内存占用直降数 GB、日常闲聊上下文更干净、历史追问可精确回溯到具体日期与原话。

---

## 长期记忆系统（Memory v5 架构详解）

传统聊天机器人常用的「每轮向量检索硬塞 Top-K 记忆（Push-RAG）+ 向量联想扩散」在群聊长期运行中存在三大痛点：**闲聊轮次被动塞入无关旧记忆浪费 Token 且容易串戏**、**“昨天上午群里在聊什么 / 某人的考试是哪天”这类时间与归属强约束问题靠余弦相似度经常漏检或张冠李戴**、**本地常驻 Embedding / Reranker / 小参数校验 LLM 占用数 GB 内存**。

Hepcat Bot v2.2 采用全新的 **Memory v5 按需检索与全链路溯源架构**，不依赖任何本地向量或本地 LLM 模型：

```text
                        用户消息 / 群聊消息流
                                 │
        ┌────────────────────────┼────────────────────────┐
        ▼                        ▼                        ▼
   显式记忆口令              对话即时记 (<mem>)       后台批量蒸馏 / 轮换提炼
  (记住… / 忘掉…)         (当轮回复顺带静默标签)      (self-distill / rotation)
        │                        │                        │
        │                  同步当轮原话证据门控             0-Token 水话/复读降噪
        │                        └───────────┬────────────┘
        │                                    ▼
        │                          云端轻量事实审核器
        │                       (真伪核验 / 传闻与玩梗标记)
        └────────────────────────┬───────────┘
                                 ▼
                   统一事实写入器 & 原话溯源绑定
             (同事实去重合并 / 规则注入拦截 / memory_source_refs)
                                 │
        ┌────────────────────────┼────────────────────────┐
        ▼                        ▼                        ▼
  6 级长期事实库            客观人物 Wiki 页           FTS5 原始对话与事实账本
 (自动升档 / 到期归档)    (增量合批合成 / 关系三元组)    (CJK 分词 / 毫秒级时间线)
        └────────────────────────┼────────────────────────┘
                                 ▼
                     会话作用域与隐私黑名单实时过滤
                                 │
                 ┌───────────────┴───────────────┐
                 ▼                               ▼
       Layer 2 私聊极薄线索              4 个按需只读记忆查询工具
      (高相关未完结事件 / 24h 冷却)     (查人物 / 按日期 / 查事件 / 核原文)
                 └───────────────┬───────────────┘
                                 ▼
                      主模型生成回复 & 检索可视化日志
```

### 1. 三条记忆写入链路与云端事实审核

1. **显式记忆口令（`command`）**
   - 直接对机器人发送 `记住…`、`忘掉…`、`别记我 / 恢复记忆`，本地零延迟解析执行，内置密钥/凭据敏感词拦截与 Prompt 规则注入防护。
2. **对话即时记（`inline`，`<mem:...>` 静默标签）**
   - 当对话中出现明确要求记住的事项或重要新事实时，主模型在生成正常回复的末尾顺手附带隐藏标签 `<mem:级别|内容>`（多人群聊强制带归属 `<mem:级别|QQ或群公共|内容>`），**零额外 LLM 调用即可秒级捕获**，填补后台定时整理前的记忆空窗。
   - **双重防幻觉门控**：[shared/outbound.mjs](./shared/outbound.mjs) 在发往 QQ 前先静默剥离该标签（聊天气泡绝不可见），第一关同步校验**当轮人类真实原话必须支撑该事实**（杜绝模型脑补或无主语 `TA` 乱归属）；第二关写入持久化队列 `pending_inline_memories`，由后台异步提交云端事实审核通过后才正式落库（面板标记为 `· 对话即时记`）。
3. **后台批量蒸馏与空闲轮换提炼（`self-distill` / `rotation`）**
   - 会话攒够有效消息或空闲轮换时，[shared/memory-distiller.mjs](./shared/memory-distiller.mjs) 先在本地 0-Token 滤除复读、纯表情与水话，再批量提炼客观事实、极短近期话题标签、人物关系与后台好感度变化。
   - **同事实自动合并与 100% 原话可重提炼**：[shared/memcore/writer.mjs](./shared/memcore/writer.mjs) 自动识别已由「对话即时记」写入的同一事实并原地合并刷新；每条记忆均通过 `memory_source_refs` 永久绑定原始 `chat_log` 消息 ID，后续随时可由更强模型基于原始对话重新提炼。

### 2. 三层结构化存储、6 级留存与无向量周度审计

- **6 级留存与自动升档 / 到期清理**：
  - 记忆分为 `永久 (T0)`、`重要 (T3)`、`一般 (T2)`、`小事 (T5)`、`短暂 (T4)`、`琐碎 (T1)` 六档基础留存期。
  - 开启「有效命中时自动升档」后，跨天被真实检索用到的记忆会自动晋升留存档位；带有明确截止时间的事件（如考试、出行日程）在过期后由每日老化维护自动归档，保持未完结事件干净准确。
- **人物墙与客观人物 Wiki 页**：
  - 后台自动将每位活跃成员经过核实的长期事实合成为 90～200 字的客观人物 Wiki 画像（自动剔除玩笑 `joke`、传闻 `hearsay` 与猜测 `guess`，支持 4 人合批编译节省后台开销），配合人物关系三元组（`memory_relations`）在控制台「人物墙」集中展示与溯源编辑。
  - 好感度（`−100 ~ +100`）与聊天前台完全解耦：不在聊天 Prompt 中暴露分数或等级标签，仅由后台根据真实互动异步评估（含单次上限、冷却与主人保底保护）或通过 `/好感` 查询。
- **SQLite FTS5 全文账本（零外部数据库依赖）**：
  - 基于 Node.js 内置 `node:sqlite` 与 CJK 分词 FTS5 索引（[shared/memory-search-fts.mjs](./shared/memory-search-fts.mjs)），统一索引长期事实与 `chat_log` 原始对话账本，天然支持昵称/曾用名/QQ 号双向解析。
- **无向量规则周度审计（Vectorless Weekly Audit）**：
  - [sidecars/gateway/lib/weekly-audit.mjs](./sidecars/gateway/lib/weekly-audit.mjs) 采用纯规则无向量候选筛查（精确重复簇、子句包含冗余、空泛占位记忆、同人物前后冲突事实），每周自动用极小预算合并消肿，严格保护永久记忆（`T0`）。

### 3. 按需检索双通道：Layer 2 极薄线索 + 4 个只读查询工具

开启 v5 按需检索（默认开启）后，普通闲聊轮次**不再预塞任何 `[MEMORIES]` 列表或跨群摘要**：

1. **Layer 2 私聊极薄线索（[shared/memory-layer2-cues.mjs](./shared/memory-layer2-cues.mjs)）**
   - 仅在私聊命中高相关未完结事件或沟通偏好时，按需附带一行极短背景提示，并在完整可见回复成功送达后进入 **24 小时曝光冷却**，避免反复重提。
2. **4 个作用域硬隔离的只读记忆工具（[shared/memory-readonly-query.mjs](./shared/memory-readonly-query.mjs)）**
   - 网关通过仅绑定 `127.0.0.1` 随机端口 + 会话级随机 256-bit Bearer Token 的本地只读桥（[sidecars/gateway/lib/memory-tool-bridge.mjs](./sidecars/gateway/lib/memory-tool-bridge.mjs)）向聊天模型挂载 4 个精准查询工具：
     - **`memory_query_person`**：按昵称、别名或 QQ 号查询某人的人物 Wiki 画像、长期记忆、人际关系与近期代表发言（轻松回答“帮我总结/介绍一下某某”）；
     - **`memory_query_by_date`**：按自然日期或时间段（如“今天早上”、“昨天晚上”、“上周五”）回溯会话时间线、活跃话题与原始聊天记录；
     - **`memory_query_event`**：按事件/主题关键词（可叠加人物或时间范围）检索具体事项与前因后果（精准回答“某某的考试是什么时候”）；
     - **`memory_query_evidence`**：按记忆 ID 或聊天记录 ID 拉取原始发言及前后上下文，供模型做最终事实核证。
   - **安全与预算护栏**：所有 `botId / scope / chatKey / isOwner` 均由网关按当前活跃回合服务端强制注入，模型传入的越权字段一律剥离；单次工具返回严格限制 `6000 B` 字节预算，内置同轮缓存复用与重复/总额熔断；普通群聊严格隔离在本群作用域，主人私聊支持按需跨白名单群检索。

### 4. 可视化检索调用日志与全链路级联隐私擦除

- **控制台「检索/日志」可视化追踪**：
  - 在 Web 面板「长期记忆 → 检索/日志」中，可按 `全部 / 👤 人物查询 / 📅 日期查询 / 🔍 事件查询 / 🧾 原文核证 / 💡 极薄线索` 实时筛选。
  - 每张调用卡片直观呈现：**精确到秒的调用时间、友好群名/私聊昵称、彩色工具标签、传入的结构化参数、查询耗时（`ms`）、字节预算占用条（`B / 6000 B`）、同轮缓存命中 `⚡` / 预算裁剪 `✂️` / 潜水查后未插话 `🤫` 状态，以及可一键展开的具体返回内容预览（人物 Wiki、记忆 `#ID` 与原始聊天记录片段）**。
- **全链路级联隐私擦除（[shared/memory-privacy.mjs](./shared/memory-privacy.mjs)）**：
  - 无论是用户触发关键词遗忘、整人遗忘、开启禁记黑名单（`no_memory`），还是 **QQ 群内/私聊撤回消息**，系统都会同步物理抹除或隐藏关联的长期记忆、人物 Wiki 引用、群回复账本、FTS5 索引条目以及**所有引用过该人物或原话的检索调用日志**，并在多机器人切换时按 `bot_id` 全表严格隔离。

---

## 其他核心特性

- **原生 `agy acp` 轻/重双进程硬隔离（免桌面 IDE）**：
  - **`hepcat-chat`**（群聊、普通私聊及主人日常聊天模式）：仅开放必要的看图/搜网与只读记忆查询工具，物理隔离文件修改与终端执行权限，大幅削减工具 Schema Token 开销。
  - **`hepcat-owner`**（仅限主人私聊 `/工作` 模式）：开放完整读写文件与终端运维能力，可通过 `HEPCAT_ACP_ADD_DIRS` 指定挂载目录，直接在 QQ 私聊写代码、查日志、管服务；与日常聊天会话独立排队、互不阻塞。
- **无 `4` 后缀的新版 Gemini / Claude 模型体系与动态思考路由**：
  - 内置 `Gemini Hydrogen`、`Gemini Helium`、`Gemini Carbon`、`Gemini Neon`、`Claude Sonnet 5.5`、`Claude Opus 5.5` 分会话/全局切换（支持 `/model neon`、`/model carbon` 等简写，底层 ACP 协议自动适配 CLI 可用模型列表），并支持主人私聊动态思考档位（`low / medium / high / xhigh`）自动路由。
- **KV 缓存友好轮换与实测校准媒体旁路**：
  - 普通会话默认空闲轮换并对齐 KV Cache 存活窗口维持高缓存命中率；仅对超大/多图重媒体（连发 ≥6 图、语音 ≥2MB、视频 ≥1.5MB）启用一次性低消耗媒体旁路摘要，1～5 张日常图片直通主会话。
- **本地轻量智能防抖与群聊插话控流**：
  - 可选运行仅 **13 MB** 的本地 `debouncer-small` 语句完整度模型（由共享守护进程 [shared/ml-daemon.mjs](./shared/ml-daemon.mjs) 按需托管，唯一保留的极轻本地 ONNX 模型），识别用户“话没说完分段连发”自动合并消息；若未安装 ONNX 环境则自动平滑退化为规则防抖。
  - [sidecars/gateway/lib/chime-engine.mjs](./sidecars/gateway/lib/chime-engine.mjs) 提供 0-Token 群内其他机器人识别屏蔽、分群插话概率/冷却/每小时上限、自定义唤醒词与寒暄收尾防尬聊控制。
- **响应式 Web 控制台（`http://127.0.0.1:8091`）**：
  - 一站式管理运行总览、Token 用量与缓存命中看板、会话历史、群白名单与分群插话参数、人设卡片、偷表情包库、长期记忆、人物墙、可视化检索日志与隐私黑名单；支持配置 `web-panel.token` 开启外网密码鉴权与防爆破限流。

---

## 环境要求

- **Node.js `>= 22.5`**（使用内置 `node:sqlite`，核心网关零额外 `npm install` 依赖）
- **Antigravity CLI (`agy`)**（已执行 `agy login` 登录）
- 兼容 **OneBot v11** 的 QQ 协议端（SnowLuma / NapCat / Lagrange 等）
- *（可选）* `ffmpeg` / `ffprobe`：用于视频抽帧与非 Windows 平台图片压缩
- *（可选）* `onnxruntime-node` + `debouncer-small`（约 13 MB，放于 `~/.hepcat-bot/shared-models/debouncer-small`）：启用智能防抖语句完整度判断

---

## 安装与启动

### 1. Windows（PowerShell）

```powershell
# 1. 安装并登录 Antigravity CLI
irm https://antigravity.google/cli/install.ps1 | iex
agy login

# 2. 克隆仓库
git clone https://github.com/Hepcatw/hepcat-bot.git
cd hepcat-bot

# 3. 终端窗口 1：启动 Web 控制台（默认 http://127.0.0.1:8091）
$env:HEPCAT_DATA_DIR="$HOME\.hepcat-bot\data"
node app/web-panel.mjs

# 4. 终端窗口 2：启动 ACP 网关
$env:HEPCAT_BACKEND="acp"
$env:HEPCAT_AGY_BIN=(Get-Command agy).Source
$env:HEPCAT_DATA_DIR="$HOME\.hepcat-bot\data"
$env:HEPCAT_ACP_ADD_DIRS="$HOME\Desktop"   # 主人 /工作 模式可访问的目录，多目录用 ; 分隔
node --disable-warning=ExperimentalWarning sidecars/gateway/gateway.mjs
```

### 2. Linux / macOS / Android（Root Debian chroot 或 Termux proot Debian）

```bash
# 1. 安装 Node.js >= 22.5 与 Antigravity CLI，并完成登录（无浏览器环境加 --no-browser）
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy login

# 2. 克隆仓库到 /opt/hepcat-bot（或任意目录）
git clone https://github.com/Hepcatw/hepcat-bot.git /opt/hepcat-bot
cd /opt/hepcat-bot
chmod +x start-acp.sh start-panel.sh

# 3. 启动 Web 控制台（默认监听 0.0.0.0:8091，详见 start-panel.sh）
./start-panel.sh &

# 4. 启动 ACP 网关
./start-acp.sh
```

### 3. 首次配置

1. 打开浏览器访问 **`http://127.0.0.1:8091`**。
2. 在 **网关与账号** 填入 OneBot HTTP / WebSocket 地址与 Token、机器人 QQ 号与主人 QQ 号。
3. 在 **群聊与权限** 添加允许发言的白名单群号，按需选择 **人设卡片** 与 **默认模型**（如 `Gemini Neon` / `Gemini Carbon` / `Gemini Helium`）。
4. 确认连接正常后关闭 **试运行（Dry Run）** 即可正式使用。

> [!IMPORTANT]
> **远程与公网安全提示**：若通过端口映射或内网穿透将 Web 控制台暴露到公网，请在 `$HEPCAT_DATA_DIR/web-panel.token` 文件中写入自定义访问密码（或设置环境变量 `HEPCAT_WEB_TOKEN`），控制台会自动启用登录鉴权与 429 防爆破限流；若在局域网或 Tailscale 私人组网内使用则可保持免密直连。

---

## 环境变量说明

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `HEPCAT_BACKEND` | `acp` | 驱动后端（固定为 `acp`） |
| `HEPCAT_AGY_BIN` | `/usr/local/bin/agy`（或 PATH 中的 `agy`） | `agy` CLI 可执行文件路径 |
| `HEPCAT_DATA_DIR` | `~/.hepcat-bot/data` | 配置、SQLite 数据库、人设卡与表情包存储目录 |
| `HEPCAT_WEB_HOST` | `127.0.0.1`（`start-panel.sh` 为 `0.0.0.0`） | Web 控制台监听地址 |
| `HEPCAT_WEB_PORT` | `8091` | Web 控制台监听端口 |
| `HEPCAT_WEB_TOKEN` | *(空，或读取 `$HEPCAT_DATA_DIR/web-panel.token`)* | Web 控制台访问密码（留空且仅内网访问时免密） |
| `HEPCAT_ACP_ADD_DIRS` | `/`（未设置时） | 仅对主人私聊 `/工作` 模式生效的挂载目录（Linux/macOS 用 `:` 分隔，Windows 用 `;` 分隔） |
| `HEPCAT_ACP_DISABLE_MCP` | *(空)* | 设为 `1` 时禁用按需只读记忆 MCP 工具并回退传统关键词召回（默认不设，启用 v5 按需工具） |

---

## 相关项目与致谢

- **[Hepcatw/hepcat-gpt](https://github.com/Hepcatw/hepcat-gpt)**：基于 OpenAI Responses API 原生驱动的姊妹版本，共享同套 Memory v5 长期记忆内核、人物墙与可视化检索日志面板。
- ACP 轻量 Agent 隔离思路与 Token 统计维度参考自 [hlulu123/qq-bot-hakimi](https://github.com/hlulu123/qq-bot-hakimi)；多级记忆留存设计参考自 [aureth-labs/dsh-aurabot-qq](https://github.com/aureth-labs/dsh-aurabot-qq)；内置表情素材整理自 [urlien/antigravity-meme-picker](https://github.com/urlien/antigravity-meme-picker) 与 [Aster-Sirius-gemigemi/agy-meme](https://github.com/Aster-Sirius-gemigemi/agy-meme)。

## License

[MIT](./LICENSE)
