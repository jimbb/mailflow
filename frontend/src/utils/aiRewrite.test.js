import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { AI_REWRITE_ACTIONS, buildAiRewritePrompt } from './aiRewrite.js';

describe('aiRewrite', () => {
  test('lists improve, shorten and grammar actions', () => {
    assert.deepEqual(AI_REWRITE_ACTIONS, ['improve', 'shorten', 'grammar']);
  });

  test('builds the exact composer prompts for improve, shorten and grammar', () => {
    assert.deepEqual(buildAiRewritePrompt('improve', '  Hello there  '), {
      system: 'You are a professional email writing assistant. Improve the following email for clarity, tone, and professionalism. Return only the improved email body text. Use plain text with no markdown or HTML.',
      user: 'Hello there',
    });
    assert.deepEqual(buildAiRewritePrompt('shorten', 'Long email text'), {
      system: 'You are a professional email writing assistant. Shorten the following email while preserving all key information. Return only the shortened email body text. Use plain text with no markdown or HTML.',
      user: 'Long email text',
    });
    assert.deepEqual(buildAiRewritePrompt('grammar', 'teh email'), {
      system: 'You are a professional email writing assistant. Fix the grammar, spelling, and punctuation in the following email without changing its meaning. Return only the corrected text. Use plain text with no markdown or HTML.',
      user: 'teh email',
    });
  });

  test('falls back to (empty) when text is empty or whitespace', () => {
    assert.equal(buildAiRewritePrompt('improve', '').user, '(empty)');
    assert.equal(buildAiRewritePrompt('shorten', '   \n\t ').user, '(empty)');
    assert.equal(buildAiRewritePrompt('grammar', null).user, '(empty)');
  });

  test('throws on an unknown rewrite action', () => {
    assert.throws(() => buildAiRewritePrompt('translate', 'hi'), /Unknown AI rewrite action/);
  });
});
