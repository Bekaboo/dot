const noNumberedHeadings = require("./.config/markdownlint/no-numbered-headings.cjs");
const tightLists = require("./.config/markdownlint/tight-lists.cjs");
const noNbsp = require("./.config/markdownlint/no-nbsp.cjs");
const alignedTables = require("./.config/markdownlint/aligned-tables.cjs");
const reflow = require("./.config/markdownlint/reflow.cjs");
const proseLineLength = require("./.config/markdownlint/prose-line-length.cjs");

const formatting =
  process.argv.includes("--format") || process.argv.includes("--fix");
const lineLength = 79;

module.exports = {
  config: {
    default: false,
    MD009: {
      br_spaces: 0,
      code_blocks: true,
    },
    MD013: false,
    MD022: true,
    MD030: {
      severity: "warning",
      ul_single: 1,
      ol_single: 1,
      ul_multi: 1,
      ol_multi: 1,
    },
    MD041: false,
    "no-numbered-headings": {
      severity: "warning",
    },
    "tight-lists": {
      severity: "warning",
    },
    "no-nbsp": {
      ignore_trailing: true,
    },
    "aligned-tables": {
      severity: "warning",
    },
    "prose-line-length": !formatting && {
      severity: "warning",
      line_length: lineLength,
    },
    reflow: formatting && {
      line_length: lineLength,
    },
  },
  customRules: [
    noNumberedHeadings,
    tightLists,
    noNbsp,
    alignedTables,
    reflow,
    proseLineLength,
  ],
};
