import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_URL, PRICING_URL } from '../src/api-client';
import type { Request } from '../src/api-client';

const { joplin, registered, send } = vi.hoisted(() => {
  const registered = new Map<string, () => Promise<void>>();
  const joplin = {
    plugins: { register: vi.fn<(plugin: { onStart(): Promise<void> }) => void>() },
    settings: {
      registerSection: vi.fn(),
      registerSettings: vi.fn(),
      value: vi.fn(async () => 'ach_live_test'),
      values: vi.fn(async () => ({ mode: 'standard', strength: 'medium' })),
    },
    views: {
      dialogs: { create: vi.fn(), setButtons: vi.fn(), setHtml: vi.fn(), open: vi.fn(), showToast: vi.fn(), showMessageBox: vi.fn() },
      menuItems: { create: vi.fn() },
    },
    commands: {
      register: vi.fn(({ name, execute }: { name: string; execute(): Promise<void> }) => registered.set(name, execute)),
      execute: vi.fn<(command: string, arg?: unknown) => Promise<unknown>>(),
    },
    workspace: { selectedNoteIds: vi.fn(async () => ['note-id']) },
    contentScripts: { register: vi.fn() },
    clipboard: { writeText: vi.fn() },
  };
  return { joplin, registered, send: vi.fn() };
});

vi.mock('api', () => ({ default: joplin }));
vi.mock('api/types', () => import('../api/types'));
vi.mock('../src/https-transport', () => ({ httpsTransport: send }));

import '../src/index';

const copied = "We couldn't replace the selection, so the rewrite is on your clipboard.";

describe('Joplin commands', () => {
  let text: string;
  let windowId: string;

  beforeAll(async () => {
    await joplin.plugins.register.mock.calls[0][0].onStart();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    text = 'Original selection';
    windowId = 'editor-window';
    joplin.commands.execute.mockImplementation(async (command, arg) => {
      if (command === 'openItem') return;
      if (command === 'selectedText') return text;
      if (command === 'replaceSelection') return true;
      if (command === 'editor.execCommand') {
        if ((arg as { name: string }).name === 'listSelections') {
          return [{ anchor: { line: 0, ch: 0 }, head: { line: 0, ch: 18 } }];
        }
        return windowId;
      }
      throw new Error(`Unexpected Joplin command: ${command}`);
    });
  });

  function finishRewrite(duringRequest?: () => void, output = 'Rewritten selection', creditsCharged = 80) {
    send.mockImplementationOnce(async (request: Request) => {
      expect(request.method).toBe('POST');
      duringRequest?.();
      return {
        status: 202,
        body: JSON.stringify({ taskId: 'task-id', status: 'completed', output, creditsCharged }),
      };
    });
  }

  async function humanizeSelection() {
    await registered.get('aiCheckerHumanizer.humanize')!();
  }

  it.each(['check', 'humanize'] as const)('prompts to open a note before trying to %s a selection', async operation => {
    joplin.workspace.selectedNoteIds.mockResolvedValueOnce([]);
    await registered.get(`aiCheckerHumanizer.${operation}`)!();

    expect(joplin.views.dialogs.showMessageBox).toHaveBeenCalledWith(`Open a note and select the text you want to ${operation}.`);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([0, 1])('offers to buy credits on a zero balance and handles choice %i', async choice => {
    send.mockResolvedValueOnce({ status: 200, body: '{"creditsRemaining":0}' });
    joplin.views.dialogs.showMessageBox.mockResolvedValueOnce(choice);
    await registered.get('aiCheckerHumanizer.balance')!();

    expect(joplin.views.dialogs.showMessageBox).toHaveBeenCalledWith(
      `You have 0 API credits.\n\nOpen the pricing page in your browser to buy API credits?\n${PRICING_URL}`,
    );
    if (choice === 0) {
      expect(joplin.commands.execute).toHaveBeenCalledWith('openItem', PRICING_URL);
    } else {
      expect(joplin.commands.execute).not.toHaveBeenCalled();
    }
  });

  it.each([0, 1])('offers to open the account page to create a key and handles choice %i', async choice => {
    joplin.settings.value.mockResolvedValueOnce('');
    joplin.views.dialogs.open.mockResolvedValueOnce({ id: 'getKey' });
    joplin.views.dialogs.showMessageBox.mockResolvedValueOnce(choice);
    await humanizeSelection();

    expect(joplin.views.dialogs.showMessageBox).toHaveBeenCalledWith(
      `Open your account page in your browser to create an API key?\n${ACCOUNT_URL}`,
    );
    if (choice === 0) {
      expect(joplin.commands.execute).toHaveBeenCalledWith('openItem', ACCOUNT_URL);
    } else {
      expect(joplin.commands.execute).not.toHaveBeenCalledWith('openItem', expect.anything());
    }
  });

  it.each(['selection', 'window'] as const)('copies the rewrite when the %s changes', async target => {
    finishRewrite(() => {
      if (target === 'selection') text = 'Changed selection';
      else windowId = 'another-window';
    });
    await humanizeSelection();

    expect(joplin.commands.execute).not.toHaveBeenCalledWith('replaceSelection', expect.anything());
    expect(joplin.clipboard.writeText).toHaveBeenCalledWith('Rewritten selection');
    expect(joplin.views.dialogs.showMessageBox).toHaveBeenCalledWith(`${copied}\n\nHumanized. 80 credits used.`);
  });

  it.each(['returns false', 'throws'] as const)('copies the rewrite when replaceSelection %s', async failure => {
    const execute = joplin.commands.execute.getMockImplementation()!;
    joplin.commands.execute.mockImplementation(async (command, arg) => {
      if (command !== 'replaceSelection') return execute(command, arg);
      if (failure === 'throws') throw new Error('Editor closed');
      return false;
    });
    finishRewrite();
    await humanizeSelection();

    expect(joplin.commands.execute).toHaveBeenCalledWith('replaceSelection', 'Rewritten selection');
    expect(joplin.clipboard.writeText).toHaveBeenCalledWith('Rewritten selection');
    expect(joplin.views.dialogs.showMessageBox).toHaveBeenCalledWith(`${copied}\n\nHumanized. 80 credits used.`);
  });

  it('replaces an unchanged selection once and shows the updated progress message', async () => {
    finishRewrite();
    await humanizeSelection();

    expect(joplin.commands.execute.mock.calls.filter(([command]) => command === 'replaceSelection'))
      .toEqual([['replaceSelection', 'Rewritten selection']]);
    expect(joplin.clipboard.writeText).not.toHaveBeenCalled();
    expect(joplin.views.dialogs.showToast).toHaveBeenCalledWith({
      message: 'Humanizing… this can take a few minutes.', duration: 8_000,
    });
  });

  it('keeps an empty rewrite out of the editor and clipboard', async () => {
    finishRewrite(undefined, ' \n ', 0);
    await humanizeSelection();

    expect(joplin.commands.execute).not.toHaveBeenCalledWith('replaceSelection', expect.anything());
    expect(joplin.clipboard.writeText).not.toHaveBeenCalled();
    expect(joplin.views.dialogs.showMessageBox).toHaveBeenCalledWith(
      "The rewrite came back empty, so your text wasn't changed. No credits were used. Try again.",
    );
  });
});
