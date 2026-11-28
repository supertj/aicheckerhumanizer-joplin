import { expect, it } from 'vitest';
import { canReplace } from '../src/selection';

const original = { noteId: 'first', text: '  selected text  ', range: '3:2-3:19', windowId: 'first-window' };

it('replaces only the original unchanged selection in the original note', () => {
  expect(canReplace(original, { ...original })).toBe(true);
  expect(canReplace(original, { ...original, text: 'selected text' })).toBe(false);
  expect(canReplace(original, { ...original, text: 'new text' })).toBe(false);
  expect(canReplace(original, { ...original, text: '' })).toBe(false);
  expect(canReplace(original, { ...original, noteId: 'second' })).toBe(false);
  expect(canReplace(original, { ...original, range: '10:2-10:19' })).toBe(false);
  expect(canReplace(original, { ...original, windowId: 'second-window' })).toBe(false);
  expect(canReplace(original, undefined)).toBe(false);
});
