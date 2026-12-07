# dsh-openai-gateway

[English](README.en.md) | 中文

为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 提供标准 OpenAI 兼容 HTTP 接口的插件，由**真实 DSH Agent 会话**提供服务——工具调用、bash/文件访问、技能与预设人格全部可用。这是一个 **Agent 网关**，不是轻量 LLM 代理。

## 来源与演进

本插件基于社区项目 **`dsh-openai-api`**（2026 年 8 月出现，原作者维护）二次开发而来。原项目提供了最基本的 OpenAI 兼容端点与侧栏端口展示；本项目在其基础上进行了大规模重构与扩展——角色会话持久化、按预设的模型路由与跨 provider 解析、SQLite 会话映射、自动工作区管理、流式执行进度与心跳等能力均为本项目新增，功能与架构已远超原项目，因此独立更名为 **`dsh-openai-gateway`** 维护。

从旧版 `dsh-openai-api` 迁移零手工操作：旧配置键（`cwd`、`sessionMapPath`）自动兼容忽略，旧数据目录 `openai-api/` 的会话映射与工作区在首次启动时自动合并/迁移到 `openai-gateway/`。

## 接口

安装到 profile 后，harness Web 服务额外提供（前缀可配，默认 `/v1`）：

| 接口 | 用途 |
| --- | --- |
| `POST /v1/chat/completions` | Chat Completions API（流式 + 非流式） |
| `POST /v1/responses` | Responses API 子集（流式 + 非流式） |
| `GET /v1/models` | 可用模型列表（即 Agent 预设列表） |

同时在侧栏底部提供一行 **API**，展开显示接入地址、鉴权状态与可复制示例，并有一键检测。

## 会话模型

- **`model` = Agent 预设 id**。客户端请求哪个 `model`，就由同名 Agent 预设处理；预设列表即 `/v1/models` 返回的列表。
- 会话身份为 `(API Key 租户, 预设, 会话键)`：不同 Key 天然隔离；预设由请求体 `model` 字段选择；会话语义来源优先级为 `X-Session-Id`（如角色名，本项目私有头）**> 顶层 `user`（OpenAI 标准字段）** > （两者都无 → 一次性会话）。
- **多轮续接**：同一个会话语义键（`X-Session-Id` 或 `user`）跨请求续接同一会话，跨重启自动恢复；不同键互相隔离。续接会话的第一个请求会把客户端完整消息数组**播种**进会话；后续请求只发最新一轮，历史由会话持有。
- **默认无状态（一次性会话）**：客户端既不带 `X-Session-Id`、也不带顶层 `user` 时，每次请求都是相互独立的一次性会话，互不干扰——code-review 这类工具的多次独立评审不会串进同一个会话。请求即用即弃，不落盘，响应后即释放。
- **原生排队并发**：同一会话的并发请求不再被拒绝——忙碌时新请求进入 DSH agent 的原生 inbox，当前回合结束后依次处理（典型场景：客户端超时重试不会报错，重试请求自动排队执行）。每个请求有独立的响应流，事件按回合归属各自转发。同一会话最多 8 个在途请求，超过返回 429。
- 客户端的 `tools` / `function_call` 会被拒绝——工具由 Agent 自主决定，不由客户端指定。
- **`response_format` / `text.format`（结构化输出）**：支持 `json_object` 与 `json_schema`——本网关无法像普通 LLM 那样强制单次采样 JSON，因此会把结构化要求转成给 Agent 的指令（要求最终答案输出为合法 JSON / 符合给定 schema），由 Agent 在其最终回复中产出。`text`（或缺失）不注入指令；不支持的 `type` 返回 400，`json_schema` 缺 schema 或过大也返回 400。

## 模型路由

会话创建时的 LLM 路由优先级：

```
modelByPreset[预设id] → modelOverride → 宿主默认模型
```

- `modelByPreset`：每个预设可用不同模型，值可以是**任意 provider** 的模型——插件通过聚合全部 provider 的模型目录自动解析该模型归属的 provider（如让 `code` 预设走 DeepSeek 账号、`standard` 走 Z.ai）。
- 在线改配置即时生效（面板保存即重载）；但**已存在的会话**保持创建时的模型，新会话才使用新路由。

## 工作区（自动管理，不可配置）

每个 Agent 预设固定使用独立工作区：

```
$DSH_HOME/openai-gateway/workspaces/<预设id>
```

首次使用自动创建目录并在 web 端注册（显示名为 Agent 名字），会话自动挂入对应工作区分组。无需提前建目录或做任何映射。

## 流式行为

- `delta.content`：Agent 提交的最终文本（每条 committed 消息一帧，非逐 token）。
- `delta.reasoning_content`：**执行进度流**——工具调用（`⏺ 工具名 参数`）、工具完成、思考过程都实时映射到这里（DeepSeek 兼容字段，主流客户端渲染为可折叠"思考过程"）。长任务客户端不再干等。
- 心跳：流式空闲超过 15 秒自动发送 `: keep-alive` 注释帧，防止代理/网关空闲超时断连。
- 中途失败以错误帧显式收尾（Responses API 为 `event: error`），不会静默挂起。
- 以上进度转发由 `streamProgress` 开关控制（默认开）。

## 安装

```sh
# 远程安装最新版本（从 GitHub 默认分支拉取）
dsh plugin --profile web add https://github.com/wutao-coder/dsh-openai-gateway.git

# 本地目录安装（先 clone 源码，便于随源码迭代）
git clone https://github.com/wutao-coder/dsh-openai-gateway.git
dsh plugin --profile web add file:/absolute/path/to/dsh-openai-gateway
```

包已声明 DSH 组合包，安装时会自动加入 `openai-gateway` 组件。桌面端可在插件页面安装并「立即启用」即时生效；CLI 安装需重启 profile。桌面端端口是动态分配的，实际地址以侧栏 **API** 行显示为准。

## 配置

在 profile 补丁层（`$DSH_HOME/profiles/web/cordis.patch.yml`，桌面端为 `profiles/desktop/`）覆盖组件配置：

```yaml
- id: openai-gateway
  config:
    pathPrefix: /v1                    # 可选，默认值如此
    # modelOverride: my-model          # 可选；全局 LLM 模型覆盖
    # modelByPreset:                   # 可选；每个预设不同模型
    #   code: deepseek-flash
    #   standard: glm-5.4
    # sessionMapMax: 5000              # 可选；映射条目上限，0 = 不按条目淘汰
    # sessionMapTtlDays: 0             # 可选；映射过期天数，0 = 永不过期
    # streamProgress: true             # 可选；流式执行进度开关
    # apiKeys:                         # 可选；省略 = 不鉴权
    #   - sk-...
    # allowedOrigins:                  # 可选；允许跨域的浏览器来源
    #   - https://example.com
    # maxBodyBytes: 33554432           # 可选；请求体上限
```

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `pathPrefix` | `/v1` | 三个接口的路由前缀。 |
| `modelOverride` | 宿主默认 | 所有 API 会话的全局 LLM 模型覆盖。 |
| `modelByPreset` | 未设 | 每预设模型覆盖：预设 id → 模型 id（可跨 provider）。 |
| `apiKeys` | 未设 = 不鉴权 | 每个 Key 一个独立租户；设置后必须 `Authorization: Bearer <key>`。 |
| `sessionMapMax` | `5000` | 会话映射条目上限（SQLite）；`0` = 不按条目淘汰。 |
| `sessionMapTtlDays` | `0` | 映射过期天数（按最后使用时间，复用自动续期）；`0` = 永不过期。 |
| `streamProgress` | `true` | 流式执行进度（工具步骤 + 思考 → `reasoning_content`）开关。 |
| `maxBodyBytes` | `33554432` | 最大 JSON 请求体字节数。 |
| `allowedOrigins` | 未设 | 允许跨域调用的额外浏览器来源。 |

已废弃（接受但忽略）：`cwd`、`sessionMapPath`——工作区与会话映射库（`session-map.db`，Node 24 内置 `node:sqlite`）固定在数据目录 `$DSH_HOME/openai-gateway/` 下，自动创建。

改配置可通过设置页直接保存（即时重载生效），或改 YAML 后重启 profile。

## 设置页

启用后在设置里出现 **API 接入** 页：

- **接入信息卡片**：Base URL、鉴权状态、可达性检测、curl 示例。
- **接入表格**：路由前缀、可用 Agent 预设列表。
- **模型路由表格**：全局模型覆盖下拉（候选聚合所有 provider 的模型，标注归属 provider）。
- **各预设模型覆盖表格**：`Agent 预设 | LLM 模型 | 删除` 行编辑，两侧都带下拉候选，`+ 添加覆盖` 增行。
- **会话与安全表格**：浏览器来源、请求体上限、API Key 管理（生成/显隐/删除）、流式执行进度开关。
- **高级折叠**：会话映射容量/过期天数、数据目录（只读）。

标题旁的 **?** 悬停或点击显示该项说明。保存后插件即时重载。

## 鉴权与信任

- 设置了 `apiKeys`：必须精确 `Authorization: Bearer <key>`，匹配的 Key 即租户。
- 未设置：不做任何鉴权，监听端口是唯一边界——对外暴露前请务必设置 Key。
- 其它 Origin 的浏览器跨域调用一律拒绝，携带有效 Key 也不放行；需要跨域加入 `allowedOrigins`。三个接口都响应 `OPTIONS` 预检。

## 本地开发

```sh
node client/build.mjs         # 由 client/ 源码生成 lib/client.js（浏览器半）
npm test                      # 全部测试（协议冒烟 + 单元 + 打包一致性）
node client/build.mjs --check # 校验 bundle 与源码同步
```

浏览器半源码结构：`client/model.js`（纯函数）、`client/ui.js`（面板与设置页组件）、`client/entry.js`（槽位注册）、`client/settings.js`（设置页装配）、`client/styles.css`（DSH 主题令牌样式）。`lib/client.js` 是生成文件，勿手改。

协议冒烟测试使用假 Agent、回环临时端口与临时数据目录（`DSH_HOME` 指向临时目录），不调用真实模型、不触碰用户数据。
