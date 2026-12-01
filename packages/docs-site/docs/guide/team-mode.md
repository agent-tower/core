---
title: 团队模式
description: 使用 TeamRun、Team Room 和多个 agent 协作完成任务。
---

# 团队模式

团队模式通过 TeamRun 把一个任务拆给多个 Agent 成员。成员在同一个 Team Room 中沟通，用户或成员可以通过 `@` 提及其他成员来创建 WorkRequest，Agent 完成工作后通过 RoomMessage 回报结果。

## 适用场景

- 一个任务需要实现、审查、测试等多个角色协作。
- 需要让多个 Agent 在独立或共享 workspace 中并行工作。
- 希望所有决策、请求和结果都沉淀在同一个 Team Room 中。

普通单人任务仍然可以使用 Solo Agent 流程。只有需要团队协作时才创建 TeamRun。

## Agent MCP 前置要求

每个 TeamRun 成员背后的 Agent 都必须能访问 Agent Tower MCP server。否则 Agent 只能完成普通代码任务，无法可靠使用 Team Room、私聊、WorkRequest 控制等 room 工具。

Agent Tower 会为自己启动的 Claude Code CLI、Codex CLI 和 ACP 会话动态提供完整 MCP 配置，无需用户在全局客户端配置中注册。其他 CLI 仍需配置 Agent Tower MCP server，推荐使用正式名称 `agent-tower`：

```json
{
  "mcpServers": {
    "agent-tower": {
      "command": "agent-tower-mcp",
      "args": [],
      "env": {
        "AGENT_TOWER_URL": "http://127.0.0.1:12580"
      }
    }
  }
}
```

`AGENT_TOWER_URL` 只表示 MCP server 应连接哪个 Agent Tower 后端。TeamRun 身份不是手工写在配置里的，它会在 TeamRun 启动 Agent session 时由 Agent Tower 注入。

Team Room 和私聊相关工具依赖这些受信任身份变量：

- `AGENT_TOWER_AGENT_CREDENTIAL`
- `AGENT_TOWER_TEAM_RUN_ID`
- `AGENT_TOWER_MEMBER_ID`
- `AGENT_TOWER_INVOCATION_ID`
- `AGENT_TOWER_SESSION_ID`

`AGENT_TOWER_AGENT_CREDENTIAL` 是 Agent Tower 为托管 Agent/MCP 签发的临时凭据，只绑定当前 session/invocation。应用级 `AGENT_TOWER_INTERNAL_TOKEN` 不会暴露给托管 Agent；它只用于可信内部进程或手动配置的 MCP 客户端，不要把真实 token 提交到仓库。

安全边界：`memberId` 和 `invocationId` 不能通过提示词、tool args 或手工参数显式传给 MCP 工具。它们必须由 Agent Tower 启动器注入到 Agent/MCP 运行环境中。这样 room 工具才能按当前成员身份过滤私聊内容，并防止 Agent 冒充其他成员。

## Claude Code CLI

Tower 在新建和续接 Claude Code CLI 会话时自动注入内置 MCP，包括当前 TeamRun、成员、invocation 和 session 身份。用户无需修改 `~/.claude.json` 或项目 `.mcp.json`。

内置 MCP 使用带会话后缀的名称（`agent-tower-…`）。旧 `agent-tower`、`agent-tower-dev` 的工具在本次启动中过滤，团队工具使用当前 Tower 的配置；其他 MCP 继续加载。ASK 和 FULL_ACCESS 沿用现有权限规则，完整行为见 [MCP 集成](../integrations/mcp.md)。

## Codex CLI

由 Agent Tower 启动的 Codex CLI 会在新建、续接和原生 app-server 启动时动态注册 MCP，使用当前 Tower 的启动入口、后端地址和会话凭据。这同时适用于普通任务和 TeamRun，无需修改 `~/.codex/config.toml`。

托管 MCP 使用带会话身份后缀的独立名称（`agent-tower-…`），避免继承旧地址、禁用状态或工具筛选。若已配置 `agent-tower` 或 `agent-tower-dev`，这些旧别名仅在本次启动中禁用，避免工具重复；其他 MCP 保持原配置。动态配置不写入用户或项目文件。

如果在 Agent Tower 外部手动运行 Codex 并访问 Tower，则仍需在 `~/.codex/config.toml` 的 `mcp_servers` 中配置，例如：

```toml
[mcp_servers.agent-tower]
command = "agent-tower-mcp"

[mcp_servers.agent-tower.env]
AGENT_TOWER_URL = "http://127.0.0.1:12580"
```

外部客户端的认证配置见 [MCP 集成](../integrations/mcp.md)。当 Codex 由 TeamRun 启动时，Agent Tower 会同时注入 TeamRun 身份；用户不需要把 `AGENT_TOWER_MEMBER_ID` 或 `AGENT_TOWER_INVOCATION_ID` 写进全局配置。

## Cursor Agent CLI

Cursor 使用 `mcpServers` JSON 配置，位置可以是全局 `~/.cursor/mcp.json`，也可以是项目内 `.cursor/mcp.json`。

普通配置示例：

```json
{
  "mcpServers": {
    "agent-tower": {
      "command": "agent-tower-mcp",
      "env": {
        "AGENT_TOWER_URL": "http://127.0.0.1:12580",
        "AGENT_TOWER_INTERNAL_TOKEN": "${env:AGENT_TOWER_INTERNAL_TOKEN}",
        "AGENT_TOWER_TEAM_RUN_ID": "${env:AGENT_TOWER_TEAM_RUN_ID}",
        "AGENT_TOWER_MEMBER_ID": "${env:AGENT_TOWER_MEMBER_ID}",
        "AGENT_TOWER_INVOCATION_ID": "${env:AGENT_TOWER_INVOCATION_ID}",
        "AGENT_TOWER_SESSION_ID": "${env:AGENT_TOWER_SESSION_ID}"
      }
    }
  }
}
```

这里的 `${env:AGENT_TOWER_*}` 是占位符，用于承接 Agent Tower 启动器注入到 Cursor Agent 进程中的内部凭证和身份变量。不要把具体 internal token、member id、invocation id 或 session id 写死到 `mcp.json`，这些值由 Agent Tower 管理，TeamRun invocation 之间也可能不同。

## Claude Code

Claude Code 可以通过 MCP 配置使用 `agent-tower-mcp`。普通配置示例：

```json
{
  "mcpServers": {
    "agent-tower": {
      "command": "agent-tower-mcp",
      "args": [],
      "env": {
        "AGENT_TOWER_URL": "http://127.0.0.1:12580"
      }
    }
  }
}
```

TeamRun 启动 Claude Code 成员时会提供当前成员的 TeamRun 身份。用户只需要配置 Agent Tower MCP server，不需要在 MCP 配置里写死具体 member id、invocation id 或 session id。

## 使用流程

1. 在任务详情页创建 TeamRun，选择团队模板或成员预设。
2. 在 Team Room 里发送公开消息或 `@` 提及某个成员。
3. 被提及成员会收到 WorkRequest；Confirm 模式下需要用户或队列管理员批准。
4. Agent session 启动后，通过 MCP room 工具读取房间、回复结果、必要时私聊相关成员。
5. 团队所有运行中和排队中的工作结束后，任务可进入审查阶段。

Agent 在 Team Room 消息中发送 localhost 链接时，点击链接会打开该消息来源 workspace 的 Preview，而不是访问当前手机或电脑自己的 localhost。

## 创建时的语言转换

在设置中启用语言转换后，创建团队会先保存创建请求并翻译任务正文。等待期间任务页显示“待创建团队”、翻译状态以及重试、发送原文、取消等可用操作；刷新后可以继续处理。翻译完成并通过检查后才会创建团队。确认模式的首条工作仍需批准，自动模式会进入原有调度流程。

成员读取的任务输入固定为本次采纳的正文，任务标题和描述保留原文。用户可在房间中查看原文与实际发送内容的对照。等待时修改任务正文会使旧翻译失效，并使用同一组成员重新等待；修改成员预设不会替换已受理的成员配置。取消后可重新提交创建。

网络超时或响应丢失时，在任务页使用“核对团队创建”恢复原请求，避免重新创建任务。恢复不会覆盖当前编辑的草稿或附件。

## 分享成员预设

在 **设置 → 团队协作 → 成员预设** 中，打开一个已保存的预设并点击 **导出**，即可下载 JSON 文件。文件包含角色提示词、别名、能力开关、成员策略和头像。Provider 以 ID 引用。

接收方在成员预设列表点击 **导入**，选择 JSON 文件，核对配置后点击 **创建**。如果当前实例没有可用的对应 Provider，请先在表单中选一个可用的 Provider。每次创建都会生成一条新预设，同名预设也可保留。

本实例上传的头像随文件传输。若源图片无法读取，导出会提示并保留原链接。外部头像继续使用原链接。

## 成员策略

成员配置会在创建 TeamRun 时快照保存，后续修改预设不会自动改写已存在的 TeamRun 成员。

| 字段 | 说明 |
| --- | --- |
| `workspacePolicy` | `none`、`shared` 或 `dedicated`，控制成员是否使用共享 workspace 或专用子 workspace |
| `triggerPolicy` | `MENTION_ONLY` 或 `USER_MESSAGES`，控制成员如何从房间消息触发工作 |
| `sessionPolicy` | `new_per_request` 或 `resume_last`；每个请求都有独立的 Tower Session，`resume_last` 仅续用成员上一次的 Agent 原生上下文 |
| `queueManagementPolicy` | `own_only` 或 `team_pending`，控制成员能看到和管理的 WorkRequest 队列范围 |

成员能力开关控制是否能读房间、发消息、提及成员、停止其他成员工作、读写文件、运行命令、查看 diff 或合并 workspace。

## 私聊和可见性

TeamRun 支持公开 RoomMessage 和私聊消息。私聊消息只对发送者和收件成员可见；MCP 工具会按当前 TeamRun 成员身份过滤可见消息。

房间消息列表可能只返回预览内容。需要完整正文时，使用消息详情接口或 MCP 的 `get_room_message`。
