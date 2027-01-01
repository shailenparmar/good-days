import { describe, it, expect } from 'vitest';
import { htmlToText, parseHtmlInert, stripLegacyHtml } from './html';

describe('stripLegacyHtml', () => {
  it.each([
    'love u <3 long paragraph\nabout my day -> bed',
    '<hello this is my day',
    'x < y and y > z',
    'a<b and c>d',
    '<sigh> ok',
    '<<< >>>',
  ])('leaves plain text untouched: %s', (text) => {
    expect(stripLegacyHtml(text)).toBe(text);
  });

  it('still converts legacy contentEditable HTML', () => {
    expect(stripLegacyHtml('one<div>two</div><div><br></div>')).toBe('onetwo\n\n');
    expect(stripLegacyHtml('a<br>b<br/>c')).toBe('a\nb\nc');
    expect(stripLegacyHtml('<span style="color: red;" class="x">hi</span>&nbsp;&amp; <b>bye</b>')).toBe('hi & bye');
    expect(stripLegacyHtml('i &lt;3 u')).toBe('i <3 u');
  });
});

describe('parseHtmlInert', () => {
  it('parses outside the live document, so handlers and loads never fire', () => {
    const div = parseHtmlInert('<img src=x onerror="alert(1)">hi');
    expect(div.ownerDocument).not.toBe(document);
    expect(div.ownerDocument.defaultView).toBeNull();
    expect(div.textContent).toBe('hi');
  });

  it('htmlToText keeps whitespace and line breaks', () => {
    expect(htmlToText('  a<br>b<div>c</div>\n d ')).toBe('  a\nbc\n\n d ');
  });
});
