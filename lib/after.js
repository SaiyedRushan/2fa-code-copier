// The "When you press Copy or Paste" options: mark the code email as read, move it to Trash.
// Words for them live here so the card, the popup and the notifications all say the same thing.
// Every function takes { markRead, trash }: the settings, or what was done to one email.

export const changesEmail = (s) => !!(s?.markRead || s?.trash);

// "marks this email as read and moves it to Trash", for "Copy also ..." lines. null when nothing.
export function afterCopyText(s) {
  if (s?.markRead && s?.trash) return 'marks this email as read and moves it to Trash';
  if (s?.markRead) return 'marks this email as read';
  if (s?.trash) return 'moves this email to Trash';
  return null;
}

// "mark emails as read and move them to Trash", for "Needs your permission to ...".
export function changeWords(s) {
  if (s?.markRead && s?.trash) return 'mark emails as read and move them to Trash';
  if (s?.markRead) return 'mark emails as read';
  if (s?.trash) return 'move emails to Trash';
  return '';
}

// "marked as read and moved to Trash". joiner "or" reads better after "not".
export function pastWords(s, joiner = 'and') {
  if (s?.markRead && s?.trash) return `marked as read ${joiner} moved to Trash`;
  if (s?.markRead) return 'marked as read';
  if (s?.trash) return 'moved to Trash';
  return '';
}
