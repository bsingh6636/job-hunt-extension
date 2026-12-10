// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { humanizeHtml, humanizeText, quoteText, textToHtml } from '../server/gmail/humanize.mjs';
import { mailBody, replyBody } from '../server/mail.mjs';

describe('humanizeText', () => {
  it('removes em and en dashes the way a person would write', () => {
    expect(humanizeText('I am excited — the role fits my Node.js work.')).toBe('I am excited, the role fits my Node.js work.');
    expect(humanizeText('Backend work—APIs and queues—is what I do.')).toBe('Backend work, APIs and queues, is what I do.');
    expect(humanizeText('I have 2–5 years, and 3 — 4 projects.')).toBe('I have 2-5 years, and 3-4 projects.');
    expect(humanizeText('Node.js – React – AWS')).toBe('Node.js, React, AWS');
    expect(humanizeText('Thanks -- talk soon')).toBe('Thanks, talk soon');
    expect(humanizeText('Best,\nAyush —')).toBe('Best,\nAyush');
    expect(humanizeText('Regards\n-- \nAyush')).toBe('Regards\n--\nAyush');
    expect(humanizeText('end-to-end, full-time')).toBe('end-to-end, full-time');
  });

  it('strips markdown and keeps lists readable', () => {
    expect(humanizeText('**Experience:** 3 years with *Node.js* and `Postgres`.')).toBe('Experience: 3 years with Node.js and Postgres.');
    expect(humanizeText('## Summary\n* APIs\n* Queues\n• AWS')).toBe('Summary\n- APIs\n- Queues\n- AWS');
    expect(humanizeText('My [portfolio](https://me.dev) and [https://x.dev](https://x.dev)')).toBe('My portfolio (https://me.dev) and https://x.dev');
    expect(humanizeText('2 * 3 = 6 and file_name_here')).toBe('2 * 3 = 6 and file_name_here');
  });

  it('fixes characters that break copy and paste', () => {
    expect(humanizeText('It’s “great”…')).toBe('It\'s "great"...');
    expect(humanizeText('a b​c﻿')).toBe('a bc');
    expect(humanizeText('Hi Priya,\\n\\nThanks for your time.\\n\\nBest,\\nAyush')).toBe('Hi Priya,\n\nThanks for your time.\n\nBest,\nAyush');
    expect(humanizeText('line\r\nnext   \n\n\n\nlast')).toBe('line\nnext\n\nlast');
  });

  it('joins paragraphs an agent hard-wrapped, but not short lines or lists', () => {
    const wrapped = 'I came across the backend role at Acme and I think my experience with\nNode.js services, Postgres and queues on AWS matches what the team is\nlooking for right now.';
    expect(humanizeText(wrapped)).toBe('I came across the backend role at Acme and I think my experience with Node.js services, Postgres and queues on AWS matches what the team is looking for right now.');
    expect(humanizeText('Best regards,\nAyush Agrawal\n+91 98765 43210')).toBe('Best regards,\nAyush Agrawal\n+91 98765 43210');
    const list = 'Here is what I worked on in the last two years at my current company:\n- Payment APIs serving a few million requests every day across regions\n- Queue workers';
    expect(humanizeText(list)).toBe(list);
  });

  it('cleans dashes and quotes in HTML too', () => {
    expect(humanizeHtml('<p>Great role — thanks</p>')).toBe('<p>Great role, thanks</p>');
  });
});

describe('mail bodies', () => {
  it('always sends a plain-text and an HTML part, like Gmail', () => {
    const b = mailBody({ text: 'Hi,\n\nSee https://me.dev/cv.\n\nThanks' });
    expect(b.text).toBe('Hi,\n\nSee https://me.dev/cv.\n\nThanks');
    expect(b.html).toBe('<div dir="ltr"><div>Hi,</div><div><br></div><div>See <a href="https://me.dev/cv">https://me.dev/cv</a>.</div><div><br></div><div>Thanks</div></div>');
    expect(mailBody({ html: '<p>Hello <b>there</b></p>' }).text).toBe('Hello there');
    expect(mailBody({ text: 'Keep — this', exact: true }).text).toBe('Keep — this');
    expect(textToHtml('<script>')).toBe('<div dir="ltr"><div>&lt;script&gt;</div></div>');
  });

  it('quotes the original under a reply, as Gmail does', () => {
    const orig = { from: 'Priya <priya@acme.example>', receivedAt: '2026-11-27T04:45:00.000Z', text: 'Can you share your notice period?\n\nThanks,\nPriya' };
    const b = replyBody({ text: 'Hi Priya,\n\nIt is 30 days — I can join by January.\n\nBest,\nAyush' }, orig);
    const [mine, quoted] = b.text.split('\n\nOn ');
    expect(mine).toBe('Hi Priya,\n\nIt is 30 days, I can join by January.\n\nBest,\nAyush');
    expect(`On ${quoted}`).toMatch(/^On \w{3}, \w{3} \d{1,2}, 2026 at \d{1,2}:\d{2}\s?[AP]M Priya <priya@acme.example> wrote:\n> Can you share your notice period\?\n>\n> Thanks,\n> Priya$/);
    expect(b.html).toContain('<div class="gmail_quote gmail_quote_container">');
    expect(b.html).toContain('<blockquote class="gmail_quote"');
    expect(b.html).toContain('Priya &lt;<a href="mailto:priya@acme.example">priya@acme.example</a>&gt; wrote:');
    expect(quoteText({ from: 'hr@acme.example', receivedAt: '2026-01-01T00:00:00Z', text: 'Hi' })).toMatch(/M <hr@acme\.example> wrote:\n> Hi$/);
    expect(quoteText({ from: '"Rao, Asha" <asha@example.org>', receivedAt: '2026-01-01T00:00:00Z', text: 'Hi' })).toMatch(/M Rao, Asha <asha@example\.org> wrote:/);
    expect(replyBody({ text: 'Hi', quote: false }, orig).text).toBe('Hi');
    expect(quoteText({ from: 'a@b.c', receivedAt: '2026-01-01T00:00:00Z', text: '' })).toMatch(/wrote:\n>$/);
  });
});
