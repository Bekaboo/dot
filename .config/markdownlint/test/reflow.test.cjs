const assert = require("node:assert/strict");
const { realpathSync } = require("node:fs");
const { createRequire } = require("node:module");
const { describe, it } = require("node:test");
const reflow = require("../reflow.cjs");

const cliRequire = createRequire(realpathSync(process.env.MARKDOWNLINT_CLI2));
const { applyFixes } = cliRequire("markdownlint");
const { lint } = cliRequire("markdownlint/sync");

/** One fix pass must produce the expected Markdown and leave no violations. */
function assertReflow(input, expected, config = {}) {
  const check = (text) =>
    lint({
      strings: { text },
      customRules: [reflow],
      config: { default: false, reflow: config },
    }).text;
  const fixed = applyFixes(input, check(input));
  assert.equal(fixed, expected);
  assert.deepEqual(check(fixed), []);
}

describe("reflow", () => {
  it("merges short lines while preserving the first-line indent", () => {
    assertReflow("  one\ntwo\nthree", "  one two three");
  });

  it("fills each line greedily across soft breaks", () => {
    assertReflow(
      "  one two three four five\nsix\n  seven eight nine",
      "  one two\n  three four\n  five six\n  seven eight\n  nine",
      { line_length: 13 },
    );
  });

  it("keeps Markdown paragraphs separate", () => {
    assertReflow("one\ntwo\n\nthree\nfour\n", "one two\n\nthree four\n");
  });

  it("counts quote and list prefixes and indents continuation lines", () => {
    assertReflow(
      "> - one\n>   two a\n> - four",
      "> - one two\n>   a\n> - four",
      { line_length: 11 },
    );
  });

  it("merges soft lines on either side of hard breaks", () => {
    assertReflow(
      "one\ntwo  \nthree\nfour \\\nfive\nsix",
      "one two  \nthree four \\\nfive six",
      { line_length: 10 },
    );
  });

  it("keeps inline code and links whole even when wider than the limit", () => {
    assertReflow(
      "See `one two three` [more info](docs) here",
      "See\n`one two three`\n[more info](docs)\nhere",
      { line_length: 12 },
    );
  });
});
