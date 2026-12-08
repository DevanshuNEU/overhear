// The title a link preview shows for a report.

/** A sentence cut to about 70 characters at a word boundary, with an ellipsis when it was cut. */
export function previewTitle(text: string, max = 70): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max + 1);
  const space = cut.lastIndexOf(" ");
  return `${cut.slice(0, space > 0 ? space : max).replace(/[\s.,;:]+$/, "")}…`;
}

