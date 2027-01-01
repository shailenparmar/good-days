// Parse an HTML string without side effects. Assigning innerHTML on an element
// of the live document runs handlers like <img onerror> even when the element is
// never attached. A document with no browsing context parses identically but
// never loads resources or runs scripts.
export function parseHtmlInert(html: string): HTMLDivElement {
  const div = document.implementation.createHTMLDocument('').createElement('div');
  div.innerHTML = html;
  return div;
}

// Convert HTML to plain text, preserving line breaks for word counting
export function htmlToText(html: string): string {
  try {
    // Replace <br> and closing block tags with newlines before extracting text
    const withLineBreaks = html
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/div>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<\/li>/gi, '\n')
      .replace(/<\/blockquote>/gi, '\n');
    const tempDiv = parseHtmlInert(withLineBreaks);
    return tempDiv.textContent || '';
  } catch {
    // If HTML parsing fails, return the raw string stripped of tags
    return html.replace(/<[^>]*>/g, '');
  }
}

// Real HTML tags as serialized by innerHTML (attributes always double-quoted).
// Deliberately narrow: entries are plain text now, so "<3 ... ->" or "a < b > c"
// must never be treated as a tag — a generic /<[^>]*>/ deletes everything between.
const LEGACY_TAG = /<\/?(?:div|br|p|span|b|i|u|s|a|em|strong|strike|del|ins|font|ul|ol|li|blockquote|pre|code|h[1-6]|hr|img|table|thead|tbody|tfoot|tr|td|th|sub|sup|small|big|mark|label|section|article|header|footer|main|nav|aside|center|cite|q|time|button|svg|path|meta|style)(?:\s+[\w:.-]+="[^"]*")*\s*\/?>/gi;

// Convert entries saved by the old contentEditable editor (HTML) to plain text,
// leaving plain-text entries that merely contain < and > untouched.
export function stripLegacyHtml(html: string): string {
  if (!html) return '';
  // Replace <br> and </div><div> with newlines, then strip remaining tags
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/div>\s*<div>/gi, '\n')
    .replace(LEGACY_TAG, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"');
}
