const ALLOWED_SIMPLE_TAGS = new Set([
  "b",
  "strong",
  "i",
  "em",
  "u",
  "ins",
  "s",
  "strike",
  "del",
  "code",
  "pre",
  "blockquote",
]);

function escapeHtmlText(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function decodeCommonEntities(input: string): string {
  return input
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function isSafeHttpUrl(rawUrl: string): boolean {
  const decoded = decodeCommonEntities(rawUrl).trim();
  return /^https?:\/\/[^\s<>"]+$/i.test(decoded);
}

/**
 * Strip allowlisted Telegram HTML formatting tags for plain-text previews
 * while preserving ordinary `<` characters such as `<3级`.
 */
export function stripTelegramHtmlToPlainText(input: string): string {
  if (!input) return "";
  const stripped = input
    .replace(
      /<\/?(?:b|strong|i|em|u|ins|s|strike|del|code|pre|blockquote|tg-spoiler)(?:\s[^>]*)?>/gi,
      "",
    )
    .replace(/<\/?a(?:\s+[^>]*)?>/gi, "");
  return decodeCommonEntities(stripped);
}

/**
 * Safely render Telegram-style HTML subset into balanced, XSS-safe HTML for Web UI.
 * - Allowlisted tags only: b, strong, i, em, u, ins, s, strike, del, code, pre, blockquote, and http(s) <a>.
 * - Any other `<...>` (including `<script>`, `<img>`, `javascript:` links, or plain text like `<3级`)
 *   is escaped as literal text.
 * - Unclosed tags are automatically closed so layout can never be broken.
 */
export function renderSafeTelegramHtml(input: string): string {
  if (!input) return "";

  const out: string[] = [];
  const openStack: string[] = [];
  let cursor = 0;

  const pushPlainText = (segment: string) => {
    if (!segment) return;
    out.push(escapeHtmlText(decodeCommonEntities(segment)));
  };

  while (cursor < input.length) {
    const lt = input.indexOf("<", cursor);
    if (lt === -1) {
      pushPlainText(input.slice(cursor));
      break;
    }

    if (lt > cursor) {
      pushPlainText(input.slice(cursor, lt));
    }

    const gt = input.indexOf(">", lt + 1);
    if (gt === -1) {
      pushPlainText(input.slice(lt));
      break;
    }

    const rawTag = input.slice(lt, gt + 1);

    // 1. Closing tag
    const closeMatch = /^<\/([a-zA-Z]+)\s*>$/.exec(rawTag);
    if (closeMatch) {
      const tag = closeMatch[1]!.toLowerCase();
      const stackIdx = openStack.lastIndexOf(tag);
      if (stackIdx !== -1) {
        while (openStack.length > stackIdx) {
          const popped = openStack.pop()!;
          out.push(`</${popped}>`);
        }
        cursor = gt + 1;
        continue;
      }
      // Unmatched closing tag -> treat as literal text
      pushPlainText(rawTag);
      cursor = gt + 1;
      continue;
    }

    // 2. Safe <a href="https://..."> opening tag
    const anchorMatch =
      /^<a\s+href=(?:"([^"]*)"|'([^']*)')\s*>$/i.exec(rawTag);
    if (anchorMatch) {
      const rawHref = anchorMatch[1] ?? anchorMatch[2] ?? "";
      if (isSafeHttpUrl(rawHref)) {
        const cleanHref = decodeCommonEntities(rawHref).trim();
        out.push(
          `<a href="${escapeHtmlText(cleanHref)}" target="_blank" rel="noopener noreferrer">`,
        );
        openStack.push("a");
        cursor = gt + 1;
        continue;
      }
      pushPlainText(rawTag);
      cursor = gt + 1;
      continue;
    }

    // 3. Simple allowlisted opening tag (no arbitrary event-handler attributes)
    const openMatch =
      /^<([a-zA-Z]+)(?:\s+(?:class="language-[a-zA-Z0-9_-]+"|expandable))?\s*>$/.exec(
        rawTag,
      );
    if (openMatch) {
      const tag = openMatch[1]!.toLowerCase();
      if (ALLOWED_SIMPLE_TAGS.has(tag)) {
        out.push(`<${tag}>`);
        openStack.push(tag);
        cursor = gt + 1;
        continue;
      }
    }

    // Not an allowlisted tag (e.g. "<3级", "<script>", "<img onerror=...>") -> escape `<` and advance 1 char
    out.push("&lt;");
    cursor = lt + 1;
  }

  while (openStack.length > 0) {
    out.push(`</${openStack.pop()!}>`);
  }

  return out.join("");
}
