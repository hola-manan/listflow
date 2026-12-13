/**
 * Turns AgentStartOptions.checkCommand into a Claude Code PreToolUse hook.
 * A hook, not canUseTool: canUseTool is skipped in Full access and for tools
 * the user's settings already allow, and the check has to run every time.
 */
import type { HookCallbackMatcher, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';
import type { CommandCheck } from '../core/adapter.js';

/** Any tool whose input carries a shell command: Bash, PowerShell, Monitor and the like. */
export function commandCheckHooks(checkCommand: (command: string) => CommandCheck): { PreToolUse: HookCallbackMatcher[] } {
  return {
    PreToolUse: [{
      hooks: [async (input): Promise<HookJSONOutput> => {
        if (input.hook_event_name !== 'PreToolUse') return {};
        const command = (input.tool_input as { command?: unknown } | null)?.command;
        if (typeof command !== 'string') return {};
        const check = checkCommand(command);
        if (check.allow) return {};
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: check.reason ?? 'Blocked by policy.' } };
      }],
      // If the check itself fails, the command doesn't run.
      onFailure: 'block',
    }],
  };
}
