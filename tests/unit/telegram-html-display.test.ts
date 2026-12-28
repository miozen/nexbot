import { describe, expect, it } from "vitest";
import {
  renderSafeTelegramHtml,
  stripTelegramHtmlToPlainText,
} from "../../src/shared/telegramHtml";

describe("Telegram HTML safe display & preview helpers", () => {
  it("renders Telegram formatting tags cleanly while stripping them for previews", () => {
    const raw =
      "📋 <b>NexSub 每日待办摘要 (2026-12-28)</b>\n• 续费待办：<code>HBO Max</code> · 24.00 CNY";

    expect(renderSafeTelegramHtml(raw)).toBe(
      "📋 <b>NexSub 每日待办摘要 (2026-12-28)</b>\n• 续费待办：<code>HBO Max</code> · 24.00 CNY",
    );
    expect(stripTelegramHtmlToPlainText(raw)).toBe(
      "📋 NexSub 每日待办摘要 (2026-12-28)\n• 续费待办：HBO Max · 24.00 CNY",
    );
  });

  it("preserves plain text comparisons like <3级 and decodes Telegram HTML entities safely", () => {
    expect(renderSafeTelegramHtml("风力 <3级（微风），无降水")).toBe(
      "风力 &lt;3级（微风），无降水",
    );
    expect(stripTelegramHtmlToPlainText("风力 <3级（微风），无降水")).toBe(
      "风力 <3级（微风），无降水",
    );
    expect(renderSafeTelegramHtml("附件 &lt;1&gt; &amp; 2")).toBe(
      "附件 &lt;1&gt; &amp; 2",
    );
    expect(stripTelegramHtmlToPlainText("附件 &lt;1&gt; &amp; 2")).toBe(
      "附件 <1> & 2",
    );
  });

  it("renders safe http(s) links and neutralizes XSS payloads and unclosed tags", () => {
    expect(
      renderSafeTelegramHtml('<a href="https://example.com/a?x=1&amp;y=2">查看</a>'),
    ).toBe(
      '<a href="https://example.com/a?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">查看</a>',
    );

    const xss =
      '<script>alert(1)</script><img src=x onerror=alert(1)><a href="javascript:alert(1)">bad</a><b onclick="x()">hi</b>';
    const rendered = renderSafeTelegramHtml(xss);
    expect(rendered).not.toContain("<script");
    expect(rendered).not.toContain("<img");
    expect(rendered).not.toContain("<a ");
    expect(rendered).not.toContain("<b ");
    expect(rendered).toContain("&lt;script&gt;");
    expect(rendered).toContain("&lt;a href=&quot;javascript:alert(1)&quot;&gt;");

    // Unclosed tag is auto-closed
    expect(renderSafeTelegramHtml("<b>未闭合标题")).toBe("<b>未闭合标题</b>");
  });
});
