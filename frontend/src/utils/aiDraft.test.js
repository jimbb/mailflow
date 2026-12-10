import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildAiDraftPrompt } from './aiDraft.js';
import { MAX_INSTRUCTION_CHARS } from './aiReply.js';

describe('buildAiDraftPrompt', () => {
  test('carries the user instruction along with subject and recipients', () => {
    const { system, user } = buildAiDraftPrompt({
      subject: 'Q3 Quote',
      to: 'Bob <bob@example.invalid>',
      instruction: 'ask for a quote by Friday and mention 200 units',
    });
    assert.match(system, /keep every point, fact, name, date and number/);
    assert.match(system, /do not add claims they do not make/);
    assert.match(user, /^Subject: Q3 Quote\nTo: Bob <bob@example\.invalid>/);
    assert.match(user, /Instruction: ask for a quote by Friday and mention 200 units/);
    assert.doesNotMatch(user, /What I have written so far:/);
  });

  test('combines the instruction with notes already typed in the body', () => {
    const { user } = buildAiDraftPrompt({
      subject: 'Quote',
      to: 'bob@example.invalid',
      notes: '200 units, need it by Friday\nbudget 5k',
      instruction: 'keep it brief and friendly',
    });
    assert.match(user, /Instruction: keep it brief and friendly/);
    assert.match(user, /What I have written so far:\n200 units, need it by Friday\nbudget 5k/);
    assert.match(user, /following the instruction and using what I have written so far/);
  });

  test('falls back cleanly when the instruction is empty', () => {
    const withNotes = buildAiDraftPrompt({
      subject: 'Quote',
      to: 'bob@example.invalid',
      notes: '200 units',
      instruction: '   ',
    });
    assert.doesNotMatch(withNotes.user, /Instruction:/);
    assert.match(withNotes.user, /What I have written so far:\n200 units/);

    const bare = buildAiDraftPrompt({ subject: '', to: '', notes: '', instruction: '' });
    assert.equal(bare.user, 'Subject: (none)\nTo: (none)\n\nWrite a complete professional email.');
  });

  test('clips an overlong instruction to MAX_INSTRUCTION_CHARS', () => {
    const { user } = buildAiDraftPrompt({
      subject: 'Long',
      to: 'bob@example.invalid',
      instruction: 'a'.repeat(MAX_INSTRUCTION_CHARS + 200),
    });
    const line = user.split('\n').find(l => l.startsWith('Instruction: '));
    const value = line.slice('Instruction: '.length);
    assert.equal(value.length, MAX_INSTRUCTION_CHARS);
    assert.ok(value.endsWith('…'));
  });
});
