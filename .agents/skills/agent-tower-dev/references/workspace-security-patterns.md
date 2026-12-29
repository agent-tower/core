# Workspace、后台服务与安全边界

修改 Git 操作、持久后台资源、认证、preview 或文件交付时读取本页。路径相对仓库根目录，以下 server 路径省略 `packages/server/src/`。Agent turn / 进程清理见 [pipeline-patterns.md](pipeline-patterns.md)，TeamRun 审查合并规则见 [teamrun-patterns.md](teamrun-patterns.md)。

## Workspace 与 Git

- 任务和成员合并通过 `git/merge-git.ts` 单独设置 Git 命令时限。提交超时后只读核对预期提交，不能仅凭 HEAD 变化认定成功，也不能自动重放写操作。未确认时保留现场，`POST /workspaces/:id/merge` 在原有 `ETIMEDOUT` 错误上附加 shared `WorkspaceMergeTimeout` 详情。Web 同一工作区的合并入口共用 Query mutation 状态。
- `services/workspace.service.ts` 组合 workspace 业务，`git/worktree.manager.ts` / `git/git-cli.ts` 封装 Git，`services/workspace-kind.ts` 统一目录语义。复用这些入口，不在 Route 或前端拼接 branch/worktree 路径。
- `WORKTREE` 使用独立分支和目录；`MAIN_DIRECTORY` 直接使用项目目录并支持非 Git Solo。Agent、文件、终端和 preview 使用 DTO 的 `workingDir`，操作前判断 Git capability 与 workspace kind。不能把回收 worktree 的删除逻辑套到项目主目录。
- 项目默认基础分支通过 `PUT /projects/:id` 更新 `mainBranch`，必须是本地分支。`POST /projects/:id/tasks` 的 `baseBranch` / MCP `create_task.base_branch` 在创建 Task 时快照本地分支；省略使用父任务根工作分支（子任务）或当时项目默认值，null 用于本地目录任务，非 Git/无 HEAD 时省略保存为空。新建根 worktree（含 TeamRun 主工作区）优先继承 Task.baseBranch，旧空值回退项目默认值，不跟随 HEAD；成员工作区仍用显式父分支。工作区恢复保留自身 baseBranch。ProjectService 在事务内固定旧空 Workspace.baseBranch 的有效值再修改默认值，保证已有及休眠工作区目标不变；不得回写新任务已保存的选择。
- `GET /projects/:projectId/workspace-branches` 为项目设置和任务合并确认框提供本地分支与紧凑根 workspace 列表；单个 workspace 的编辑入口是 `SubmitChangesDialog`，`PATCH /workspaces/:id/base-branch` 更新 ACTIVE WORKTREE 根 workspace 的基础分支。修改带原值校验、复用 lifecycle barrier，与 rebase/merge 串行；拒绝托管 Agent、成员子 workspace、运行中的 Session/Invocation、未结束 Git 操作及无共同历史的分支。更新只写元数据并清空旧提交消息；`workspace:git_changed` 的 `base-branch` reason 同步失效 workspace/任务及 Git 缓存，重连补读元数据。UI 保存后关闭合并确认框，先重新审查差异，不自动合并。不要将此字段误认为只影响合并目标，它也控制 diff 和 rebase。
- 一个 Task 可有主 workspace、成员 workspace 和目标提交执行 workspace；hibernate/reactivate 与 merge/archive/delete 是不同操作。修改路径、清理或主 workspace 选择时检查子 workspace、watcher、session 和后台服务，沿既有生命周期入口处理。
- 完成任务的 `WorkspaceService.cleanup()` 与单独 `delete()` 只回收运行资源，保留 Workspace/Session/logSnapshot 及 TeamRun 关联；清空 live paths/preview，完成后写 `cleanedAt`，只有 Task/Project 硬删除才级联清历史。保留 MERGED 结果，单独删除其他状态变 ABANDONED；Session 新建/启动/发送要求 ACTIVE。`cleanedAt` 非空的根工作区不参与自动复用或父任务默认分支选择；TeamRun dedicated 唯一槽位可在主/成员 lifecycle barrier 内从主分支重建，使用新分支名并保留原 Session，失败补偿未绑定资源。任务删除快照保存 `resourcesCleaned`，已清资源不再按历史分支名重复删除，兼容旧快照。分支仍被其他任务引用或删除失败时保留 ownership、`cleanedAt=null` 供重试，已回收目录不重复删除。清理通过 `task:updated` 失效 workspace 列表，重连补读；持久历史验收见 `routes/__tests__/workspace-history.test.ts`（临时 SQLite/真实 Git，覆盖冷读、任务删除及 MAIN_DIRECTORY/TeamRun）。
- Task 父子关系与 TeamRun `parentWorkspaceId` 分开。普通根 workspace 合并目标若已在另一个活跃根 worktree 中检出，合并在目标目录执行，源/目标共用排序获取的 lifecycle barrier，并检查目标活动会话、分支及脏状态；目标后台服务不阻止合并且不会被合并停止。子任务在父 worktree 已回收时合并到保存的父分支，成功后恢复项目目录原分支。父任务常规 cleanup 会保留仍被子任务引用的分支及 workspace 所有权记录，整组任务删除时再回收。
- `services/workspace-lifecycle-barrier.ts` 的 app 级 barrier 协调同一 workspace 的 start/restart、merge、hibernate、archive/delete 和 task/project cleanup。停止资源、文件系统操作和终态写入需在相同 barrier 内；多 workspace 通过 `withWorkspaces()` 排序获取，避免锁顺序不一致。
- 删除、归档、休眠及周期清理通过 `session-resource-cleanup.ts` 对所有关联 Session 执行 stop 和 cleanup gate，包括已完成的 ACP 会话；未确认清理时保留目录与数据库身份。Task cleanup 快照也包含所有 Session，执行旧快照时合并当前关联 Session，不能按业务状态筛掉 runtime owner。
- 独立终端 `destroy()` / `destroyAll()` / `cleanupBySocket()` 均可等待；整树退出确认后才删除 owner，失败保持可重试。HTTP、Socket 断开、TTL 和应用关闭调用方必须等待或显式处理失败。

## Workspace 后台服务

入口为 `services/workspace-background-service.service.ts`、`workspace-background-process-manager.ts`、`routes/workspace-services.ts` 和 `mcp/tools/workspace-services.ts`。

- 定义属于 workspace，独立 PTY 属于 app-owned process manager，生命周期不随 Agent turn、Session 自然完成或 Socket 断开结束。跨 turn 运行的开发 server/watch/worker 使用 workspace-context service MCP；普通 Agent 子进程仍按 runtime 规则清理。
- 命令以 `command + args[]`、workspace 内相对 cwd 表达，不新增任意 env 或 shell 字符串输入。自然退出记录 EXITED/FAILED，不自动 crash restart。
- 显式 stop、workspace hibernate/archive/delete、task/project cleanup 和应用优雅关闭将被停止服务的 desired state 置为 STOPPED 并清理进程树；reactivate 不自动恢复。启动 `reconcile()` 只清理历史 desired RUNNING 或活跃 runtime 记录，将 desired/runtime 置为 STOPPED 并清空 runtime identity/PID，兼容旧版本恢复意图但不自动启动服务。命令定义保留供显式 start/restart 复用。
- 后台服务 `shutdown()` 先关闭启动入口，等待已进入的启动交接，然后清理；失败可重试。关闭后的同一实例不能通过 `reconcile()` 重新接收启动，服务重启使用新实例。
- 完全停止指 desired/runtime 均为 STOPPED 且无 runtime identity。定义保留供同名同配置重启，但不显示在列表、不占服务配额；新建和重启完全停止的定义都要在 lifecycle barrier 内检查可用槽位。不要只按记录总数计算配额。
- merge 默认阻止源 workspace 的活跃后台服务。已有 `stopActiveServices` 请求语义表示调用方明确选择先停止源服务；完成 merge gate 后清理、重验再合并，不能在检查失败前先杀进程。目标 workspace 的后台服务拦截调用已注释，恢复时只需启用 `merge()` 内目标检查调用；不要同时关闭源服务检查、TeamRun readiness 或源服务停服流程。
- 日志是有界内存数据，实体删除需释放；seq 仅在同一 `runtimeInstanceId` 内有效。增量请求携带上一 generation，响应分别表达 `reset`、`truncated`、`hasMore`；换代替换缓存，正常分页不等于丢日志。
- Unix 的 poll/signal 复用 `utils/unix-process-identity.ts` adapter，发信号前校验 PID/PGID、birth identity 及 token 或已验证的父子关系；不回退到未校验的 kill。Linux `/proc` start ticks 与 macOS 秒级 marker 能力不同，单靠 birth marker 不足以证明归属。Windows 重新核验 birth identity 后执行树清理，根先退出时仍需处理已记录后代。

## HTTP、Socket 与 Agent 身份

主要入口为 `middleware/access-auth.ts`、`tunnel-auth.ts`、`agent-cli-local-only.ts`、`services/access-auth.service.ts`、`utils/agent-api-credential.ts`、`internal-api-token.ts` 和 `socket/middleware/`。

- HTTP 有 tunnel session 和可选 access password 两层保护，浏览器使用签名 HttpOnly cookie；沿现有同源写请求/CSRF 与 Socket 认证检查。公共白名单和 Agent CLI 安装的 local-only 边界不可从普通 CRUD 推导放宽。
- 区分 `agentTowerAuthKind` 的 browser、agent、internal、unauthenticated。密码关闭、缺少 Origin/Referer 或客户端自报 Session/Invocation 都不构成 internal/Agent 身份。
- 托管 Agent 取得服务端签发、绑定 Session/Invocation 的 opaque credential；后端由 credential 恢复身份并拒绝冲突 header。应用级内部进程/独立 MCP 使用 internal token，不能将其作为托管 Agent 的默认广域权限。
- Workspace service 允许已通过 AccessAuth 的 browser 读取 list/logs，控制入口只允许合法 Agent/internal；Route 和 Service 都核验 caller。TeamRun 还验证 invocation、active member 和 `runCommands`，不能靠公开 status cookie 或请求 body 绕过。
- Agent credential 跟随 DriverSession/MCP transport，跨普通 CHAT 的自然 turn 完成和 follow-up 有效；DriverSession dispose（含一次性 COMMIT_MSG 的终态回收）、显式 Session stop/delete、启动失败和 app destroy 撤销。不要在可复用对话的消息自然完成时提前失效，也不要在 stop 后保留。
- Access Cookie 名称在请求时按规范化绝对 data dir 派生，不按端口或模块加载时的环境缓存。仅兼容当前实例名称和旧 `agent-tower-access`；preview 过滤需识别完整合法名称族。
- 使用 `utils/error-log.ts:writeErrorLog()` 并沿脱敏边界传递上下文；不能将 token、cookie、prompt、Provider secret、Agent credential 或 TeamRun identity 放进诊断日志。

## 翻译配置与外发边界

- `routes/translations.ts` 提供配置、草稿测试及 Session/房间 overlay/retry；团队共享任务输入位于 `routes/team-runs.ts`，用户投递沿 MessageDeliveryService 接入任务、独立对话和 TeamRun。配置默认关闭，只有合格正文取得翻译资格；不开放任意来源或私聊翻译接口，来源读取和投递动作分别核验当前实体权限。
- 配置和草稿测试只允许现有 owner 入口及经过校验的 internal credential，明确拒绝托管 Agent credential。密码关闭时沿现有普通 owner 访问，不额外要求 browser cookie；非 internal 写请求继续复用 `hasValidSameOriginSignal()`，缺失 Origin 不意味着 internal 身份。不能信任 body 中的成员或身份声明。
- Key 只在独立服务端配置和执行内存中使用；普通配置读取只返回 `keyConfigured`，attempt 快照不得包含 Key。错误响应及日志不得携带请求正文、模板展开值、Authorization、第三方响应体或含凭据 URL；Zod 错误也不能回显用户提交的凭据。
- 外发只使用服务端保存或 owner 草稿中的 HTTP(S) endpoint，禁止 URL 内凭据、query/fragment 和 redirect，不能附带浏览器 Cookie、Agent/internal token。允许 owner 配置本地翻译服务不构成逐条消息自带 URL 的代理能力。
- 代码、路径、链接目标、提及、图片引用及资源/交付指令留在本地，固定系统格式规则要求上游保留占位符，服务端还原返回文本中已识别的占位符。只有待译自然语言、随机保护 token 与必要翻译指令进入 HTTP；不发送历史、系统运行规则、thinking、工具内容或附件全文。保护不是授权替代物，调用方仍需先取得有类型的合格正文。
- 草稿测试不保存配置、不创建 runtime/消息/派活，并与普通翻译共用全局请求额度；独立身份和实例等待数均受限。关闭与 app shutdown 要取消并等待请求句柄退出，不能因 abort 已发出就转借仍未退出请求的额度。

## Preview Gateway

入口为 `services/preview.service.ts`、`preview-runtime-manager.ts`、`routes/previews.ts` 和 `packages/web/src/hooks/use-previews.ts`。新 UI 通过 `/api/previews/:workspaceId/sessions` 获取独立根路径 gateway；`/view/:workspaceId` 是旧客户端兼容路径。

- target 只允许 loopback。本地用 gateway 独立端口，远程按 workspace 复用独立 Quick Tunnel；会话续租与空闲回收交给 manager，target 变更和 server shutdown 立即失效并清理。
- 首次并发 acquire 共享整个 runtime 创建 promise；invalidate/stopAll 撤销启动，并等待尚未交接的 gateway/tunnel。主 tunnel 同样串行交接 start/stop/regenerate，关键 await 后复核启动归属。cloudflared 停止通过可等待的 `cloudflared-process.ts`，必要时升级信号，退出未确认时保留 owner。
- bootstrap 用 workspace preview token 换独立 HttpOnly Cookie；AccessAuth secret 轮换同步使 gateway secret 失效。外层 access/tunnel/gateway Cookie 不传给目标。
- 若目标自身是 Agent Tower，其同名认证 Cookie 按 workspace 改名隔离，转发前恢复目标名。远程 iframe Cookie 使用 `Secure; SameSite=None; Partitioned`；剥离 Cloudflare 客户端标识头，避免目标误判为自身 tunnel 请求。
- 保留目标根路径、HTTP/WebSocket 与流式响应；仅做 frame header、同 target 绝对 redirect、Cookie domain/basePath 和可选 bridge 注入。不恢复通用 HTML/CSS/JS 路径重写。
- 修改 proxy header、redirect、Cookie、WebSocket、鉴权或租约清理时，运行 preview integration tests，不能只验证普通 GET。

## 文件、附件与 Agent 交付

- `routes/files.ts` / `filesystem.ts` 有路径、realpath、symlink 和内部 data dir 保护。文件编辑器允许用户浏览指定目录，与受 Session 绑定的交付文件不同；新增文件端点应复用适用的根目录约束，不把任意路径交给读写 API。
- `routes/attachments.ts` 管理上传、hash 去重、元数据和历史文件，`services/attachment-context.ts` 生成 Agent 附件上下文。附件 ID、浏览器 URL、磁盘 storagePath 是不同用途；沿客户端 URL 解析入口，不把本机绝对路径作为远程浏览器图片 URL。
- Codex visualization 由 `services/agent-visualization.service.ts` 从有效 `CODEX_HOME/visualizations/YYYY/MM/DD/<threadId>` 读取，仅允许当前 Session snapshot 绑定的 thread。文件名、realpath containment、大小及 `routes/sessions.ts` 的 iframe CSP/sandbox 都需要服务端约束。
- `::agent-download{file="relative/path"}` 是 provider-neutral 的交付声明。`services/agent-artifact.service.ts` 从 CHAT turn 的 assistant/来源 invocation 消息提取声明，用 Session 的 workspace/conversation 解析真实目录，校验路径/大小后复制到 data/artifacts 并记录 hash。下载读取持久化副本，不重新读取客户端传入的 workingDir 或 Agent 原始文件路径。`AgentMessageArtifact` 按 (session, 消息, 路径) 记录消息第一次解析到的版本，之后不再改写；`/artifacts/view` 只服务图片类型，按 `message` 返回不可变缓存，SVG 额外带 `sandbox` CSP，查看时只校验副本大小，下载时仍完整校验 hash。

## 按改动验证

从根目录用 `pnpm exec vitest run <路径>` 选取相关测试；同一单元格中省略目录的文件沿用前一个目录：

| 领域 | 测试入口 |
| --- | --- |
| Workspace / Git | `packages/server/src/services/__tests__/workspace.service.test.ts`、`packages/server/src/git/worktree.manager.test.ts`、`packages/server/src/routes/__tests__/workspaces.test.ts` / `git.test.ts` |
| 后台服务 / 身份 | `packages/server/src/services/__tests__/workspace-background-service.service.test.ts`、`workspace-background-process-manager.test.ts`，以及 routes / mcp 的 `__tests__/workspace-services.test.ts` |
| 认证 / Cookie | `packages/server/src/middleware/__tests__/access-auth.test.ts`、`tunnel-auth.test.ts`、`agent-cli-local-only.test.ts`、`packages/server/src/services/__tests__/access-auth.service.test.ts` |
| 翻译权限 / 脱敏 / 外发 | `packages/server/src/routes/__tests__/translations.test.ts`、`packages/server/src/services/__tests__/translation-settings.service.test.ts`、`translation.service.test.ts`、`translation-queue.test.ts`、`translation-protection.test.ts`、`translation-client.test.ts` |
| Preview | `packages/server/src/routes/__tests__/previews.integration.test.ts`、`packages/server/src/services/__tests__/preview-runtime-manager.test.ts` / `preview.service.test.ts` |
| 文件 / 交付 | `packages/server/src/routes/__tests__/files.test.ts`、`filesystem.test.ts`、`attachments.test.ts`、`sessions-visualizations.test.ts`，以及 `packages/server/src/services/__tests__/agent-artifact.service.test.ts` |

真实 Git、DB、listener 和 process 测试使用隔离目录、可用临时端口及显式 teardown，不连接用户正在使用的 app data dir。

## 执行权限档位

Provider 保存选择，SessionManager admission 通过 ExecutionPermissionService 校验支持性与可注入允许档位策略，并传递快照给 runtime。LocalOwnerExecutionPolicy 是当前单用户部署的默认实现；禁止 FULL_ACCESS 仅是档位资格限制，不代表工作区/网络/MCP/宿主资源已隔离。首版不持久化跨任务主体、不实现 RBAC 或即时撤权。未来扩展主体与资源限制时沿此 Service 边界接入，不能把 agent/internal credential 当作用户的完全访问资格，不能在 Definition 中写死角色。
