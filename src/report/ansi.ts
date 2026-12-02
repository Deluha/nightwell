const STYLES = { bold: 1, dim: 2, red: 31, yellow: 33, green: 32, cyan: 36 } as const;

export type Style = keyof typeof STYLES;

/** Wraps text in one SGR sequence when colour is on; the text itself is never changed. */
export function paint(text: string, style: Style, enabled: boolean): string {
  return enabled ? `\u001b[${STYLES[style]}m${text}\u001b[0m` : text;
}

// eslint-disable-next-line no-control-regex -- the escape character is what an SGR sequence starts with
const SGR = /\u001b\[[0-9;]*m/g;

/** The length of text as a terminal shows it: SGR sequences take no room. */
export function visibleLength(text: string): number {
  return text.replace(SGR, "").length;
}
