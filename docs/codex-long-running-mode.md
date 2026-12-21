# Codex long-running work in Agent Tower

Implementation notes · Original investigation on Tower `5d561d8` with Codex CLI `0.179.0`

**Use the ∞ Persistent switch on a Codex provider.** Choose a model whose catalog lists `persistent`, enable the switch, save, and select the provider when starting a task or conversation. The choice applies to chats using that provider. Codex can keep trying and checking its results within one turn. Tower retains the existing rules for starting, stopping and finishing the turn.

For example, a user could ask Codex to migrate a package, keep the public API unchanged, and run the build and tests until both pass. A clear stopping condition helps the user control time and cost. Persistent work can use considerably more tokens. The usual permissions and approvals still apply. [OpenAI's long-running work guide](https://learn.chatgpt.com/docs/long-running-work)

## Two features share a shortcut

| Feature | What Codex does | What Tower has to manage |
| --- | --- | --- |
| **Persistent mode** | Continues working in one turn, including acting on feedback. GPT-6.3 Astra advertised it here. | Select the mode, show activity and usage, preserve Stop and approvals, and finish once. |
| **Goal mode** | Stores a verifiable objective on a thread and can start additional turns when idle. | Track the objective separately from each turn. Handle pause, resume, limits, interruptions and final completion. |

In the interactive CLI, use `/persistent` or enter `/goal` by itself on an eligible chat, then send the task. Older Goal workflows also support `/goal <objective>`. The [CLI implementation](https://github.com/openai/codex/pull/67314) distinguishes these cases. In the noninteractive `codex exec` tests below, both slash prefixes reached the model as ordinary text. Tower sends structured settings. [Codex release notes](https://learn.chatgpt.com/docs/changelog) · [OpenAI's Goals walkthrough](https://developers.openai.com/cookbook/examples/codex/using_goals_in_codex)

## Original investigation

I used the installed CLI and Tower's pinned `@agentclientprotocol/codex-acp` 1.10.0 adapter with temporary Codex homes and a local endpoint returning scripted responses. ACP is the Agent Client Protocol that Tower uses to control an agent. These checks exercised real clients and message formats. They did not measure live model quality, account eligibility or hours of unattended execution.

| Check | Result |
| --- | --- |
| `codex debug models` | Only `gpt-6.3-astra` listed `persistent` in this catalog. The [bundled 0.153.4 fallback](../pnpm-workspace.yaml) listed no supporting model in its built-in catalog. |
| Tower API with the captured catalog | `/api/providers/capabilities` offered `persistent`. Testing the draft failed validation. Creating it returned HTTP 400 with `INVALID_ENUM` for CLI and ACP. |
| One-line experiment in a temporary source copy | Allowing `persistent` through the first Codex-only check let both runtimes save Astra providers (HTTP 201). Both still rejected `gpt-6.2-sol` (HTTP 400) through the model check. The new probe and the existing GPT-6 effort test passed before and after, with the expected outcomes for each version. |
| CLI start and resume | Explicit `model_reasoning_effort = "persistent"` applied Codex's Persistent instructions. Omitting the setting on resume in this setup selected `low` and retired the instructions. |
| ACP start, reuse and resume | The adapter advertised `reasoning_effort`. Switching Persistent → medium → Persistent worked on a live connection using `session/set_config_option` and across fresh processes resuming the same thread with explicit settings. |

Tower uses the existing model field and one TOML setting. The equivalent Codex configuration is shown below.

```toml
model = "gpt-6.3-astra"
model_reasoning_effort = "persistent"
```

To check eligibility on another host, run `codex --version` and inspect `codex debug models` for `persistent` under the chosen model's `supported_reasoning_levels`. On an eligible runtime, the following command demonstrates a single invocation without editing global settings. It uses the configured provider and can consume tokens.

```sh
codex -m gpt-6.3-astra -c 'model_reasoning_effort="persistent"' exec --json \
  'Read the test failures, group them by cause, and stop after listing a reproduction command for each group.'
```

Codex 0.179.0 [translates the effort internally](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/protocol/src/openai_models/reasoning_effort.rs#L36-L37) to `disabled` on the tested request and [manages the mode instructions](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/core/src/context/world_state/persistent_mode.rs). Let Codex do that translation. A direct [Responses API integration](https://developers.openai.com/api/docs/guides/persistent-reasoning) uses a separate beta contract with a 24-hour deadline and the clock tool. That deadline gives no guarantee about the lifetime of a Tower process.

## How Tower applies the option

1. **Provider settings.** The [settings page](../packages/web/src/pages/ProviderSettingsPage.tsx) uses the existing effort field and disables the ordinary effort slider while Persistent is on. Switching back within a draft restores the previous supported value. After reopening a saved provider, the default when switching off is Follow CLI.
2. **Validation.** [Provider normalization](../packages/server/src/services/provider-config.service.ts) accepts the Codex value. The [provider routes](../packages/server/src/routes/providers.ts) check the [model catalog](../packages/server/src/services/codex-model-capabilities.service.ts) on test, save, import preview and import. Persistent is absent from the fallback options. [SessionManager](../packages/server/src/services/session-manager.ts) overrides an inherited Persistent setting with `medium` for hidden commit-message helpers without modifying the stored provider.
3. **CLI.** Tower checks the installed CLI catalog again at launch. The [executor](../packages/server/src/executors/codex.executor.ts) sends TOML overrides to `exec` and `exec resume`. The [app-server bridge](../packages/server/src/runtime/codex-cli-control.ts) also passes explicit model and effort in thread requests since saved thread settings can override command defaults. It checks the result before submitting a task. Existing native permission verification still applies.
4. **ACP.** The [Codex adapter integration](../packages/server/src/runtime/acp/agents/codex.ts) checks the actual model and advertised effort on start, resume and load. A reused connection can switch into and out of Persistent when the same provider is edited. If the adapter cannot confirm the selected model and effort, Tower stops before sending the prompt. Select an explicit ordinary effort or start a new session to resolve an incompatible restored setting.

A task follow-up can replace a running turn. Persistent mode does not add in-place steering. [Tower wake-ups](../packages/server/src/services/session-wakeup.service.ts) still handle service exits and scheduled checks after a turn yields. No extra continuation loop is needed.

## Verification after implementation

Provider route tests now save and reopen an advertised model in both runtimes. They also cover an incompatible model change and importing settings on a host that lacks support. Session tests replace the CLI catalog between discovery and launch and check that automatic commit messages leave the saved provider untouched.

With Codex 0.179.0, the Tower ACP driver and adapter 1.10.0 sent six requests to a local scripted endpoint. One connection ran Persistent → high → Persistent → no explicit effort. The last request restored high. Two new processes then ran Persistent on the same thread using resume and load. A separate app-server check confirmed that explicit thread settings override the effort saved on resume. These checks leave account access, actual token cost and long-duration behavior untested.

## If users also need saved goals

Treat this as a separate feature. A completed turn can leave an active goal. Although [Codex exec now follows some goal continuations](https://github.com/openai/codex/pull/66928), Tower's [JSON parser](../packages/server/src/output/codex-parser.ts#L253-L269) settles on the first completion. The [app-server bridge](../packages/server/src/runtime/codex-cli-control.ts#L157-L187) also binds one native turn ID. Premature completion can stop output, trigger cleanup, [auto-commit and move the task to review](../packages/server/src/services/session-manager.ts#L2956-L3000).

- **ACP** advertises [`_session/goal`](https://github.com/agentclientprotocol/codex-acp/blob/061f9a4a2e463a220d7a3ab2ae5e9732837085ef/src/GoalExtension.ts) in `initialize.result._meta.goal`. I exercised set, pause, resume and clear. Setting a goal on a fresh session started a model request but produced no live message stream. After a normal prompt, the same test emitted messages, thread activity and goal updates. Resolve this subscription gap before offering fresh-session controls. The adapter [combines usage and budget limits](https://github.com/agentclientprotocol/codex-acp/blob/061f9a4a2e463a220d7a3ab2ae5e9732837085ef/src/ThreadGoalSnapshot.ts) as `limited`.
- **Codex app-server** exposes `thread/goal/set`, `get` and `clear`, with `updated` and `cleared` notifications. [Setting an active goal can start work](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/app-server/src/request_processors/thread_goal_processor.rs#L149), so avoid a duplicate prompt. Tower's [native CLI approval check](../packages/server/src/services/codex-cli-capabilities.service.ts#L9-L30) currently verifies only a specific macOS arm64 0.161.0 build. Verify newer builds independently before enabling this path.
- **Completion and recovery** need a saved objective and [goal status](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/app-server-protocol/schema/typescript/v2/ThreadGoalStatus.ts) linked to the native thread ID. Track each native turn separately inside one Tower run. Wait for confirmed goal completion and final turn settlement before success. Show paused, blocked, limited and interrupted states distinctly. On reconnect, reconcile state before sending anything. Count pending continuations in [outstanding work](../packages/server/src/services/task-outstanding-work.ts#L24-L63) and prevent a wake-up from duplicating a native continuation.
