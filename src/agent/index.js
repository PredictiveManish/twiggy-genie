import { runPlannerAgent } from './planner-agent.js';
import { runLlmAgent, llmConfigured } from './llm-agent.js';

/**
 * Chooses the agent implementation.
 *
 * Default is the deterministic planner: no key needed, reproducible, and every decision is
 * inspectable. With LLM_API_KEY set it uses the LLM tool-calling loop instead, and falls back
 * to the planner (visibly, with the provider's error) if the provider fails.
 */
export async function runAgent({ user, text, session, tools, emit }) {
  if (llmConfigured()) {
    try {
      return await runLlmAgent({ user, text, session, tools, emit });
    } catch (err) {
      emit({
        type: 'status',
        text: `LLM provider error: ${err.message}. Falling back to the built-in planner.`,
        error: true,
      });
      return runPlannerAgent({ user, text, session, tools, emit });
    }
  }
  return runPlannerAgent({ user, text, session, tools, emit });
}

export { llmConfigured };
