.PHONY: build test clean

build:
	CGO_ENABLED=0 go build -o kb-testservices ./cmd/kb-testservices

test:
	go test -race -count=1 -v ./...

clean:
	rm -f kb-testservices
