.PHONY: all
all: check test

.PHONY: check
check:
	biome check --indent-style=space .

.PHONY: fix
fix:
	biome check --write --indent-style=space .

.PHONY: format
format:
	biome format --write --indent-style=space .

.PHONY: test
test:
	MARKDOWNLINT_CLI2="$$(command -v markdownlint-cli2)" node --test
