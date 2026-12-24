export interface NexBridgeTag {
  readonly index: number;
  readonly name: string;
  readonly hashtag: string;
}

export const NEXBRIDGE_BUILTIN_TAGS: readonly NexBridgeTag[] = Object.freeze([
  Object.freeze({ index: 0, name: "日常", hashtag: "#日常" }),
  Object.freeze({ index: 1, name: "灵感", hashtag: "#灵感" }),
  Object.freeze({ index: 2, name: "待办", hashtag: "#待办" }),
  Object.freeze({ index: 3, name: "资料", hashtag: "#资料" }),
  Object.freeze({ index: 4, name: "技术", hashtag: "#技术" }),
  Object.freeze({ index: 5, name: "项目", hashtag: "#项目" }),
  Object.freeze({ index: 6, name: "工作", hashtag: "#工作" }),
  Object.freeze({ index: 7, name: "财务", hashtag: "#财务" }),
  Object.freeze({ index: 8, name: "家族", hashtag: "#家族" }),
  Object.freeze({ index: 9, name: "家庭", hashtag: "#家庭" }),
  Object.freeze({ index: 10, name: "健康", hashtag: "#健康" }),
  Object.freeze({ index: 11, name: "旅行", hashtag: "#旅行" }),
]);

export function isValidNexBridgeTagIndex(index: number): boolean {
  return (
    Number.isInteger(index) &&
    index >= 0 &&
    index < NEXBRIDGE_BUILTIN_TAGS.length
  );
}

export function getNexBridgeTagByIndex(index: number): NexBridgeTag | null {
  return isValidNexBridgeTagIndex(index)
    ? (NEXBRIDGE_BUILTIN_TAGS[index] ?? null)
    : null;
}

export function normalizeNexBridgeTagIndices(indices: unknown): number[] {
  if (!Array.isArray(indices)) return [];
  const unique = new Set<number>();
  for (const raw of indices) {
    const num = Number(raw);
    if (isValidNexBridgeTagIndex(num)) {
      unique.add(num);
    }
  }
  return [...unique].sort((a, b) => a - b);
}

export function parseNexBridgeSelectedTags(raw: string | null | undefined): number[] {
  if (!raw || !raw.trim()) return [];
  try {
    return normalizeNexBridgeTagIndices(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function toggleNexBridgeTagIndex(
  currentIndices: number[],
  tagIndex: number,
): number[] {
  const next = new Set(normalizeNexBridgeTagIndices(currentIndices));
  if (!isValidNexBridgeTagIndex(tagIndex)) {
    return [...next].sort((a, b) => a - b);
  }
  if (next.has(tagIndex)) {
    next.delete(tagIndex);
  } else {
    next.add(tagIndex);
  }
  return [...next].sort((a, b) => a - b);
}

export function formatNexBridgeSelectedTags(indices: number[]): string {
  return normalizeNexBridgeTagIndices(indices)
    .map((idx) => NEXBRIDGE_BUILTIN_TAGS[idx]?.hashtag ?? "")
    .filter(Boolean)
    .join(" ");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Exact Unicode-aware hashtag presence check matching NexBridge reference behavior.
 */
export function hasNexBridgeHashtag(text: string, tagName: string): boolean {
  if (!text || !tagName) return false;
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_/:])#${escapeRegExp(tagName)}(?![\\p{L}\\p{N}_-])`,
    "u",
  );
  return pattern.test(text);
}

/**
 * Compose final sync content with deduplicated `#tag` suffix.
 */
export function composeNexBridgeContent(
  rawContent: string,
  selectedIndices: number[],
): string {
  const base = String(rawContent ?? "").trim();
  const tagsToAppend = normalizeNexBridgeTagIndices(selectedIndices)
    .map((idx) => NEXBRIDGE_BUILTIN_TAGS[idx])
    .filter((tag): tag is NexBridgeTag => Boolean(tag))
    .filter((tag) => !hasNexBridgeHashtag(base, tag.name))
    .map((tag) => tag.hashtag);

  if (tagsToAppend.length === 0) return base;
  if (!base) return tagsToAppend.join(" ");
  return `${base}\n\n${tagsToAppend.join(" ")}`;
}
