import { describe, expect, it } from "vitest";
import {
  composeNexBridgeContent,
  formatNexBridgeSelectedTags,
  hasNexBridgeHashtag,
  NEXBRIDGE_BUILTIN_TAGS,
  toggleNexBridgeTagIndex,
} from "../../src/worker/modules/nexbridge/tags";

describe("NB-05 Unit: NexBridge 12 Built-in Tags & Hashtag Deduplication", () => {
  it("exposes all 12 built-in tags and toggles/sorts deterministically", () => {
    expect(NEXBRIDGE_BUILTIN_TAGS.length).toBe(12);
    let selected = toggleNexBridgeTagIndex([], 4); // 技术
    selected = toggleNexBridgeTagIndex(selected, 1); // 灵感
    expect(selected).toEqual([1, 4]);
    expect(formatNexBridgeSelectedTags(selected)).toBe("#灵感 #技术");

    // Deselect
    selected = toggleNexBridgeTagIndex(selected, 1);
    expect(selected).toEqual([4]);
  });

  it("deduplicates existing hashtags without false positives on URLs or substrings", () => {
    expect(hasNexBridgeHashtag("今天学了 #技术 总结", "技术")).toBe(true);
    expect(hasNexBridgeHashtag("https://example.com/#技术", "技术")).toBe(false);
    expect(hasNexBridgeHashtag("今天学了 #技术栈", "技术")).toBe(false);

    const composed = composeNexBridgeContent("记录一条 #技术 笔记", [1, 4, 5]);
    expect(composed).toBe("记录一条 #技术 笔记\n\n#灵感 #项目");
  });
});
