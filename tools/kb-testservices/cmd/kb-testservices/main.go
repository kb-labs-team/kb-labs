package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/kb-labs/clikit/command"
	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/kb-testservices/control"
	"github.com/kb-labs/kb-testservices/pool"
	"github.com/kb-labs/kb-testservices/services/github"
	"github.com/kb-labs/kb-testservices/services/llm"
	"github.com/kb-labs/kb-testservices/services/netproxy"
	"github.com/kb-labs/kb-testservices/services/releases"
	"github.com/kb-labs/kb-testservices/services/s3"
	"github.com/kb-labs/kb-testservices/services/telegram"
)

type readinessPayload struct {
	Schema     string              `json:"schema"`
	ControlURL string              `json:"controlUrl"`
	AdminToken string              `json:"adminToken"`
	PID        int                 `json:"pid"`
	Instances  []pool.InstanceInfo `json:"instances"`
}

func registerAllFactories() {
	pool.RegisterFactory(pool.KindLLM, llm.New)
	pool.RegisterFactory(pool.KindGitHub, github.New)
	pool.RegisterFactory(pool.KindS3, s3.New)
	pool.RegisterFactory(pool.KindTelegram, telegram.New)
	pool.RegisterFactory(pool.KindNetProxy, netproxy.New)
	pool.RegisterFactory(pool.KindReleases, releases.New)
}

func main() {
	command.Exit(run())
}

func run() diag.ExitStatus {
	registerAllFactories()

	if len(os.Args) < 2 {
		fmt.Fprintf(os.Stderr, "usage: kb-testservices serve [--listen 127.0.0.1:0] [--spec <file>]\n")
		return diag.ExitCode(diag.New("KB_RUNTIME_INPUT_INVALID", "Missing kb-testservices subcommand.", diag.WithCauseAndReason("expected subcommand 'serve'")))
	}

	switch os.Args[1] {
	case "serve":
		if err := runServe(os.Args[2:]); err != nil {
			fmt.Fprintf(os.Stderr, "kb-testservices: %v\n", err)
			return diag.ExitCode(diag.New("KB_RUNTIME_UNEXPECTED", "kb-testservices failed.", diag.WithCauseAndReason(err.Error())))
		}
		return diag.SuccessStatus()
	default:
		fmt.Fprintf(os.Stderr, "unknown subcommand %q (expected: serve)\n", os.Args[1])
		return diag.ExitCode(diag.New("KB_RUNTIME_INPUT_INVALID", fmt.Sprintf("Unknown kb-testservices subcommand %q.", os.Args[1]), diag.WithCauseAndReason("expected subcommand 'serve'")))
	}
}

func runServe(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	listen := fs.String("listen", "127.0.0.1:0", "loopback listen address for control server")
	specPath := fs.String("spec", "", "optional JSON file with instances to pre-acquire")
	if err := fs.Parse(args); err != nil {
		return err
	}

	if err := control.ValidateLoopbackAddr(*listen); err != nil {
		return err
	}

	specs, err := loadSpecs(*specPath)
	if err != nil {
		return err
	}

	p := pool.New()
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	instances := make([]pool.InstanceInfo, 0, len(specs))
	for _, spec := range specs {
		info, err := p.Acquire(ctx, spec)
		if err != nil {
			cleanupCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = p.CloseAll(cleanupCtx)
			cancel()
			return fmt.Errorf("pre-acquire %s: %w", spec.Kind, err)
		}
		instances = append(instances, info)
	}

	srv, err := control.NewServer(p, "")
	if err != nil {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = p.CloseAll(cleanupCtx)
		cancel()
		return err
	}
	if err := srv.Start(*listen); err != nil {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = p.CloseAll(cleanupCtx)
		cancel()
		return err
	}

	ready := readinessPayload{
		Schema:     pool.SchemaV1,
		ControlURL: srv.URL(),
		AdminToken: srv.AdminToken(),
		PID:        os.Getpid(),
		Instances:  instances,
	}
	line, err := json.Marshal(ready)
	if err != nil {
		return fmt.Errorf("marshal readiness JSON: %w", err)
	}
	if _, err := fmt.Fprintf(os.Stdout, "%s\n", line); err != nil {
		return fmt.Errorf("write readiness JSON: %w", err)
	}
	_ = os.Stdout.Sync()

	<-ctx.Done()

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdownCtx)
	_ = p.CloseAll(shutdownCtx)
	return nil
}

func loadSpecs(path string) ([]pool.InstanceSpec, error) {
	if path == "" {
		return nil, nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read spec %s: %w", path, err)
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, nil
	}
	if trimmed[0] == '[' {
		var list []pool.InstanceSpec
		if err := json.Unmarshal(trimmed, &list); err != nil {
			return nil, fmt.Errorf("parse spec array: %w", err)
		}
		return list, nil
	}
	var wrapper struct {
		Instances []pool.InstanceSpec `json:"instances"`
	}
	if err := json.Unmarshal(trimmed, &wrapper); err != nil {
		return nil, fmt.Errorf("parse spec object: %w", err)
	}
	return wrapper.Instances, nil
}
