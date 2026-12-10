// Prompt builder for "Write draft": turns the user's instruction, subject, recipients and any
// notes already in the composer into a complete email while keeping every fact from the notes
// and inventing nothing.

import { MAX_INSTRUCTION_CHARS } from './aiReply.js';

const DRAFT_SYSTEM = [
  'You are a professional email writing assistant.',
  'Write a complete, well-structured email based on the provided subject, recipient context, and the user\'s instruction and notes or partial draft, if any: follow the instruction, keep every point, fact, name, date and number from them, and do not add claims they do not make.',
  'Return only the email body text.',
  'Use plain text with no markdown or HTML.',
  'Use double newlines between paragraphs.',
].join(' ');

function clip(text, max) {
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…` : text;
}

export function buildAiDraftPrompt({ subject = '', to = '', notes = '', instruction = '' } = {}) {
  const cleanSubject = String(subject || '').trim() || '(none)';
  const cleanTo = String(to || '').trim() || '(none)';
  const cleanNotes = String(notes || '').trim();
  const cleanInstruction = clip(String(instruction || '').trim(), MAX_INSTRUCTION_CHARS);

  const parts = [`Subject: ${cleanSubject}\nTo: ${cleanTo}`];
  if (cleanInstruction) parts.push(`Instruction: ${cleanInstruction}`);
  if (cleanNotes) parts.push(`What I have written so far:\n${cleanNotes}`);

  if (cleanInstruction && cleanNotes) {
    parts.push('Write a complete professional email following the instruction and using what I have written so far.');
  } else if (cleanInstruction) {
    parts.push('Write a complete professional email following the instruction.');
  } else if (cleanNotes) {
    parts.push('Write a complete professional email from it.');
  } else {
    parts.push('Write a complete professional email.');
  }

  return { system: DRAFT_SYSTEM, user: parts.join('\n\n') };
}
