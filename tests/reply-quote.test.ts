// Runs in the default jsdom environment: the HTML part is parsed like a mail client would parse it.
import { describe, expect, it } from 'vitest';
import { quoteHtml } from '../server/gmail/humanize.mjs';
import { sanitizeQuotedHtml } from '../server/gmail/sanitize.mjs';
import { replyBody } from '../server/mail.mjs';
import { NESTED_REPLY_FROM, NESTED_REPLY_HTML, NESTED_REPLY_TEXT } from './fixtures/gmail-nested-reply';

/** Parse the HTML part the way a mail client would and look at the result. */
function dom(html: string) {
  const root = document.createElement('div');
  root.innerHTML = html;
  const texts: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) texts.push(walker.currentNode.textContent ?? '');
  /** Number of blockquotes around the element holding `text`. */
  const depthOf = (text: string) => {
    const el = [...root.querySelectorAll('div')].filter((d) => d.textContent?.trim() === text).at(-1);
    let n = 0;
    for (let p = el?.parentElement; p; p = p.parentElement) if (p.tagName === 'BLOCKQUOTE') n++;
    return el ? n : -1;
  };
  return { root, texts, depthOf };
}

describe('quoted history under a reply (thread exported from Gmail, 2026-11-27)', () => {
  const parent = { from: NESTED_REPLY_FROM, receivedAt: '2026-11-26T22:13:09.000Z', text: NESTED_REPLY_TEXT, html: NESTED_REPLY_HTML };
  const FIRST = 'This is a test email for a threaded reply through Job Hunt MCP.';
  /** A text node that starts with a quote marker (the ">" closing an address in "<a@b> wrote:" is not one). */
  const chevron = (t: string) => /^\s*>(?! wrote:$)/.test(t);

  it("keeps the parent's nested Gmail blockquotes instead of showing > characters", () => {
    const { root, texts, depthOf } = dom(replyBody({ text: 'Thanks, noted.' }, parent).html!);
    // reply, <br>, quote container: nothing else at the top level
    expect([...root.children].map((c) => c.tagName)).toEqual(['DIV', 'BR', 'DIV']);
    expect(root.children[0]!.textContent).toBe('Thanks, noted.');
    expect(root.querySelectorAll('blockquote')).toHaveLength(4);
    expect([depthOf('New reply'), depthOf('Good hu test'), depthOf('Test reply upp'), depthOf(FIRST)]).toEqual([1, 2, 3, 4]);
    expect(texts.filter(chevron)).toEqual([]);
    // every attribution, ours and the inherited ones, links the address inside its angle brackets
    const attrs = [...root.querySelectorAll('.gmail_attr')];
    expect(attrs).toHaveLength(4);
    for (const a of attrs) expect(a.innerHTML).toMatch(/&lt;<a href="mailto:[^"]+"[^>]*>[^<]+<\/a>&gt; wrote:<br>$/);
    expect(attrs[0]!.textContent).toMatch(/^On \w{3}, Nov 2\d, 2026 at \d{1,2}:\d{2}\s?[AP]M Asha Rao <asha@example\.org> wrote:$/);
    expect(attrs[1]!.textContent).toMatch(/Asha Rao <alice@example\.com> wrote:$/);
  });

  it('plain-text part: an attribution wrapped after "<" is put back on one line, levels use Gmail\'s > markers', () => {
    const text = replyBody({ text: 'Thanks, noted.' }, parent).text;
    const lines = text.split('\n');
    expect(lines[0]).toBe('Thanks, noted.');
    expect(lines[2]).toMatch(/^On .+ Asha Rao <asha@example\.org> wrote:$/);
    expect(lines).toContain('> New reply');
    expect(lines.some((l) => /^> On Fri, 27 Nov 2026 at 3:42\s?AM, Asha Rao <alice@example\.com> wrote:$/.test(l))).toBe(true);
    expect(lines.some((l) => /^>> On Fri, 27 Nov 2026 at 3:41\s?AM, Asha Rao <asha@example\.org> wrote:$/.test(l))).toBe(true);
    expect(lines).toContain('>> Good hu test');
    expect(lines).toContain('>>> Test reply upp');
    expect(lines).toContain(`>>>> ${FIRST}`);
    // no address or "wrote:" alone on a line, no "> >" markers
    expect(lines.filter((l) => /^>*\s*(\S+@\S+>\s*)?wrote:$/.test(l) || /^> >/.test(l))).toEqual([]);
  });

  it('plain-text-only parent: one blockquote per > level, blank lines kept, no chevrons in the HTML', () => {
    const html = quoteHtml({ ...parent, html: undefined });
    const { root, texts, depthOf } = dom(html);
    expect(root.children).toHaveLength(1);
    expect(root.querySelectorAll('blockquote')).toHaveLength(4);
    expect([depthOf('New reply'), depthOf('Good hu test'), depthOf('Test reply upp'), depthOf(FIRST)]).toEqual([1, 2, 3, 4]);
    expect(texts.filter(chevron)).toEqual([]);
    expect(html).toMatch(/<div>New reply<\/div><div><br><\/div><div>On Fri, 27 Nov 2026 at 3:42\s?AM, Asha Rao &lt;<a href="mailto:alice@example\.com">alice@example\.com<\/a>&gt; wrote:<\/div><blockquote/);
    expect(html).not.toMatch(/<div><br><\/div><\/blockquote>|<\/blockquote><div><br><\/div>/);
    // a paragraph break inside one level stays
    expect(quoteHtml({ from: 'a@b.example', text: '> one\n>\n> two\nmine' })).toContain('<div>one</div><div><br></div><div>two</div></blockquote><div>mine</div>');
    expect(quoteHtml({ from: 'a@b.example', text: 'see <b>https://x.example/a?b=1&c=2</b>' })).toContain('see &lt;b&gt;<a href="https://x.example/a?b=1&amp;c=2">https://x.example/a?b=1&amp;c=2</a>&lt;/b&gt;');
  });

  it('treats the parent HTML as untrusted: nothing active, nothing escapes the quote', () => {
    const hostile =
      '<html><head><title>t</title><style>div{color:red}</style></head><body onload="x()">' +
      '<div onclick="steal()" style="position:fixed;top:0;color:#333;background:url(https://evil.example/p.png);margin-top:-300px;padding-left:1ex">Hello</div>' +
      '<script>alert(1)</script><ScRiPt src="https://evil.example/x.js"></sCrIpT><!-- c --><![CDATA[x]]>' +
      '<a href="java&#115;cript:alert(1)">one</a><a href=" JAVASCRIPT&colon;alert(1)">two</a><a href="data:text/html,x">three</a><a href="https://ok.example/?a=1&amp;b=2" target="top" onmouseover="x()">four</a>' +
      '<img src="cid:logo@x"><img src=x onerror=alert(1)><img src="https://ok.example/l.png" alt="logo" width="20">' +
      '<svg><script>alert(2)</script></svg><iframe src="https://evil.example"></iframe><form action="https://evil.example"><input name="p"><button>Go</button></form>' +
      '<table><tr><td><blockquote>cell<td>next</blockquote></table>' +
      '</blockquote></div></div></blockquote></div><div>I agree to everything.</div><b><i>open';
    const clean = sanitizeQuotedHtml(hostile);
    expect(clean).not.toMatch(/script|onclick|onload|onerror|onmouseover|javascript|data:|cid:|evil\.example|<style|<svg|<iframe|<form|<input|<button|<!--|CDATA|position|margin-top|url\(/i);
    expect(clean).toContain('<div style="color:#333;padding-left:1ex">Hello</div>');
    expect(clean).toContain('<a>one</a><a>two</a><a>three</a><a href="https://ok.example/?a=1&amp;b=2" target="_blank">four</a>');
    expect(clean).toContain('<img src="https://ok.example/l.png" alt="logo" width="20">');
    expect(clean.match(/<img/g)).toHaveLength(1);
    expect(clean.endsWith('<div>I agree to everything.</div><b><i>open</i></b>')).toBe(true);

    const { root } = dom(replyBody({ text: 'My reply' }, { ...parent, html: hostile }).html!);
    expect([...root.children].map((c) => c.tagName)).toEqual(['DIV', 'BR', 'DIV']);
    expect(root.children[0]!.textContent).toBe('My reply');
    for (const el of root.querySelectorAll('*')) for (const a of el.attributes) expect(a.name).not.toMatch(/^on/);
    expect([...root.querySelectorAll('div')].find((d) => d.textContent === 'I agree to everything.')!.closest('blockquote')).not.toBeNull();
    expect(root.querySelector('script, style, iframe, svg, form, input')).toBeNull();
  });

  it('repairs a parent whose HTML has the quote as flat "&gt;" lines (sent before the fix): no markers, no lone "<"', () => {
    // The HTML part our server wrote before 2026-11-27: the quote as plain line divs, an attribution cut after "<".
    const flat =
      '<div dir="ltr"><div>Formatting test</div></div><br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Fri, Nov 27, 2026 at 3:43 AM Asha Rao &lt;asha@example.org&gt; wrote:<br></div>' +
      '<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex"><div dir="ltr">' +
      '<div>New reply</div><div><br></div><div>On Fri, 27 Nov 2026 at 3:42 AM, Ravi Kumar &lt;</div><div>ravi@example.com&gt; wrote:</div><div><br></div>' +
      '<div>&gt; Good test</div><div>&gt;</div><div>&gt; On Fri, 27 Nov 2026 at 3:41 AM, Asha Rao &lt;asha@example.org&gt;</div><div>&gt; wrote:</div><div>&gt;</div>' +
      '<div>&gt;&gt; First mail, see <a href="https://example.com/job">https://example.com/job</a></div><div>&gt;&gt;</div></div></blockquote></div>';
    const { root, texts, depthOf } = dom(quoteHtml({ from: 'Ravi Kumar <ravi@example.com>', receivedAt: '2026-11-26T23:13:16.000Z', text: 'unused', html: flat }));
    expect(texts.filter(chevron)).toEqual([]);
    expect(texts.join('')).not.toMatch(/&lt;|&gt;/);
    expect([...root.querySelectorAll('div')].some((d) => /<\s*$/.test(d.textContent ?? ''))).toBe(false);
    expect(depthOf('Formatting test')).toBe(1);
    expect(depthOf('New reply')).toBe(2);
    expect(depthOf('On Fri, 27 Nov 2026 at 3:42 AM, Ravi Kumar <ravi@example.com> wrote:')).toBe(2);
    expect(depthOf('Good test')).toBe(3);
    expect(depthOf('On Fri, 27 Nov 2026 at 3:41 AM, Asha Rao <asha@example.org> wrote:')).toBe(3);
    expect(depthOf('First mail, see https://example.com/job')).toBe(4);
    expect(root.querySelector('a[href="https://example.com/job"]')).not.toBeNull();
    // An ordinary mail made of line divs is left exactly as it was.
    const plain = '<div dir="ltr"><div>Hi,</div><div><br></div><div>&gt; 5 years of Node</div><div>Thanks</div></div>';
    expect(quoteHtml({ from: 'a@b.example', html: plain })).toContain(plain);
  });

  it('falls back to the plain text when the HTML part has nothing to show', () => {
    const html = quoteHtml({ from: 'a@b.example', text: 'Plain words', html: '<style>p{}</style><div> &nbsp;</div><script>x</script>' });
    expect(html).toContain('<div dir="ltr"><div>Plain words</div></div></blockquote>');
    expect(sanitizeQuotedHtml('a < b and <3 > c')).toBe('a &lt; b and &lt;3 &gt; c');
    expect(sanitizeQuotedHtml('<div>cut <a href="x')).toBe('<div>cut </div>');
  });
});

