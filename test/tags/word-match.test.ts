import { describe, expect, it } from "vitest";
import { normalizedTitle, tagWord, titleHasWord } from "../../src/tags/word-match";

/*
 * 記事にタグの語があるかの照らし方（docs/decisions/auto-tagging.md の 2）
 */
const has = (title: string, name: string) => titleHasWord(normalizedTitle(title), tagWord(name));

describe("タイトルにタグの語があるか", () => {
  it("語の端が ASCII の英数字なら、その側の隣が ASCII の英数字でないときだけ当てる", () => {
    expect(has("新しい Mac mini を買った", "Mac")).toBe(true);
    expect(has("Mac", "Mac")).toBe(true);
    expect(has("MacBook Air のレビュー", "Mac")).toBe(false);
    expect(has("Excel の Macro", "Mac")).toBe(false);
    // 隣が日本語なら当てる
    expect(has("AI搭載のスマホ", "AI")).toBe(true);
    expect(has("生成AIの使い方", "AI")).toBe(true);
    // 空白を含む語も、端ごとに見る
    expect(has("新しい Claude Code の使い方", "Claude Code")).toBe(true);
    expect(has("Claude Codex という別物", "Claude Code")).toBe(false);
    // 1 か所目が外れても、あとに当たる所があれば当てる
    expect(has("MacBook と Mac mini", "Mac")).toBe(true);
    // 数字の続く語は当てない（受け入れる）
    expect(has("iPhone17 が出た", "iPhone")).toBe(false);
  });

  it("端が英数字でない側は、隣を問わない", () => {
    expect(has("セールスの話", "セール")).toBe(true);
    expect(has("年末セール開催", "セール")).toBe(true);
    expect(has(".network の話", ".NET")).toBe(false);
    expect(has("C# と .NET", ".NET")).toBe(true);
  });

  it("全角・半角、大文字・小文字、空白の違いは同じに扱い、空の語とタイトルには当てない", () => {
    expect(has("ＭＡＣ　ＭＩＮＩ", "mac")).toBe(true);
    expect(has("CLAUDE   CODE を試す", "claude code")).toBe(true);
    expect(has("", "Mac")).toBe(false);
    expect(titleHasWord("mac", "")).toBe(false);
  });
});
