import joplin from 'api';
import { ContentScriptType, MenuItemLocation, SettingItemType } from 'api/types';
import type { ViewHandle } from 'api/types';
import {
  ACCOUNT_URL,
  ApiClient,
  ApiError,
  PRICING_URL,
  formatBalance,
  formatDetection,
  formatHumanize,
  modeLabels,
  rewriteOutput,
} from './api-client';
import type { Mode, Strength } from './api-client';
import { httpsTransport } from './https-transport';
import { canReplace, EDITOR_WINDOW_COMMAND } from './selection';
import type { Selection } from './selection';

const section = 'aiCheckerHumanizer';
const dialogs = () => joplin.views.dialogs;
const show = (message: string) => dialogs().showMessageBox(message);
const missingKey = 'Add your AI Checker Humanizer API key first.';
const markdownOnly = 'Switch to the Markdown editor to check or humanize selected text.';
const copied = "We couldn't replace the selection, so the rewrite is on your clipboard.";

const strengths = { light: 'Light', medium: 'Medium', heavy: 'Heavy' };
const selectionCommands = {
  check: {
    label: 'Check selection for AI',
    noEditor: 'Open a note and select the text you want to check.',
    empty: 'Select the text you want to check first.',
    running: 'A check is already running.',
    progress: 'Checking for AI…',
  },
  humanize: {
    label: 'Humanize selection',
    noEditor: 'Open a note and select the text you want to humanize.',
    empty: 'Select the text you want to humanize first.',
    running: 'A rewrite is already running.',
    progress: 'Humanizing… this can take a few minutes.',
  },
} as const;
type Operation = keyof typeof selectionCommands;

let keyDialog: ViewHandle;
let keyPrompt: Promise<void> | undefined;
const running = new Set<string>();

async function openLink(message: string, url: string) {
  if (await show(`${message}\n${url}`) === 0) {
    await joplin.commands.execute('openItem', url);
  }
}

async function offerCredits(message: string) {
  await openLink(`${message}\n\nOpen the pricing page in your browser to buy API credits?`, PRICING_URL);
}

async function showBalance(client: ApiClient) {
  const balance = await client.getBalance();
  const message = formatBalance(balance);
  if (balance.creditsRemaining === 0) {
    await offerCredits(message);
  } else {
    await show(message);
  }
}

async function promptForKey(message: string) {
  // Only fixed plugin copy is interpolated into these dialogs.
  await dialogs().setHtml(keyDialog, `
    <p>${message}</p>
    <form name="credentials">
      <label for="apiKey">API key</label>
      <input id="apiKey" name="apiKey" type="password" autocomplete="off" />
    </form>
  `);
  const result = await dialogs().open(keyDialog);

  if (result.id === 'getKey') {
    await openLink('Open your account page in your browser to create an API key?', ACCOUNT_URL);
  } else if (result.id === 'ok' || result.id === 'testKey') {
    const input: unknown = result.formData?.credentials?.apiKey;
    const key = typeof input === 'string' ? input.trim() : '';
    if (!key.startsWith('ach_live_')) {
      await show('Enter an API key that starts with ach_live_.');
    } else if (result.id === 'ok') {
      await joplin.settings.setValue('apiKey', key);
    } else {
      try {
        const balance = await new ApiClient(key, httpsTransport).getBalance();
        if (await show(`${formatBalance(balance)}\n\nSave this API key?`) === 0) {
          await joplin.settings.setValue('apiKey', key);
        }
      } catch (error) {
        await showError(error, false);
      }
    }
  }
}

async function openKeySettings(message: string) {
  if (!keyPrompt) {
    keyPrompt = promptForKey(message).finally(() => { keyPrompt = undefined; });
  }
  await keyPrompt;
}

async function apiClient(): Promise<ApiClient | undefined> {
  const key = String(await joplin.settings.value('apiKey') ?? '').trim();
  if (key) return new ApiClient(key, httpsTransport);
  await openKeySettings(missingKey);
}

async function showError(error: unknown, offerSettings = true) {
  if (!(error instanceof ApiError)) {
    await show("Couldn't complete the command. Try again.");
    return;
  }

  if (error.action === 'settings' && offerSettings) {
    if (await show(`${error.message}\n\nOpen API key settings?`) === 0) {
      await openKeySettings('Enter a new API key.');
    }
  } else if (error.action === 'buyCredits') {
    await offerCredits(error.message);
  } else {
    await show(error.message);
  }
}

interface Position {
  line: number;
  ch: number;
}

function isPosition(value: unknown): value is Position {
  if (value === null || typeof value !== 'object') return false;
  const { line, ch } = value as Partial<Position>;
  return Number.isInteger(line) && Number.isInteger(ch);
}

async function editorWindowId(): Promise<string | undefined> {
  const id: unknown = await joplin.commands.execute('editor.execCommand', {
    name: EDITOR_WINDOW_COMMAND,
  }).catch(() => undefined);
  if (typeof id === 'string') return id;
}

async function readSelection(windowId: string | undefined): Promise<Selection | 'noEditor' | 'unsupported' | 'multiple' | undefined> {
  const [noteId] = await joplin.workspace.selectedNoteIds();
  if (!noteId) return 'noEditor';

  // TinyMCE strips HTML from selectedText and interprets replacement strings as HTML.
  // A CodeMirror selection also gives us coordinates to distinguish identical passages.
  const ranges: unknown = await joplin.commands.execute('editor.execCommand', { name: 'listSelections' })
    .catch(() => undefined);
  // TinyMCE acknowledges editor.execCommand without returning CodeMirror selection ranges.
  if (ranges === true) return 'unsupported';
  if (!Array.isArray(ranges)) {
    const markdown = typeof joplin.settings.globalValues === 'function'
      ? await joplin.settings.globalValues(['editor.codeView']).then(([value]) => value)
        .catch(() => joplin.settings.globalValue('editor.codeView'))
      : await joplin.settings.globalValue('editor.codeView');
    return markdown ? undefined : 'unsupported';
  }
  if (ranges.length > 1) return 'multiple';

  const range: unknown = ranges[0];
  if (!range || typeof range !== 'object' || !('anchor' in range) || !('head' in range)) return undefined;
  const { anchor, head } = range;
  if (!isPosition(anchor) || !isPosition(head)) return undefined;

  const text: unknown = await joplin.commands.execute('selectedText').catch(() => undefined);
  const [currentNoteId] = await joplin.workspace.selectedNoteIds();
  if (typeof text !== 'string' || currentNoteId !== noteId || windowId !== await editorWindowId()) return undefined;
  const coordinates = [`${anchor.line}:${anchor.ch}`, `${head.line}:${head.ch}`].sort().join('-');
  return { noteId, text, range: coordinates, windowId };
}

async function applyRewrite(original: Selection, output: string): Promise<boolean> {
  const current = await readSelection(original.windowId).catch(() => undefined);
  if (current && typeof current !== 'string' && canReplace(original, current)) {
    // A single native edit preserves the editor's undo behavior.
    try {
      if (await joplin.commands.execute('replaceSelection', output) !== false) return true;
    } catch {
      // The editor may have closed before the command arrived.
    }
  }
  await joplin.clipboard.writeText(output);
  return false;
}

async function showProgress(operation: Operation): Promise<() => void> {
  const message = selectionCommands[operation].progress;
  const toast = { message, duration: 8_000 };
  try {
    await dialogs().showToast(toast);
    const timer = setInterval(() => { void dialogs().showToast(toast).catch(() => {}); }, toast.duration);
    return () => clearInterval(timer);
  } catch {
    // Older Joplin versions can lack the toast API.
    void show(message).catch(() => {});
    return () => {};
  }
}

async function withProgress<T>(operation: Operation, run: () => Promise<T>): Promise<T> {
  const stop = await showProgress(operation);
  try {
    return await run();
  } finally {
    stop();
  }
}

async function runSelectionCommand(operation: Operation) {
  const copy = selectionCommands[operation];
  const windowId = await editorWindowId();
  const runningKey = `${windowId ?? ''}:${operation}`;
  if (running.has(runningKey)) {
    await show(copy.running);
    return;
  }

  running.add(runningKey);
  try {
    const selection = await readSelection(windowId);
    if (selection === 'noEditor') {
      await show(copy.noEditor);
      return;
    }
    if (selection === 'unsupported') {
      await show(markdownOnly);
      return;
    }
    if (selection === 'multiple') {
      await show('Select one passage at a time.');
      return;
    }
    if (!selection?.text.trim()) {
      await show(copy.empty);
      return;
    }

    const client = await apiClient();
    if (!client) return;
    if (operation === 'check') {
      const result = await withProgress(operation, () => client.detect(selection.text));
      await show(formatDetection(result));
      return;
    }

    const { mode, strength } = await joplin.settings.values(['mode', 'strength']);
    const { task, skippedWords } = await withProgress(operation, async () => {
      const submitted = await client.startHumanize(selection.text, mode as Mode, strength as Strength);
      return { task: await client.pollHumanize(submitted), skippedWords: submitted.skippedWords };
    });
    const output = rewriteOutput(task);
    const summary = formatHumanize(task, skippedWords);
    if (output !== undefined && !await applyRewrite(selection, output)) {
      await show(`${copied}\n\n${summary}`);
    } else {
      await show(summary);
    }
  } catch (error) {
    await showError(error);
  } finally {
    running.delete(runningKey);
  }
}

async function registerCommand(name: string, label: string, execute: () => Promise<void>) {
  const id = `${section}.${name}`;
  await joplin.commands.register({ name: id, label, execute });
  await joplin.views.menuItems.create(`${id}.tools`, id, MenuItemLocation.Tools);
  await joplin.views.menuItems.create(`${id}.editor`, id, MenuItemLocation.EditorContextMenu);
}

joplin.plugins.register({
  async onStart() {
    await joplin.settings.registerSection(section, { label: 'AI Checker Humanizer' });
    const setting = { type: SettingItemType.String, section, public: true };
    await joplin.settings.registerSettings({
      apiKey: {
        ...setting,
        label: 'API key',
        value: '',
        secure: true,
        description: `Create a key on your account page: ${ACCOUNT_URL}`,
      },
      mode: {
        ...setting,
        label: 'Rewrite mode',
        value: 'standard',
        isEnum: true,
        options: modeLabels,
        description: 'How the rewrite should sound: Standard, Academic, Casual or Concise.',
      },
      strength: {
        ...setting,
        label: 'Rewrite strength',
        value: 'medium',
        isEnum: true,
        options: strengths,
        description: 'Sets how much the wording changes when passages are rewritten one by one. For a full English rewrite checked by our detector, only Rewrite mode is used.',
      },
    });

    keyDialog = await dialogs().create('apiKey');
    await dialogs().setButtons(keyDialog, [
      { id: 'ok', title: 'Save key' },
      { id: 'testKey', title: 'Test key' },
      { id: 'getKey', title: 'Get a key' },
      { id: 'cancel', title: 'Cancel' },
    ]);
    await joplin.contentScripts.register(ContentScriptType.CodeMirrorPlugin, 'editorWindow', './editor-window.js');
    await registerCommand('check', selectionCommands.check.label, () => runSelectionCommand('check'));
    await registerCommand('humanize', selectionCommands.humanize.label, () => runSelectionCommand('humanize'));
    await registerCommand('balance', 'Show API credit balance', async () => {
      try {
        const client = await apiClient();
        if (client) await showBalance(client);
      } catch (error) {
        await showError(error);
      }
    });
  },
});
