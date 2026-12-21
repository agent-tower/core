import { constants, accessSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as acp from '@agentclientprotocol/sdk';
import { AgentType } from '@agent-tower/shared';
import { readCodexModel, readCodexReasoningEffort } from '../../../services/codex-model-capabilities.service.js';
import { which } from '../../../utils/index.js';
import { AgentRuntimeError } from '../../errors.js';
import { projectCodexAcpProvider, withCodexCliUserAgent } from '../codex-provider-config.js';
import { resolveCodexCliUserAgent } from '../codex-cli-identity.js';
import {
  acpMaxStdoutFrameBytes,
  normalizeAcpToolFrame,
} from './tool-frame-normalizer.js';
import { resolveBundledCodexEntrypoint } from './executable-resolution.js';
import type { AcpAgentDefinition, AcpAgentProfile, AcpSessionConfiguration } from './types.js';

const require = createRequire(import.meta.url);

export const codexAcpAgentDefinition: AcpAgentDefinition = {
  agentType: AgentType.CODEX,
  displayName: 'Codex',
  maxStdoutFrameBytes: acpMaxStdoutFrameBytes,
  transformStdoutFrame: normalizeAcpToolFrame,

  projectProvider(provider, inheritedEnvironment) {
    return {
      agentType: AgentType.CODEX,
      ...projectCodexAcpProvider(provider, inheritedEnvironment),
    };
  },

  clientCapabilities(profile) {
    if (profile.authenticationRequest?.methodId !== 'gateway') return {};
    return { auth: { _meta: { gateway: true } } };
  },

  async authenticate(context, response, profile) {
    const request = profile.authenticationRequest;
    if (!request) return;
    if (!response.authMethods?.some(method => method.id === request.methodId)) {
      throw new AgentRuntimeError(
        'authentication_method_unsupported',
        'authenticate',
        `Codex ACP adapter did not advertise the '${request.methodId}' authentication method`,
        false,
      );
    }
    await context.request(acp.methods.agent.authenticate, request);
  },

  async resolveLaunch(input, profile) {
    let adapterPath: string;
    try {
      adapterPath = require.resolve('@agentclientprotocol/codex-acp');
    } catch (error) {
      throw new AgentRuntimeError(
        'missing_adapter',
        'dependency_check',
        'Codex ACP adapter was not found',
        false,
        { cause: error },
      );
    }
    const codexPath = await resolveSystemCodex(profile.environment);
    if (!codexPath && !resolveBundledCodexEntrypoint()) {
      throw new AgentRuntimeError('missing_codex', 'dependency_check', 'Neither system nor bundled Codex Runtime was found', false);
    }
    const environment = { ...profile.environment };
    if (codexPath) environment.CODEX_PATH = codexPath;
    else delete environment.CODEX_PATH;

    // Present the same client identity a native `codex exec` process sends.
    // The version and platform are only known once the runtime is resolved.
    const userAgent = await resolveCodexCliUserAgent({ codexPath, environment });
    const codexConfig = withCodexCliUserAgent(environment.CODEX_CONFIG, userAgent);
    if (codexConfig) environment.CODEX_CONFIG = codexConfig;

    return {
      command: process.execPath,
      args: [adapterPath],
      cwd: input.workingDir,
      env: {
        ...environment,
        ELECTRON_RUN_AS_NODE: '1',
        // Keep Agent Tower's session-scoped MCP when a global server uses the same name.
        DISABLE_MCP_CONFIG_FILTERING: 'true',
      },
    };
  },

  async checkAvailability(provider) {
    try {
      require.resolve('@agentclientprotocol/codex-acp');
    } catch {
      return { type: 'NOT_FOUND', error: 'Codex ACP adapter is not installed' };
    }
    const environment = { ...process.env, ...provider.env };
    const available = await resolveSystemCodex(environment) || resolveBundledCodexEntrypoint();
    return available
      ? { type: 'INSTALLATION_FOUND' }
      : { type: 'NOT_FOUND', error: 'Neither system nor bundled Codex Runtime was found' };
  },

  async configureSession(context, sessionId, response, profile) {
    const modeId = { ASK: 'read-only', AUTO_SANDBOX: 'agent', FULL_ACCESS: 'agent-full-access' }[profile.permissionMode];
    if (!response.modes?.availableModes.some(mode => mode.id === modeId)) {
        throw new AgentRuntimeError(
          'permission_mode_unsupported',
          'session',
          `Codex did not advertise the '${modeId}' permission mode`,
          false,
        );
    }
    // Apply on new, resume and load; an old native session may retain another mode.
    if (response.modes.currentModeId !== modeId) {
      await context.request(acp.methods.agent.session.setMode, {
        sessionId,
        modeId,
      });
    }
    let options = response.configOptions ?? [];
    const option = options.find(candidate => candidate.id === 'fast-mode');
    if (profile.fastMode !== undefined && option) {
      const value = option.type === 'boolean'
        ? profile.fastMode
        : profile.fastMode ? 'on' : 'off';
      if (option.currentValue !== value) {
        const params: acp.SetSessionConfigOptionRequest = typeof value === 'boolean'
          ? { sessionId, configId: option.id, type: 'boolean', value }
          : { sessionId, configId: option.id, value };
        const updated = await context.request(acp.methods.agent.session.setConfigOption, params);
        options = updated.configOptions ?? [];
      }
    }
    if (response.restored && !profile.effort && options.some(candidate =>
      candidate.id === 'reasoning_effort' && candidate.currentValue === 'persistent')) {
      throw new AgentRuntimeError('provider_config_invalid', 'session',
        'Codex ACP restored Persistent mode. Select an explicit reasoning effort or start a new session.', false);
    }
    const configuration = codexTurnConfiguration(context, sessionId, options, profile);
    await configuration.prepareTurn();
    return configuration;
  },
};

function codexTurnConfiguration(
  context: acp.ClientContext,
  sessionId: string,
  options: acp.SessionConfigOption[],
  profile: AcpAgentProfile,
): AcpSessionConfiguration {
  // Keep permission, connection and environment bound to the launch. Only reconcile
  // transitions into/out of Persistent when the same provider is edited in place.
  let persistent = false;
  let priorEffort: string | undefined;
  return {
    updateOptions(next) { options = next; },
    async prepareTurn(provider) {
      const effort = provider ? readCodexReasoningEffort(provider) : profile.effort;
      const option = options.find(candidate => candidate.id === 'reasoning_effort');
      if (!persistent && effort !== 'persistent' && !(effort && option?.currentValue === 'persistent')) return;

      const choices = option?.type === 'select'
        ? option.options.flatMap(choice => 'options' in choice ? choice.options : [choice]).map(choice => choice.value)
        : [];
      const target = effort ?? (priorEffort && choices.includes(priorEffort) ? priorEffort : 'medium');
      if (option?.type !== 'select' || !choices.includes(target)) {
        throw new AgentRuntimeError('reasoning_effort_unsupported', 'session',
          `Codex ACP did not advertise the requested '${target}' reasoning effort for this model.`, false);
      }
      const model = provider ? readCodexModel(provider) : profile.model;
      const currentModel = options.find(candidate => candidate.id === 'model')?.currentValue;
      if ((model && model !== currentModel) || (effort === 'persistent' && !model)) {
        throw new AgentRuntimeError('provider_config_invalid', 'session',
          'Codex ACP did not confirm the model selected for Persistent mode. Start a new session with the selected model.', false);
      }
      if (target === 'persistent' && !persistent && option.currentValue !== 'persistent') {
        priorEffort = option.currentValue;
      }
      if (option.currentValue !== target) {
        const updated = await context.request(acp.methods.agent.session.setConfigOption, {
          sessionId, configId: option.id, value: target,
        });
        options = updated.configOptions ?? [];
        if (options.find(candidate => candidate.id === option.id)?.currentValue !== target
            || options.find(candidate => candidate.id === 'model')?.currentValue !== currentModel) {
          throw new AgentRuntimeError('reasoning_effort_unconfirmed', 'session',
            `Codex ACP did not confirm the requested '${target}' reasoning effort on the selected model.`, false);
        }
      }
      persistent = target === 'persistent';
    },
  };
}

async function resolveSystemCodex(environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  const searchEnvironment = { ...environment };
  for (const key of Object.keys(searchEnvironment)) {
    if (key.toUpperCase() !== 'PATH') continue;
    searchEnvironment[key] = searchEnvironment[key]
      ?.split(path.delimiter)
      .filter(directory => path.isAbsolute(directory) && !/[\\/]node_modules[\\/]\.bin(?:[\\/]|$)/i.test(directory))
      .join(path.delimiter);
  }
  const resolved = await which('codex', { env: searchEnvironment });
  if (resolved) return resolved;

  // Packaged/GUI launches can run without a usable system `which` command.
  // Resolve the same absolute PATH entries directly so a locally installed
  // npm/nvm Codex is still preferred over the bundled fallback. The entries
  // have already been filtered above, so project-local bins stay excluded.
  const pathValue = searchEnvironment.PATH ?? searchEnvironment.Path;
  const executableNames = process.platform === 'win32'
    ? ['codex.exe', 'codex.cmd', 'codex.bat', 'codex']
    : ['codex'];
  for (const directory of pathValue?.split(path.delimiter) ?? []) {
    if (!path.isAbsolute(directory)) continue;
    for (const executableName of executableNames) {
      const candidate = path.join(directory, executableName);
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  return undefined;
}

function isExecutableFile(target: string): boolean {
  try {
    if (!statSync(target).isFile()) return false;
    accessSync(target, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
