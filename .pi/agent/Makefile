.PHONY: all
all: check test

.PHONY: check
check:
	npm run --silent check

.PHONY: fix
fix:
	npm run --silent fix

.PHONY: test
test:
	npm run --silent test

.PHONY: sync-packages
sync-packages:
	npm ci --prefix npm --legacy-peer-deps --no-audit --no-fund
