//go:build !windows

package command

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/kb-labs/clikit/clitest"
	"github.com/kb-labs/clikit/internal/testdeadline"
	"github.com/spf13/cobra"
)

// case: S-050.3
func TestInteractionPromptIsVisibleBeforePTYAnswer(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), testdeadline.Budget(t))
	defer cancel()

	env := make(map[string]string)
	for _, entry := range os.Environ() {
		k, v, ok := strings.Cut(entry, "=")
		if ok {
			env[k] = v
		}
	}
	env["CLIKIT_INTERACTION_PTY_CHILD"] = "1"

	session, err := clitest.Start(ctx, clitest.Command{
		Path: os.Args[0],
		Args: []string{"-test.run=^TestInteractionPTYChild$"},
		Env:  env,
	}, clitest.Options{Rows: 24, Cols: 80})
	if err != nil {
		t.Fatalf("start PTY test helper: %v", err)
	}
	t.Cleanup(func() { _ = session.Close() })

	if err := session.WaitFor(ctx, "PTY-CONFIRM>"); err != nil {
		t.Fatalf("prompt did not reach PTY before answer: %v", err)
	}
	if err := session.Type("y"); err != nil {
		t.Fatal(err)
	}
	if err := session.Press(clitest.KeyEnter); err != nil {
		t.Fatal(err)
	}
	if err := session.WaitFor(ctx, "PTY-CONFIRMED"); err != nil {
		t.Fatalf("confirmation output missing: %v", err)
	}
	exit, err := session.Wait(ctx)
	if err != nil {
		t.Fatalf("PTY child wait failed: %v", err)
	}
	if exit.Code != 0 {
		t.Fatalf("PTY child exit = %+v, want code 0", exit)
	}
	if err := session.TTYRestored(); err != nil {
		t.Fatalf("PTY state was not restored: %v", err)
	}
}

func TestInteractionPTYChild(t *testing.T) {
	if os.Getenv("CLIKIT_INTERACTION_PTY_CHILD") != "1" {
		return
	}
	root := &cobra.Command{Use: "root"}
	root.AddCommand(&cobra.Command{Use: "run", RunE: func(command *cobra.Command, _ []string) error {
		_, failure := FromCommand(command).Confirm("PTY-CONFIRM> ", "rerun `kb-create uninstall --yes`")
		if failure != nil {
			return failure
		}
		_, err := fmt.Fprintln(FromCommand(command).ProgressWriter(), "PTY-CONFIRMED")
		return err
	}})
	if code := Execute(root, []string{"run"}, os.Stdout, os.Stderr); code.Code() != 0 {
		t.Fatalf("Execute() = %d", code.Code())
	}
}
