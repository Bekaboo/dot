const excludedTokenTypes = new Set([
  "atxHeading",
  "setextHeading",
  "codeFenced",
  "codeIndented",
  "table",
  "definition",
]);
const linkTokenTypes = new Set([
  "link",
  "image",
  "autolink",
  "literalAutolink",
]);
const wikiLinkPattern = /(?<!\\)\[\[(?:\\[\s\S]|(?!\]\])[\s\S])*\]\]/g;

/** Collect excluded lines and link spans from the Markdown token tree. */
function collectTokens(tokens, excluded, links) {
  for (const token of tokens) {
    if (excludedTokenTypes.has(token.type)) {
      for (let line = token.startLine; line <= token.endLine; line += 1) {
        excluded.add(line);
      }
      continue;
    }
    if (linkTokenTypes.has(token.type)) links.push(token);
    collectTokens(token.children, excluded, links);
  }
}

/** Mark link characters, including whitespace inside indivisible wiki links. */
function linkOffsets(lines, links) {
  const text = lines.join("\n");
  const starts = [0];
  for (const match of text.matchAll(/\n/g)) starts.push(match.index + 1);
  const protectedText = new Uint8Array(text.length);
  for (const link of links) {
    const start = starts[link.startLine - 1] + link.startColumn - 1;
    const end = starts[link.endLine - 1] + link.endColumn - 1;
    protectedText.fill(1, start, end);
  }
  for (const match of text.matchAll(wikiLinkPattern)) {
    protectedText.fill(1, match.index, match.index + match[0].length);
  }
  return lines.map((line, index) =>
    protectedText.subarray(starts[index], starts[index] + line.length),
  );
}

module.exports = {
  names: ["prose-line-length"],
  description: "Line length excluding unbreakable URLs and wiki links",
  tags: ["line_length"],
  parser: "micromark",
  function: (params, onError) => {
    const limit = params.config.line_length ?? 79;
    const excluded = new Set();
    const links = [];
    collectTokens(params.parsers.micromark.tokens, excluded, links);
    const protectedLines = linkOffsets(params.lines, links);
    params.lines.forEach((line, index) => {
      if (excluded.has(index + 1) || line.length <= limit) return;
      if (/^(?:[#>\s]*\s)?\S*$/.test(line)) return;

      const protectedText = protectedLines[index];
      let lastBreak = -1;
      for (const match of line.matchAll(/\s+/g)) {
        if (!protectedText[match.index])
          lastBreak = match.index + match[0].length;
      }
      // Only an overflowing final link is exempt; prose can still be wrapped.
      const linkEnd = protectedText.lastIndexOf(1) + 1;
      if (
        lastBreak <= limit &&
        linkEnd > lastBreak &&
        /^[\s)\].,;:!?]*$/.test(line.slice(linkEnd))
      )
        return;

      onError({
        lineNumber: index + 1,
        detail: `Expected: ${limit}; Actual: ${line.length}`,
        range: [limit + 1, line.length - limit],
      });
    });
  },
};
