package installer_test

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/diag"
	"github.com/kb-labs/kb-journey/internal/primitives/pty"
)

var ansiEscapeRe = regexp.MustCompile(`\x1b\[[0-?]*[ -/]*[@-~]`)

type promptExpectation struct {
	pattern *regexp.Regexp
	answer  string
}

// orderedPromptResponder drives the interactive kb-create wizard strictly in
// order, normalizing terminal redraws (\r and ANSI escapes), rejecting
// unexpected prompts between or after expected steps, and failing if the
// installer exits before all required prompts have appeared.
type orderedPromptResponder struct {
	expectations []promptExpectation
	position     int
	cursor       int
}

func newOrderedPromptResponder(steps []struct{ pattern, answer string }) *orderedPromptResponder {
	exps := make([]promptExpectation, len(steps))
	for i, s := range steps {
		exps[i] = promptExpectation{
			pattern: regexp.MustCompile("(?i)" + s.pattern),
			answer:  s.answer,
		}
	}
	return &orderedPromptResponder{expectations: exps}
}

func (r *orderedPromptResponder) nextAnswer(transcript string) (string, error) {
	if r.cursor > len(transcript) {
		r.cursor = len(transcript)
	}
	visible := normalizeTerminalRedraws(transcript[r.cursor:])
	if r.position >= len(r.expectations) {
		return "", fmt.Errorf("unexpected wizard prompt output %q; no prompt was expected", visible)
	}
	exp := r.expectations[r.position]
	if !exp.pattern.MatchString(visible) {
		return "", fmt.Errorf("unexpected wizard prompt %q; expected prompt %q", visible, exp.pattern.String())
	}
	r.position++
	r.cursor = len(transcript)
	return exp.answer, nil
}

func (r *orderedPromptResponder) finish(transcript string) error {
	if r.position < len(r.expectations) {
		tail := normalizeTerminalRedraws(transcript[r.cursor:])
		return fmt.Errorf("installer exited before expected prompt %q; last output was %q",
			r.expectations[r.position].pattern.String(), tail)
	}
	return nil
}

func normalizeTerminalRedraws(output string) string {
	clean := ansiEscapeRe.ReplaceAllString(output, "")
	var rows []string
	var line strings.Builder
	for i := 0; i < len(clean); i++ {
		ch := clean[i]
		switch ch {
		case '\r':
			if i+1 < len(clean) && clean[i+1] == '\n' {
				if line.Len() > 0 {
					rows = append(rows, line.String())
				}
				line.Reset()
				i++
			} else {
				line.Reset()
			}
		case '\n':
			if line.Len() > 0 {
				rows = append(rows, line.String())
			}
			line.Reset()
		default:
			line.WriteByte(ch)
		}
	}
	if line.Len() > 0 {
		rows = append(rows, line.String())
	}
	return strings.TrimSpace(strings.Join(rows, "\n"))
}

// TestFakeWizardHelperProcess acts as a deterministic fake `kb-create install`
// CLI binary invoked via os.Executable() so the Go PTY suite runs offline in
// milliseconds with zero external scripts or Docker dependencies.
func TestFakeWizardHelperProcess(t *testing.T) {
	mode := os.Getenv("KB_JOURNEY_WIZARD_HELPER_MODE")
	if mode == "" {
		return
	}
	reader := bufio.NewReader(os.Stdin)
	readLine := func() string {
		line, _ := reader.ReadString('\n')
		return strings.TrimSpace(line)
	}

	fmt.Print("Set up KB Labs\n")
	switch mode {
	case "happy-full":
		secret := os.Getenv("KB_JOURNEY_FAKE_ADMIN_SECRET")
		fmt.Print("Fetching index… 50%\rProject directory (press Enter to install without a project): ")
		project := readLine()
		fmt.Print("Scenario [commit, empty] (default commit): ")
		scenario := readLine()
		fmt.Print("Platform channel [stable, candidate] (default stable): ")
		channel := readLine()
		fmt.Print("Optional components [Workflow, project MCP, Studio] (choose comma-separated IDs: workflow, mcp, studio; blank for none): ")
		components := readLine()
		fmt.Print("Studio access [local, secured] (default local): ")
		access := readLine()
		fmt.Printf("Plan: platform 2.0.0, 12 artifacts (project=%q scenario=%q channel=%q components=%q access=%q)\n",
			project, scenario, channel, components, access)
		fmt.Print("Applying installation…\n")
		if secret != "" {
			fmt.Printf("Generated admin password: %s\n", secret)
		}
		fmt.Print("KB Labs installation completed.\n")

	case "empty-components-incompatible":
		fmt.Print("Project directory (press Enter to install without a project): ")
		_ = readLine()
		fmt.Print("Scenario [commit, empty] (default commit): ")
		_ = readLine()
		fmt.Print("Platform channel [stable, candidate] (default stable): ")
		_ = readLine()
		fmt.Print("Optional components [Workflow, project MCP, Studio] (choose comma-separated IDs: workflow, mcp, studio; blank for none): ")
		components := readLine()
		fmt.Print("Studio access [local, secured] (default local): ")
		_ = readLine()
		if components != "" {
			fmt.Printf("unexpected non-empty components=%q\n", components)
			os.Exit(2)
		}
		fmt.Print("KB_INSTALL_INCOMPATIBLE_COMPONENTS: requested platform version is unavailable\n")
		os.Exit(1)

	case "unexpected-prompt":
		fmt.Print("Project directory (press Enter to install without a project): ")
		_ = readLine()
		fmt.Print("Choose access mode unexpectedly: ")
		_ = readLine()

	case "early-exit":
		fmt.Print("Project directory (press Enter to install without a project): ")
		_ = readLine()
		fmt.Print("Applying installation…\n")
		os.Exit(1)

	default:
		fmt.Fprintf(os.Stderr, "unknown helper mode %q\n", mode)
		os.Exit(2)
	}
	os.Exit(0)
}

func defaultWizardSteps(projectDir, scenario, channel, components, access string) []struct{ pattern, answer string } {
	return []struct{ pattern, answer string }{
		{pattern: `Project directory`, answer: projectDir},
		{pattern: `Scenario`, answer: scenario},
		{pattern: `Platform channel`, answer: channel},
		{pattern: `Optional components`, answer: components},
		{pattern: `Studio access`, answer: access},
	}
}

func drivePipeWizard(ctx context.Context, steps []struct{ pattern, answer string }, writeWizard func(out io.WriteCloser, in io.ReadCloser), secret string) (string, error) {
	outR, outW := io.Pipe()
	inR, inW := io.Pipe()
	sess := pty.NewPipeSession(outR, inW, pty.Options{
		ExtraSecrets: []string{secret},
	})
	defer func() { _ = sess.Close() }()

	done := make(chan struct{})
	go func() {
		defer close(done)
		defer func() { _ = outW.Close() }()
		writeWizard(outW, inR)
	}()

	responder := newOrderedPromptResponder(steps)
	for _, st := range steps {
		matched, err := sess.ExpectRegexp(ctx, regexp.MustCompile(`(?i)`+st.pattern+`[^\n]*[:?]\s*`))
		if err != nil {
			return sess.Transcript(), responder.finish(sess.Transcript() + matched)
		}
		answer, err := responder.nextAnswer(sess.Transcript())
		if err != nil {
			return sess.Transcript(), err
		}
		if err := sess.SendLine(answer); err != nil {
			return sess.Transcript(), err
		}
	}

	<-done
	if err := responder.finish(sess.Transcript()); err != nil {
		return sess.Transcript(), err
	}
	if secret != "" {
		if err := sess.AssertNoSecret(secret); err != nil {
			return sess.Transcript(), err
		}
	}
	return sess.Transcript(), nil
}

func TestOrderedPromptResponderFaults(t *testing.T) {
	steps := defaultWizardSteps("/tmp/proj", "commit", "stable", "workflow,mcp", "local")

	t.Run("handles split redraws and consumes prompts in order", func(t *testing.T) {
		r := newOrderedPromptResponder(steps)
		first := "Downloading… 75%\r\x1b[32mProject dire\x1b[0mctory (press Enter): "
		ans, err := r.nextAnswer(first)
		if err != nil || ans != "/tmp/proj" {
			t.Fatalf("step 0: ans=%q err=%v", ans, err)
		}
		second := first + "\nScenario [commit]: "
		ans, err = r.nextAnswer(second)
		if err != nil || ans != "commit" {
			t.Fatalf("step 1: ans=%q err=%v", ans, err)
		}
		third := second + "\nPlatform channel [stable]: "
		ans, err = r.nextAnswer(third)
		if err != nil || ans != "stable" {
			t.Fatalf("step 2: ans=%q err=%v", ans, err)
		}
		fourth := third + "\nOptional components [Workflow, project MCP, Studio]: "
		ans, err = r.nextAnswer(fourth)
		if err != nil || ans != "workflow,mcp" {
			t.Fatalf("step 3: ans=%q err=%v", ans, err)
		}
		fifth := fourth + "\nStudio access [local, secured]: "
		ans, err = r.nextAnswer(fifth)
		if err != nil || ans != "local" {
			t.Fatalf("step 4: ans=%q err=%v", ans, err)
		}
		if err := r.finish(fifth + "\nPlan: platform 2.0.0\n"); err != nil {
			t.Fatalf("finish: %v", err)
		}
	})

	t.Run("rejects unexpected prompt between expected prompts", func(t *testing.T) {
		r := newOrderedPromptResponder(steps[:2])
		first := "Project directory: "
		if _, err := r.nextAnswer(first); err != nil {
			t.Fatalf("step 0: %v", err)
		}
		_, err := r.nextAnswer(first + "\rChoose access mode unexpectedly: ")
		if err == nil || !strings.Contains(err.Error(), "unexpected wizard prompt") || !strings.Contains(err.Error(), "Scenario") {
			t.Fatalf("expected unexpected-prompt error mentioning Scenario, got %v", err)
		}
	})

	t.Run("rejects extra prompt after all answers", func(t *testing.T) {
		r := newOrderedPromptResponder(steps[:1])
		first := "Project directory: "
		if _, err := r.nextAnswer(first); err != nil {
			t.Fatalf("step 0: %v", err)
		}
		_, err := r.nextAnswer(first + "\nUnexpected trailing prompt: ")
		if err == nil || !strings.Contains(err.Error(), "no prompt was expected") {
			t.Fatalf("expected trailing-prompt error, got %v", err)
		}
	})

	t.Run("reports missing expected prompt on early exit", func(t *testing.T) {
		r := newOrderedPromptResponder(steps[:2])
		first := "Project directory: "
		if _, err := r.nextAnswer(first); err != nil {
			t.Fatalf("step 0: %v", err)
		}
		err := r.finish(first + "\nApplying installation…\n")
		if err == nil || !strings.Contains(err.Error(), "Scenario") {
			t.Fatalf("expected early-exit error mentioning Scenario, got %v", err)
		}
	})
}

func TestInstallerWizardSuiteAndCaseRunEvidence(t *testing.T) {
	reportDir := t.TempDir()
	fakeAdminSecret := "kb-generated-admin-pass-987654"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	suite := cases.NewSuite("installer-wizard-pty")

	suite.Flow("interactive-wizard-happy-path", []string{"PC-001.2", "S-348.7"}).
		Capability("install-wizard").
		Provide("wizardTranscript").
		Run(func(sc *cases.Context) error {
			steps := defaultWizardSteps("/tmp/demo-project", "commit", "stable", "workflow,mcp,studio", "secured")
			transcript, err := drivePipeWizard(ctx, steps, func(out io.WriteCloser, in io.ReadCloser) {
				br := bufio.NewReader(in)
				readAns := func() string {
					line, _ := br.ReadString('\n')
					return strings.TrimSpace(line)
				}
				_, _ = io.WriteString(out, "Set up KB Labs\n")
				_, _ = io.WriteString(out, "Downloading… 50%\rProject directory (press Enter to install without a project): ")
				proj := readAns()
				_, _ = io.WriteString(out, "Scenario [commit, empty] (default commit): ")
				scen := readAns()
				_, _ = io.WriteString(out, "Platform channel [stable, candidate] (default stable): ")
				chanName := readAns()
				_, _ = io.WriteString(out, "Optional components [Workflow, project MCP, Studio] (blank for none): ")
				comps := readAns()
				_, _ = io.WriteString(out, "Studio access [local, secured] (default local): ")
				acc := readAns()
				_, _ = fmt.Fprintf(out, "Plan: platform 2.0.0, 12 artifacts (project=%s scenario=%s channel=%s components=%s access=%s)\n",
					proj, scen, chanName, comps, acc)
				_, _ = io.WriteString(out, "Applying installation…\n")
				_, _ = fmt.Fprintf(out, "Generated admin password: %s\n", fakeAdminSecret)
				_, _ = io.WriteString(out, "KB Labs installation completed.\n")
			}, "")
			if err != nil {
				return err
			}
			if strings.Contains(transcript, fakeAdminSecret) {
				return errors.New("fake admin secret leaked in redacted transcript")
			}
			for _, want := range []string{"Set up KB Labs", "Plan: platform 2.0.0", "Applying installation…", "components=workflow,mcp,studio"} {
				if !strings.Contains(transcript, want) {
					return fmt.Errorf("transcript missing expected phrase %q", want)
				}
			}
			sc.RecordInvocation(diag.InvocationRecord{
				Argv:     []string{"kb-create", "install", "--index", "release-index.json"},
				ExitCode: 0,
				Stdout:   transcript,
			})
			sc.Provide("wizardTranscript", transcript)
			return nil
		})

	suite.Flow("interactive-wizard-empty-optional-components", []string{"S-348.6"}).
		Capability("install-wizard").
		Require("wizardTranscript").
		Run(func(sc *cases.Context) error {
			steps := defaultWizardSteps("", "empty", "stable", "", "local")
			transcript, err := drivePipeWizard(ctx, steps, func(out io.WriteCloser, in io.ReadCloser) {
				br := bufio.NewReader(in)
				readAns := func() string {
					line, _ := br.ReadString('\n')
					return strings.TrimSpace(line)
				}
				_, _ = io.WriteString(out, "Project directory (press Enter to install without a project): ")
				_ = readAns()
				_, _ = io.WriteString(out, "Scenario [commit, empty] (default commit): ")
				_ = readAns()
				_, _ = io.WriteString(out, "Platform channel [stable, candidate] (default stable): ")
				_ = readAns()
				_, _ = io.WriteString(out, "Optional components [Workflow, project MCP, Studio] (blank for none): ")
				comps := readAns()
				_, _ = io.WriteString(out, "Studio access [local, secured] (default local): ")
				_ = readAns()
				if comps == "" {
					_, _ = io.WriteString(out, "KB_INSTALL_INCOMPATIBLE_COMPONENTS: unavailable platform version\n")
				} else {
					_, _ = fmt.Fprintf(out, "ERROR: expected empty selection, got %q\n", comps)
				}
			}, "")
			if err != nil {
				return err
			}
			if !strings.Contains(transcript, "KB_INSTALL_INCOMPATIBLE_COMPONENTS") {
				return fmt.Errorf("expected KB_INSTALL_INCOMPATIBLE_COMPONENTS after blank selection, got %q", transcript)
			}
			sc.RecordInvocation(diag.InvocationRecord{
				Argv:     []string{"kb-create", "install", "--platform-root", "/tmp/clean-root"},
				ExitCode: 1,
				Stdout:   transcript,
			})
			return nil
		})

	res, err := suite.Run(ctx, cases.RunConfig{
		RunID:        "installer-wizard-pty-001",
		Mode:         "local",
		ReportDir:    reportDir,
		ExtraSecrets: []string{fakeAdminSecret},
	})
	if err != nil {
		t.Fatalf("suite.Run error: %v", err)
	}
	if !res.Passed {
		t.Fatalf("suite failed: %+v", res.Report.Steps)
	}

	caseRunPath := filepath.Join(reportDir, "case-run.json")
	if err := cases.WriteCaseRunJSON(caseRunPath, res.CaseRun, reportDir); err != nil {
		t.Fatalf("WriteCaseRunJSON: %v", err)
	}
	raw, err := os.ReadFile(caseRunPath)
	if err != nil {
		t.Fatalf("read case-run.json: %v", err)
	}
	parsed, err := cases.ValidateCaseRunRawJSON(raw, reportDir)
	if err != nil {
		t.Fatalf("ValidateCaseRunRawJSON: %v", err)
	}
	if parsed.Schema != cases.CaseRunSchema {
		t.Fatalf("schema = %q, want %q", parsed.Schema, cases.CaseRunSchema)
	}
	if len(parsed.Claims) != 3 {
		t.Fatalf("claims len = %d, want 3 (%+v)", len(parsed.Claims), parsed.Claims)
	}
	for _, claim := range parsed.Claims {
		if claim.Status != "PASS" {
			t.Errorf("claim %s status = %s, want PASS", claim.ClaimID, claim.Status)
		}
		if claim.LogRef == "" || claim.LogDigest == "" {
			t.Errorf("claim %s missing logRef/logDigest evidence", claim.ClaimID)
		}
		logBytes, err := os.ReadFile(filepath.Join(reportDir, filepath.FromSlash(claim.LogRef)))
		if err != nil {
			t.Fatalf("read evidence log %s: %v", claim.LogRef, err)
		}
		if strings.Contains(string(logBytes), fakeAdminSecret) {
			t.Fatalf("evidence log %s leaked secret value", claim.LogRef)
		}
	}
}

func TestInstallerWizardFailureEmitsDiagBundle(t *testing.T) {
	reportDir := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	suite := cases.NewSuite("installer-wizard-fault")
	suite.Step("detect-unexpected-prompt", []string{"PC-001.2"}, func(sc *cases.Context) error {
		steps := defaultWizardSteps("/tmp/demo-project", "commit", "stable", "", "local")
		responder := newOrderedPromptResponder(steps)
		first := "Project directory: "
		if _, err := responder.nextAnswer(first); err != nil {
			return err
		}
		_, err := responder.nextAnswer(first + "\rChoose access mode unexpectedly: ")
		sc.RecordInvocation(diag.InvocationRecord{
			Argv:     []string{"kb-create", "install"},
			ExitCode: 1,
			Stderr:   err.Error(),
		})
		return err
	})

	res, err := suite.Run(ctx, cases.RunConfig{
		RunID:     "installer-wizard-fault-001",
		Mode:      "local",
		ReportDir: reportDir,
	})
	if err != nil {
		t.Fatalf("suite.Run: %v", err)
	}
	if res.Passed {
		t.Fatal("expected fault suite to fail")
	}
	if len(res.CaseRun.Claims) != 1 || res.CaseRun.Claims[0].Status != "FAIL" {
		t.Fatalf("expected 1 FAIL claim, got %+v", res.CaseRun.Claims)
	}
	bundleDir := res.Report.Steps[0].DiagBundle
	if bundleDir == "" {
		t.Fatal("expected diag bundle directory on failure")
	}
	if _, err := os.Stat(filepath.Join(bundleDir, "summary.json")); err != nil {
		t.Fatalf("missing summary.json in diag bundle: %v", err)
	}
}

func TestRealPTYWizardHelper(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skipf("real PTY unsupported on %s", runtime.GOOS)
	}
	// Probe /dev/ptmx first so sandbox environments without PTY access skip cleanly.
	f, err := os.OpenFile("/dev/ptmx", os.O_RDWR, 0)
	if err != nil {
		if errors.Is(err, os.ErrPermission) || errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) || errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOENT) {
			t.Skipf("sandbox blocks opening /dev/ptmx: %v", err)
		}
		t.Fatalf("probe /dev/ptmx: %v", err)
	}
	_ = f.Close()

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	t.Run("happy full wizard over real PTY with secret redaction", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		secret := "kb-pty-real-admin-secret-4321"
		sess, err := pty.Start(ctx, exe, []string{"-test.run=^TestFakeWizardHelperProcess$"}, pty.Options{
			Env: map[string]string{
				"KB_JOURNEY_WIZARD_HELPER_MODE": "happy-full",
				"KB_JOURNEY_FAKE_ADMIN_SECRET":  secret,
			},
			ExtraSecrets: []string{secret},
		})
		if err != nil {
			if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) || errors.Is(err, syscall.ENOENT) {
				t.Skipf("sandbox blocks real PTY start: %v", err)
			}
			t.Fatalf("pty.Start: %v", err)
		}
		defer func() { _ = sess.Close() }()

		steps := defaultWizardSteps("/tmp/pty-project", "commit", "stable", "workflow,mcp", "secured")
		responder := newOrderedPromptResponder(steps)
		for _, st := range steps {
			if _, err := sess.ExpectRegexp(ctx, regexp.MustCompile(`(?i)`+st.pattern+`[^\n]*[:?]\s*`)); err != nil {
				t.Fatalf("expect %q: %v (transcript=%q)", st.pattern, err, sess.Transcript())
			}
			ans, err := responder.nextAnswer(sess.Transcript())
			if err != nil {
				t.Fatalf("responder %q: %v", st.pattern, err)
			}
			if err := sess.SendLine(ans); err != nil {
				t.Fatalf("SendLine %q: %v", ans, err)
			}
		}
		if _, err := sess.ExpectString(ctx, "KB Labs installation completed."); err != nil {
			t.Fatalf("expect completion: %v (transcript=%q)", err, sess.Transcript())
		}
		if err := sess.Wait(); err != nil {
			t.Fatalf("Wait: %v", err)
		}
		if err := responder.finish(sess.Transcript()); err != nil {
			t.Fatalf("finish: %v", err)
		}
		transcript := sess.Transcript()
		if strings.Contains(transcript, secret) {
			t.Fatalf("real PTY transcript leaked secret")
		}
		if !strings.Contains(transcript, "[REDACTED]") {
			t.Fatalf("real PTY transcript missing [REDACTED]: %q", transcript)
		}
	})

	t.Run("detects unexpected prompt over real PTY", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		sess, err := pty.Start(ctx, exe, []string{"-test.run=^TestFakeWizardHelperProcess$"}, pty.Options{
			Env: map[string]string{
				"KB_JOURNEY_WIZARD_HELPER_MODE": "unexpected-prompt",
			},
		})
		if err != nil {
			if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) || errors.Is(err, syscall.ENOENT) {
				t.Skipf("sandbox blocks real PTY start: %v", err)
			}
			t.Fatalf("pty.Start: %v", err)
		}
		defer func() { _ = sess.Close() }()

		steps := defaultWizardSteps("/tmp/pty-project", "commit", "stable", "", "local")
		responder := newOrderedPromptResponder(steps)
		if _, err := sess.ExpectString(ctx, "Project directory (press Enter to install without a project): "); err != nil {
			t.Fatalf("expect first prompt: %v", err)
		}
		ans, err := responder.nextAnswer(sess.Transcript())
		if err != nil {
			t.Fatalf("first answer: %v", err)
		}
		if err := sess.SendLine(ans); err != nil {
			t.Fatalf("SendLine: %v", err)
		}
		if _, err := sess.ExpectRegexp(ctx, regexp.MustCompile(`[^\n]+:\s*$`)); err != nil {
			t.Fatalf("expect unexpected prompt: %v", err)
		}
		_, err = responder.nextAnswer(sess.Transcript())
		if err == nil || !strings.Contains(err.Error(), "unexpected wizard prompt") {
			t.Fatalf("expected unexpected wizard prompt error, got %v", err)
		}
	})
}
