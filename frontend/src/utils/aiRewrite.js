const PROMPTS = {
  improve: {
    system: 'You are a professional email writing assistant. Improve the following email for clarity, tone, and professionalism. Return only the improved email body text. Use plain text with no markdown or HTML.',
  },
  shorten: {
    system: 'You are a professional email writing assistant. Shorten the following email while preserving all key information. Return only the shortened email body text. Use plain text with no markdown or HTML.',
  },
  grammar: {
    system: 'You are a professional email writing assistant. Fix the grammar, spelling, and punctuation in the following email without changing its meaning. Return only the corrected text. Use plain text with no markdown or HTML.',
  },
};

export function buildAiRewritePrompt(action, text) {
  const prompt = PROMPTS[action];
  if (!prompt) throw new Error(`Unknown AI rewrite action: ${action}`);
  return { system: prompt.system, user: String(text || '').trim() || '(empty)' };
}

export const AI_REWRITE_ACTIONS = Object.keys(PROMPTS);
