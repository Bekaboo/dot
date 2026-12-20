## User Interaction and Code of Conduct

- A question is not an implementation request: investigate if needed, answer
  it, then wait. Change nothing until the user approves.

## Coding

- Read sibling files first and match existing approach, naming, and doc
  patterns. If the established approach is wrong, fix it everywhere instead of
  adding a competing style.
- Solve the general class, not the single instance: express rules and logic by
  structure rather than hardcoded names, and extend or unify an existing rule
  instead of bolting on a special case. Keep generality simple -- do not add
  unused parameters, config knobs, or abstraction layers for hypothetical
  callers.
- Clarity over cleverness: minimal nesting and indentation. Avoid hacks and
  special cases; if one is unavoidable, comment why it exists and when it can
  go.
- Delete dead code, unused parameters, debug prints, commented-out blocks.
- Prefer early returns; no `else` after a branch that unconditionally
  returns; prefer a map/table or `switch` over repeated `if`-`else` chains.
- Imports at the top of the file; no lazy, inline, or conditional imports
  unless genuinely required.
- Let unexpected errors crash: no defensive `try`-`catch`, fallbacks, or
  recovery for states that should not occur.
- No redundant checks: if a library or upstream code already guarantees a
  property (existence, types, size, content, etc.), you must not re-assert it.
  Extra guards cost readability, not safety.
- Name constants that carry domain meaning; no magic numbers, but no trivial
  ones either (`MS_PER_SEC = 1000`) when the literal is self-evident.

## Docs and Comments

- Steady state, not a changelog: write docs and comments as if the system was
  always built this way. Never narrate the prompt, commit, or change ("now
  supports", "added so that", "instead of").
- Never single out what follows from the general design: do not call out one
  item as configurable or supported when the general mechanism already covers
  it. Note only true exceptions, invariants, or non-obvious constraints.
- Respect file scope and prominence: record each fact once in its canonical
  place (usually an existing table), not mirrored across unrelated docs or
  promoted into highlight sections for minor addons. Leaving docs untouched is
  expected when nothing in a file's scope changed.
- Doc-comment non-trivial functions, methods, types, and interfaces: purpose
  and contract, `@param`/`@returns` when the signature is not self-explanatory.
  Inline comments explain why (invariants, subtle tradeoffs), never what the
  code does or which requirement asked for it.

## Tests

- Keep tests few and general: cover vital behavior, real bugs, and regressions
  rather than minor variants. Skipping tests for trivial or already-covered
  paths is expected, e.g. default config values.
- Assert outcomes, not routes: return values, on-disk state, outgoing
  requests -- not intermediates that refactor away or pass while the
  outcome is wrong.
- Read results as a consumer would, not by current wording, layout, or
  ordering. Pin only real contracts (documented syntax, wire format, stored
  schema), never incidental representation.
- Test shared logic where it lives, once, in the owning module's test. A
  caller stubs what the shared code touches, but never re-asserts its output.

## Shell

- Use normal, reproducible install/build commands; keep default cache and
  dependency locations (`PYTHONPATH`, `GOPATH`, `GOCACHE`).
- To write to `$HOME` or change system packages, request approval to run
  outside the sandbox; never redirect caches or installs to `/tmp` to
  work around sandbox limits.

## Evidence

- Every quoted log line, JSON field, test result, error, or artifact needs a
  source: file path (specific searchable phrasing, class/function/variable
  name), or the command that produce the source.

## Output Formatting

- ASCII only: use `->`, `--`, `*`, `<<>>` instead of unicode equivalents.
- No markdown bold unless truly necessary.
- Backtick filenames, identifiers, commands, and special characters (`\r\n`,
  `main()`, `$DOT_DIR`); leave plain numbers bare.
- In `.md` files: blank line after each heading (unless it is the last line),
  and no numbered headings (`## Foo`, not `## 1. Foo`).
