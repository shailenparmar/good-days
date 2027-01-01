import { describe, it, expect } from 'vitest';
import { stripLegacyHtml } from './html';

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
