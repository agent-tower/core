import { AGENT_DOWNLOAD_DIRECTIVE_EXAMPLE } from '@agent-tower/shared';

// Appended to every CHAT turn, so every word here is paid for on each message.
const AGENT_OUTPUT_INTENT_INSTRUCTIONS = [
  '## Agent Tower file delivery',
  'When you finish a user-requested downloadable deliverable, or want to show the user an image such as a screenshot or chart, add this directive on its own line after the file exists:',
  AGENT_DOWNLOAD_DIRECTIVE_EXAMPLE,
  'Replace the example with the file path relative to the current working directory. Use forward slashes, never an absolute path or `..`, and do not wrap the directive in a code fence. Images appear as pictures in the chat; other files appear as download buttons.',
].join('\n');

export function appendAgentOutputIntentInstructions(prompt: string): string {
  return `${prompt}\n\n${AGENT_OUTPUT_INTENT_INSTRUCTIONS}`;
}
