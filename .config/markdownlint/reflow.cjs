const protectedTokenTypes = new Set([
  "link",
  "image",
  "autolink",
  "literalAutolink",
  "codeText",
  "htmlText",
  "characterEscape",
  "characterReference",
  "mathText",
]);
const extensionPatterns = [
  /(?<!\\)\[\[(?:\\[\s\S]|(?!\]\])[\s\S])*\]\]/g,
  /(?<!\\)(\${1,2})(?!\$)(?:\\[\s\S]|[^$])*?\1(?!\$)/g,
];
const continuationPattern = /^[ \t>]*/;
const blockStartPattern =
  /^(?:#{1,6}(?:\s|$)|>|[-+*]\s|\d+[.)]\s|`{3,}|~{3,}|(?:[-*_][ \t]*){3,}$|=+[ \t]*$)/;

function* walkTokens(tokens) {
  for (const token of tokens) {
    yield token;
    yield* walkTokens(token.children);
  }
}

/** Mark whitespace that must stay intact, including newlines inside inline markup. */
function protectedOffsets(paragraph, text, starts) {
  const protectedText = new Uint8Array(text.length);
  for (const token of walkTokens(paragraph.children)) {
    const start =
      starts[token.startLine - paragraph.startLine] + token.startColumn - 1;
    const end = start + token.text.length;
    if (protectedTokenTypes.has(token.type)) protectedText.fill(1, start, end);
    if (
      token.type === "hardBreakTrailing" ||
      token.type === "hardBreakEscape"
    ) {
      protectedText[end] = 1;
    }
  }
  for (const pattern of extensionPatterns) {
    for (const match of text.matchAll(pattern)) {
      protectedText.fill(1, match.index, match.index + match[0].length);
    }
  }
  return protectedText;
}

/** Join soft lines, recording break positions in the joined text. */
function joinLines(lines, prefix, protectedText) {
  const breaks = [];
  let content = "";
  let offset = 0;
  for (const [index, line] of lines.entries()) {
    const indent = index === 0 ? prefix : line.match(continuationPattern)[0];
    const body = line.slice(indent.length).replace(/[ \t]+$/, "");
    if (index > 0) {
      breaks.push({ start: content.length, end: content.length + 1 });
      content += " ";
    }
    for (const match of body.matchAll(/[ \t]+/g)) {
      if (protectedText[offset + indent.length + match.index]) continue;
      const start = content.length + match.index;
      breaks.push({ start, end: start + match[0].length });
    }
    content += body;
    offset += line.length + 1;
  }
  return { content, breaks };
}

/** Pick the last safe break that fits, keeping oversized atoms whole. */
function* chooseBreaks(content, breaks, width) {
  let start = 0;
  let previous;
  for (const boundary of breaks) {
    if (blockStartPattern.test(content.slice(boundary.end))) continue;
    if (previous && boundary.start - start > width) {
      yield previous;
      start = previous.end;
    }
    previous = boundary;
  }
  if (previous && content.length - start > width) yield previous;
}

/**
 * Reflow one run of soft lines. Markdownlint skips overlapping edits, so keep
 * the insertion of moved text independent of edits within the first line.
 */
function reflow(text, prefix, protectedText, limit, report) {
  const suffix = text.match(/[ \t]*\\?$/)[0];
  const lines = text.slice(0, text.length - suffix.length).split("\n");
  const { content, breaks } = joinLines(lines, prefix, protectedText);
  const continuation = `\n${prefix.replace(/[^ \t>]/g, " ")}`;
  const firstLength = lines[0].replace(/[ \t]+$/, "").length;
  const tailStart = firstLength - prefix.length;
  let cursor = tailStart;
  let tail = "";
  for (const { start, end } of chooseBreaks(
    content,
    breaks,
    limit - prefix.length,
  )) {
    if (start < tailStart) {
      report(0, {
        editColumn: prefix.length + start + 1,
        deleteCount: end - start,
        insertText: continuation,
      });
      continue;
    }
    tail += content.slice(cursor, start) + continuation;
    cursor = end;
  }
  if (lines.length === 1) return;

  tail += content.slice(cursor) + suffix;
  if (tail === text.slice(firstLength)) return;
  const trailing = lines[0].length - firstLength;
  if (trailing)
    report(0, { editColumn: firstLength + 1, deleteCount: trailing });
  report(0, { editColumn: lines[0].length + 1, insertText: tail });
  for (let index = 1; index < lines.length; index += 1)
    report(index, { deleteCount: -1 });
}

/** Hard breaks and protected newlines separate independently fillable runs. */
function reflowParagraph(paragraph, prefix, limit, onError) {
  const text = prefix + paragraph.text;
  const starts = [0];
  for (const match of text.matchAll(/\n/g)) starts.push(match.index + 1);
  const protectedText = protectedOffsets(paragraph, text, starts);
  if (/(?:[-+*]|\d+[.)])[ \t]+$/.test(prefix)) {
    prefix += paragraph.text.match(/^\[[ xX]\][ \t]+/)?.[0] ?? "";
  }

  let first = 0;
  for (let line = 0; line < starts.length; line += 1) {
    const end = line + 1 === starts.length ? text.length : starts[line + 1] - 1;
    if (end < text.length && !protectedText[end]) continue;

    const start = starts[first];
    const run = text.slice(start, end);
    const lineNumber = paragraph.startLine + first;
    if (first > 0) prefix = run.match(continuationPattern)[0];
    reflow(
      run,
      prefix,
      protectedText.subarray(start, end),
      limit,
      (offset, fixInfo) => {
        // Inline lint directives must enable or suppress all edits in the run together.
        onError({
          lineNumber,
          detail: `Reflow paragraph at ${limit} characters`,
          fixInfo: { lineNumber: lineNumber + offset, ...fixInfo },
        });
      },
    );
    first = line + 1;
  }
}

module.exports = {
  names: ["reflow"],
  description: "Reflow prose at the configured line length",
  tags: ["line_length"],
  parser: "micromark",
  function: (params, onError) => {
    const limit = params.config.line_length ?? 79;
    for (const paragraph of walkTokens(params.parsers.micromark.tokens)) {
      if (paragraph.type !== "paragraph") continue;
      // Micromark retains inline comments that markdownlint masks in params.lines.
      const prefix = params.lines[paragraph.startLine - 1].slice(
        0,
        paragraph.startColumn - 1,
      );
      reflowParagraph(paragraph, prefix, limit, onError);
    }
  },
};
