// One row per React key in the message list. A conversation row is keyed by its thread and a
// message row by its id (MessageList), and two rows sharing a key are worse than a duplicate on
// screen: once the list reorders, React keeps one of them and never removes the other's DOM, so
// that row stayed in the list through every mailbox opened after it, until a reload.

// SNOOZED_FOLDER in snoozeActions.js, which imports the store; the store imports this file.
const SNOOZED_FOLDER = 'Snoozed';

// Whether the list draws conversation rows, by MessageList's rule: the Snoozed view lists single
// messages, and a search groups them only with threaded search on.
export function isThreadedList({ threadedView, threadedSearch, selectedFolder }, { search = false } = {}) {
  return Boolean(threadedView) && selectedFolder !== SNOOZED_FOLDER && (!search || Boolean(threadedSearch));
}

export const listRowKey = (message, threaded) => (threaded && message.thread_id) || message.id;

// The rows with one per key, each where it was listed. Of a conversation listed twice the newest
// row stays: it is the conversation as it is now, the older one a copy an Undo put back or a
// refresh has since replaced. Returns the same array when nothing repeats.
export function uniqueListRows(rows, threaded) {
  const kept = new Map();
  for (const row of rows) {
    const key = listRowKey(row, threaded);
    const held = kept.get(key);
    if (!held || Date.parse(row.date) > Date.parse(held.date)) kept.set(key, row);
  }
  if (kept.size === rows.length) return rows;
  const out = [];
  for (const row of rows) {
    const key = listRowKey(row, threaded);
    if (kept.get(key) === row) { out.push(row); kept.delete(key); }
  }
  return out;
}

// The open message a refresh of the unread list left out (it was just read), put back so the
// reader keeps it: where its conversation is listed now (the newer of the two stays), else where
// the list's order puts it. Not on top: new mail arriving meanwhile has to stay first.
export function keepOpenRow(rows, open, threaded, compare) {
  const key = listRowKey(open, threaded);
  let at = rows.findIndex(m => listRowKey(m, threaded) === key);
  if (at < 0) at = rows.findIndex(m => compare(open, m) < 0);
  if (at < 0) at = rows.length;
  return uniqueListRows([...rows.slice(0, at), open, ...rows.slice(at)], threaded);
}
