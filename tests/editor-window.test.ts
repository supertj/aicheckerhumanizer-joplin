import { expect, it, vi } from 'vitest';
import editorWindow from '../src/editor-window';
import { EDITOR_WINDOW_COMMAND } from '../src/selection';

function registerWindowCommand(owner: object) {
  const registerCommand = vi.fn<(name: string, readId: () => string) => void>();
  const dom = { ownerDocument: { defaultView: owner } };
  editorWindow().plugin({ editor: { dom }, registerCommand });
  expect(registerCommand).toHaveBeenCalledExactlyOnceWith(EDITOR_WINDOW_COMMAND, expect.any(Function));
  return registerCommand.mock.calls[0][1];
}

it('keeps the same ID when CodeMirror is recreated and distinguishes separate windows', () => {
  const window = {};
  const first = registerWindowCommand(window);
  const recreated = registerWindowCommand(window);
  const otherWindow = registerWindowCommand({});

  expect(first()).toEqual(expect.any(String));
  expect(recreated()).toBe(first());
  expect(otherWindow()).not.toBe(first());
});

it('registers the same window command in the legacy editor', () => {
  type LegacyEditor = { getWrapperElement(): HTMLElement };
  const owner = {};
  const element = { ownerDocument: { defaultView: owner } } as unknown as HTMLElement;
  const defineExtension = vi.fn<(name: string, readId: (this: LegacyEditor) => string) => void>();
  editorWindow().plugin({ defineExtension });

  expect(defineExtension).toHaveBeenCalledExactlyOnceWith(EDITOR_WINDOW_COMMAND, expect.any(Function));
  const readId = defineExtension.mock.calls[0][1];
  expect(readId.call({ getWrapperElement: () => element })).toBe(registerWindowCommand(owner)());
});
