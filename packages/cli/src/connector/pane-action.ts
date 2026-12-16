// An action a browser window asks for on one pane of the workstation's Herdr:
// jump to it, press a canned key it is waiting on, or type a sanitized reply.
//
// Every action focuses the pane first: the keys or text that follow must land
// in the pane the user was looking at, not wherever Herdr happens to point.
// That focus is global — `pane.focus` moves every client attached to this
// Herdr, which is the price of the phone showing the right pane when it acts.
//
// Canned keys are fixed here (`enter`, `escape`, `ctrl+c`); `reply` sends
// sanitized literal text through `pane.send_text` and follows with `enter`
// unless `submit` is explicitly false.

import { type RelayPaneActionMessage, sanitizePaneReplyText } from 'herdr-remote-relay/protocol';
import { requestHerdr } from '../herdr-api.js';
import { createTranslator, detectLocale } from '../i18n/index.js';

const ACTION_KEYS: Record<
  Exclude<RelayPaneActionMessage['action'], 'focus' | 'reply'>,
  string[]
> = {
  approve: ['enter'],
  reject: ['escape'],
  interrupt: ['ctrl+c'],
};

/** Run one action on a pane of this workstation's Herdr. */
export async function runPaneAction({
  socketPath,
  paneId,
  action,
  text,
  submit = true,
  request = requestHerdr,
}: {
  socketPath: string;
  paneId: string;
  action: RelayPaneActionMessage['action'];
  text?: string;
  submit?: boolean;
  request?: typeof requestHerdr;
}): Promise<void> {
  if (action === 'reply') {
    const sanitized = sanitizePaneReplyText(text);
    if (sanitized === null) throw new Error('reply text is empty');
    await request(socketPath, 'pane.focus', { pane_id: paneId });
    await request(socketPath, 'pane.send_text', { pane_id: paneId, text: sanitized });
    if (submit !== false) {
      await request(socketPath, 'pane.send_keys', { pane_id: paneId, keys: ['enter'] });
    }
    return;
  }
  await request(socketPath, 'pane.focus', { pane_id: paneId });
  if (action === 'focus') return;
  await request(socketPath, 'pane.send_keys', { pane_id: paneId, keys: ACTION_KEYS[action] });
}

/** Run the action for a browser window, and tell that window when it could not. */
export async function runPaneActionFor(
  streamId: string | null,
  message: RelayPaneActionMessage,
  options: {
    socketPath: string;
    language?: string;
    send: (payload: unknown) => void;
    request?: typeof requestHerdr;
  },
): Promise<void> {
  const t = createTranslator(detectLocale({ preference: options.language }));
  try {
    await runPaneAction({
      socketPath: options.socketPath,
      paneId: message.paneId,
      action: message.action,
      text: message.text,
      submit: message.submit,
      ...(options.request ? { request: options.request } : {}),
    });
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    process.stderr.write(`herdr-remote host connector: pane action failed: ${text}\n`);
    options.send({
      type: 'error',
      clientId: streamId,
      code: 'pane_action_failed',
      message: t('agents.actionFailed', { error: text }),
    });
  }
}
