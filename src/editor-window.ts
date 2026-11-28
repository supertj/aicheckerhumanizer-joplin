import type { CodeMirrorControl } from 'api/types';
import { EDITOR_WINDOW_COMMAND } from './selection';

type LegacyEditor = {
  defineExtension(name: string, readId: (this: { getWrapperElement(): HTMLElement }) => string): void;
};

const windowKey = Symbol.for(EDITOR_WINDOW_COMMAND);

function idFor(element: HTMLElement): string {
  // A note switch can recreate CodeMirror while the editor window stays open.
  const owner = (element.ownerDocument.defaultView ?? window) as Window & { [windowKey]?: string };
  return owner[windowKey] ??= crypto.randomUUID();
}

export default () => ({
  plugin(editor: Pick<CodeMirrorControl, 'editor' | 'registerCommand'> | LegacyEditor) {
    if ('registerCommand' in editor) {
      editor.registerCommand(EDITOR_WINDOW_COMMAND, () => idFor(editor.editor.dom));
    } else {
      editor.defineExtension(EDITOR_WINDOW_COMMAND, function () {
        return idFor(this.getWrapperElement());
      });
    }
  },
});
