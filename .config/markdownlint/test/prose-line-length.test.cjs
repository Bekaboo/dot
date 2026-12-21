const assert = require("node:assert/strict");
const { realpathSync } = require("node:fs");
const { createRequire } = require("node:module");
const { describe, it } = require("node:test");
const proseLineLength = require("../prose-line-length.cjs");

const cliRequire = createRequire(realpathSync(process.env.MARKDOWNLINT_CLI2));
const { lint } = cliRequire("markdownlint/sync");

/** Return line-length violations with the same limit as the user configuration. */
function check(text) {
  return lint({
    strings: { text },
    customRules: [proseLineLength],
    config: { default: false, "prose-line-length": { line_length: 79 } },
  }).text;
}

describe("prose-line-length", () => {
  it("allows overflow within final links, including wiki links with spaces", () => {
    const url = `https://example.com/${"path/".repeat(20)}`;
    for (const line of [
      "      [Mihomo docs - Routing Rules](https://wiki.metacubex.one/en/config/rules/)):",
      "[[#Start TUN Listening Error: Configure Tun Inference: Operation Not Permitted]]",
      `See ${url}`,
      `See <${url}>`,
      `See [documentation](${url})`,
      `See ![image](${url})`,
    ]) {
      assert.deepEqual(check(line), [], line);
    }
  });

  it("warns when prose or a link can be moved to an earlier line", () => {
    for (const line of [
      "ordinary prose ".repeat(7),
      `${"ordinary prose ".repeat(6)}[docs](https://example.com)`,
      `https://example.com/${"path/".repeat(20)} more prose`,
      `See [docs](https://example.com/${"path/".repeat(20)})unrelated`,
      "\\[[long wiki link with spaces that is escaped and should not be exempt from the limit]]",
    ]) {
      assert.equal(check(line).length, 1, line);
    }
  });

  it("preserves exclusions for headings, code, tables, definitions and unbreakable text", () => {
    const long = "unbreakable".repeat(10);
    assert.deepEqual(
      check(
        [
          `# ${long} heading`,
          "",
          "```",
          `${long} code`,
          "```",
          "",
          `| ${long} | table |`,
          "| --- | --- |",
          "",
          `[reference]: https://example.com/${long}`,
          "",
          `> ${long}`,
        ].join("\n"),
      ),
      [],
    );
  });
});
