export const EDITOR_WINDOW_COMMAND = 'aiCheckerHumanizer.editorWindowId';

export interface Selection {
  noteId: string;
  text: string;
  range: string;
  windowId?: string;
}

export function canReplace(original: Selection, current: Selection | undefined): boolean {
  return current?.noteId === original.noteId && current.text === original.text
    && current.range === original.range && current.windowId === original.windowId;
}
