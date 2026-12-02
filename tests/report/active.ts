// An oracle for the characters a terminal acts on that shares nothing with src/: one Unicode
// General_Category test per category, applied to one code point at a time.
const CATEGORY_TESTS: readonly RegExp[] = [
  /^\p{General_Category=Control}$/u,
  /^\p{General_Category=Format}$/u,
  /^\p{General_Category=Line_Separator}$/u,
  /^\p{General_Category=Paragraph_Separator}$/u,
  /^\p{General_Category=Surrogate}$/u,
];

export function isActiveCodePoint(character: string): boolean {
  return CATEGORY_TESTS.some((test) => test.test(character));
}

/** True when the text holds a character a terminal acts on; the line feed is skipped on request. */
export function hasActive(text: string, options: { lineFeedAllowed?: boolean } = {}): boolean {
  for (const character of text) {
    if (options.lineFeedAllowed === true && character === "\n") continue;
    if (isActiveCodePoint(character)) return true;
  }
  return false;
}
