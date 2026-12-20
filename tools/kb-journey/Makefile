.PHONY: build test test-race vet lint clean help

BINARY   := kb-journey
VERSION  := $(shell git describe --tags --always --dirty 2>/dev/null || echo "dev")
COMMIT   := $(shell git rev-parse --short HEAD 2>/dev/null || echo "none")
DATE     := $(shell date -u +%Y-%m-%dT%H:%M:%SZ)
LDFLAGS  := -s -w \
	-X main.version=$(VERSION) \
	-X main.commit=$(COMMIT) \
	-X main.date=$(DATE)

## build: compile binary for current platform
build:
	go build -ldflags "$(LDFLAGS)" -o $(BINARY) ./cmd/kb-journey
	chmod +x $(BINARY)

## test: run fast unit tests
test:
	go test -race -count=1 ./...

## test-race: run unit tests with race detector
test-race:
	go test -race -count=1 ./...

## vet: run go vet
vet:
	go vet ./...

## lint: run golangci-lint (requires golangci-lint installed)
lint:
	golangci-lint run ./...

## clean: remove build artifacts
clean:
	rm -f $(BINARY) $(BINARY)-*
	rm -rf dist/

## help: list available targets
help:
	@grep -E '^## ' $(MAKEFILE_LIST) | sed 's/## /  /'
