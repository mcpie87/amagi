import { errMsg, type Notifier, type Question, type Store, type Tracker } from '@amagi/core'

/**
 * Best effort: a notifier (e.g. a missing notify-send) must never break the
 * ask request. Desktop failures are recorded separately when their dashboard
 * alert is enabled; other failures remain best effort.
 */
export async function notifyChannels(
  notifiers: Notifier[],
  store: Store,
  title: string,
  body: string,
  desktopFailureAlerts = false,
): Promise<void> {
  for (const notifier of notifiers) {
    try {
      await notifier.notify(title, body)
    } catch (err) {
      const detail = errMsg(err)
      console.warn(`notify ${notifier.kind}: ${detail}`)
      if (notifier.kind === 'libnotify' && desktopFailureAlerts) {
        store.append(null, { type: 'notify.failed', channel: notifier.kind, title, detail })
        continue
      }
    }
    store.append(null, { type: 'notify.sent', channel: notifier.kind, title })
  }
}

/**
 * A gate is a courtesy, not a prerequisite: if the tracker cannot open one the
 * question still lands in the store and the notifiers still fire, so the agent
 * is never stranded by a tracker hiccup.
 */
export async function openQuestionGate(
  tracker: Tracker | undefined,
  taskId: string,
  question: Question,
): Promise<string | null> {
  if (tracker === undefined) return null
  try {
    return (await tracker.openGate(taskId, question)).id
  } catch (err) {
    console.warn(`openGate ${taskId}: ${errMsg(err)}`)
    return null
  }
}

export async function resolveQuestionGate(
  tracker: Tracker | undefined,
  gateRef: string | null,
): Promise<void> {
  if (tracker === undefined || gateRef === null) return
  try {
    await tracker.resolveGate({ id: gateRef, advisory: false })
  } catch (err) {
    console.warn(`resolveGate ${gateRef}: ${errMsg(err)}`)
  }
}
