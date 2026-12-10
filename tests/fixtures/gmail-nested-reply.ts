/**
 * A real Gmail-app reply, three quote levels deep, with names and addresses
 * replaced (exported 2026-11-27 from the thread where a Job Hunt reply showed
 * its quoted history as ">" lines). Both MIME alternatives, byte for byte
 * apart from the replaced names: the plain part wraps one attribution right
 * after "<", the HTML part nests one blockquote per level.
 */
export const NESTED_REPLY_FROM = 'Asha Rao <asha@example.org>';

export const NESTED_REPLY_TEXT = " New reply\n\nOn Fri, 27 Nov 2026 at 3:42\u202fAM, Asha Rao <\nalice@example.com> wrote:\n\n> Good hu test\n>\n> On Fri, 27 Nov 2026 at 3:41\u202fAM, Asha Rao <asha@example.org>\n> wrote:\n>\n>> Test reply upp\n>>\n>> On Fri, 27 Nov 2026 at 3:40\u202fAM, <alice@example.com> wrote:\n>>\n>>> This is a test email for a threaded reply through Job Hunt MCP.\n>>>\n>>\n";

export const NESTED_REPLY_HTML = "<div dir=\"auto\">\u00a0New reply</div><div><br><div class=\"gmail_quote gmail_quote_container\"><div dir=\"ltr\" class=\"gmail_attr\">On Fri, 27 Nov 2026 at 3:42\u202fAM, Asha Rao &lt;<a href=\"mailto:alice@example.com\">alice@example.com</a>&gt; wrote:<br></div><blockquote class=\"gmail_quote\" style=\"margin:0px 0px 0px 0.8ex;border-left-width:1px;border-left-style:solid;padding-left:1ex;border-left-color:rgb(204,204,204)\"><div dir=\"auto\">Good hu test</div><div><br><div class=\"gmail_quote\"><div dir=\"ltr\" class=\"gmail_attr\">On Fri, 27 Nov 2026 at 3:41\u202fAM, Asha Rao &lt;<a href=\"mailto:asha@example.org\" target=\"_blank\">asha@example.org</a>&gt; wrote:<br></div><blockquote class=\"gmail_quote\" style=\"margin:0px 0px 0px 0.8ex;border-left-width:1px;border-left-style:solid;padding-left:1ex;border-left-color:rgb(204,204,204)\"><div dir=\"auto\">Test reply upp</div><div><br><div class=\"gmail_quote\"><div dir=\"ltr\" class=\"gmail_attr\">On Fri, 27 Nov 2026 at 3:40\u202fAM, &lt;<a href=\"mailto:alice@example.com\" target=\"_blank\">alice@example.com</a>&gt; wrote:<br></div><blockquote class=\"gmail_quote\" style=\"margin:0px 0px 0px 0.8ex;border-left-width:1px;border-left-style:solid;padding-left:1ex;border-left-color:rgb(204,204,204)\"><div dir=\"ltr\"><div>This is a test email for a threaded reply through Job Hunt MCP.</div></div>\n</blockquote></div></div>\n</blockquote></div></div>\n</blockquote></div></div>\n";
