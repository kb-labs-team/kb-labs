package diag

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestCollectFailureCardsEmptyMissingAndPassing(t *testing.T) {
	// Missing directory returns 0 cards and no error.
	missing := filepath.Join(t.TempDir(), "does-not-exist")
	md, count, err := RenderFailureSummaryFromDir(missing)
	if err != nil {
		t.Fatalf("missing dir returned error: %v", err)
	}
	if count != 0 || md != "" {
		t.Fatalf("expected 0 cards / empty markdown for missing dir, got count=%d md=%q", count, md)
	}

	// Empty directory returns 0 cards and no error.
	empty := t.TempDir()
	md, count, err = RenderFailureSummaryFromDir(empty)
	if err != nil {
		t.Fatalf("empty dir returned error: %v", err)
	}
	if count != 0 || md != "" {
		t.Fatalf("expected 0 cards / empty markdown for empty dir, got count=%d md=%q", count, md)
	}

	// Passing-only diagnostic bundle returns 0 cards and empty Markdown.
	reportDir := t.TempDir()
	t0 := time.Date(2026, 12, 10, 9, 0, 0, 0, time.UTC)
	if _, _, err := WriteBundle(BundleInput{
		ReportDir:  reportDir,
		RunID:      "run-pass",
		StepName:   "Healthy step",
		ClaimIDs:   []string{"S-001.1"},
		Status:     "PASS",
		StartedAt:  t0,
		FinishedAt: t0.Add(250 * time.Millisecond),
	}); err != nil {
		t.Fatalf("WriteBundle: %v", err)
	}
	md, count, err = RenderFailureSummaryFromDir(reportDir)
	if err != nil {
		t.Fatalf("passing dir returned error: %v", err)
	}
	if count != 0 || md != "" {
		t.Fatalf("expected 0 cards / empty markdown for passing bundle, got count=%d md=%q", count, md)
	}

	// File path instead of directory returns an error.
	filePath := filepath.Join(t.TempDir(), "not-a-dir.txt")
	if err := os.WriteFile(filePath, []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := CollectFailureCards(filePath); err == nil {
		t.Fatalf("expected error when reportDir is a regular file")
	}
}

func TestFailureCardExtractsADR0049EnvelopeAndSelectsLastInvocation(t *testing.T) {
	reportDir := t.TempDir()
	t0 := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)
	envelope := `{"error":{"code":"KB_RESTART_WORK_IN_FLIGHT","message":"Host restart refused while 2 jobs are active","hint":"Wait for active jobs to finish or pass --force"}}`

	_, _, err := WriteBundle(BundleInput{
		ReportDir:    reportDir,
		RunID:        "run-1",
		StepName:     "Restart host during flight",
		StepSlug:     "restart-host",
		ClaimIDs:     []string{"S-042.1", "S-042.2"},
		Status:       "FAIL",
		ErrorMessage: "restart command exited 2",
		StartedAt:    t0,
		FinishedAt:   t0.Add(1500 * time.Millisecond),
		Invocations: []InvocationRecord{
			{
				Command:    "kb",
				Argv:       []string{"kb", "probe", "--json"},
				StartedAt:  t0,
				FinishedAt: t0.Add(200 * time.Millisecond),
				ExitCode:   1,
				Stderr:     "stale probe failure",
			},
			{
				Command:    "kb",
				Argv:       []string{"kb", "host", "restart", "--json"},
				StartedAt:  t0.Add(time.Second),
				FinishedAt: t0.Add(1500 * time.Millisecond),
				ExitCode:   2,
				Stdout:     "starting restart...\n" + envelope + "\n",
				Stderr:     "failed cleanly",
			},
		},
	})
	if err != nil {
		t.Fatalf("WriteBundle: %v", err)
	}

	cards, err := CollectFailureCards(reportDir)
	if err != nil {
		t.Fatalf("CollectFailureCards: %v", err)
	}
	if len(cards) != 1 {
		t.Fatalf("expected 1 card, got %d: %+v", len(cards), cards)
	}
	card := cards[0]
	if card.Kind != CardKindStep {
		t.Errorf("kind=%q want %q", card.Kind, CardKindStep)
	}
	if card.Invocation == nil {
		t.Fatalf("expected invocation excerpt")
	}
	if card.Invocation.ExitCode != 2 {
		t.Errorf("exitCode=%d want 2", card.Invocation.ExitCode)
	}
	if card.Invocation.ErrorEnvelope == nil {
		t.Fatalf("expected parsed ADR-0049 error envelope")
	}
	if card.Invocation.ErrorEnvelope.Code != "KB_RESTART_WORK_IN_FLIGHT" {
		t.Errorf("code=%q want KB_RESTART_WORK_IN_FLIGHT", card.Invocation.ErrorEnvelope.Code)
	}
	if !strings.Contains(card.Invocation.ErrorEnvelope.Hint, "Wait for active jobs") {
		t.Errorf("unexpected hint: %q", card.Invocation.ErrorEnvelope.Hint)
	}

	md := RenderFailureSummaryMarkdown(cards)
	for _, want := range []string{
		"## Journey Failures (1)",
		"Restart host during flight",
		"S-042.1",
		"S-042.2",
		"1500ms",
		"KB_RESTART_WORK_IN_FLIGHT",
		"Wait for active jobs to finish or pass --force",
		"kb host restart --json",
		"exit `2`",
		"diag/run-1/restart-host",
	} {
		if !strings.Contains(md, want) {
			t.Errorf("rendered markdown missing %q:\n%s", want, md)
		}
	}

	// Verify lastAny (exit 0 returning unexpected payload) wins over an earlier stale non-zero invocation.
	reportDir2 := t.TempDir()
	_, _, err = WriteBundle(BundleInput{
		ReportDir:    reportDir2,
		RunID:        "run-last-any",
		StepName:     "Assertion failed on final exit-0 command",
		StepSlug:     "final-exit-zero",
		Status:       "FAIL",
		ErrorMessage: "expected field missing",
		StartedAt:    t0,
		FinishedAt:   t0.Add(time.Second),
		Invocations: []InvocationRecord{
			{
				Command:  "kb",
				Argv:     []string{"kb", "stale-check"},
				ExitCode: 1,
				Stderr:   "expected non-zero earlier check",
			},
			{
				Command:  "kb",
				Argv:     []string{"kb", "project", "show", "--json"},
				ExitCode: 0,
				Stdout:   `{"ok":true,"data":{"project":{"path":"/tmp/x"}}}`,
			},
		},
	})
	if err != nil {
		t.Fatalf("WriteBundle lastAny: %v", err)
	}
	cards2, err := CollectFailureCards(reportDir2)
	if err != nil {
		t.Fatalf("CollectFailureCards lastAny: %v", err)
	}
	if len(cards2) != 1 || cards2[0].Invocation == nil {
		t.Fatalf("expected 1 invocation card, got %+v", cards2)
	}
	if cards2[0].Invocation.ExitCode != 0 || !strings.Contains(cards2[0].Invocation.StdoutExcerpt, `"path":"/tmp/x"`) {
		t.Fatalf("expected final exit-0 invocation selected over stale non-zero, got %+v", cards2[0].Invocation)
	}
}

func TestFailureCardExtractsDirectEmbeddedADR0049Envelope(t *testing.T) {
	reportDir := t.TempDir()
	t0 := time.Date(2026, 12, 11, 10, 5, 0, 0, time.UTC)
	direct := `{"code":"KB_INSTALL_PORT_IN_USE","message":"Port 5050 is occupied","hint":"Stop the conflicting process"}`

	_, _, err := WriteBundle(BundleInput{
		ReportDir:  reportDir,
		RunID:      "run-direct",
		StepName:   "Direct envelope",
		Status:     "FAIL",
		StartedAt:  t0,
		FinishedAt: t0.Add(time.Second),
		Invocations: []InvocationRecord{
			{
				Command:  "kb",
				Argv:     []string{"kb", "install"},
				ExitCode: 1,
				Stderr:   "preflight failed\n" + direct + "\n",
			},
		},
	})
	if err != nil {
		t.Fatalf("WriteBundle: %v", err)
	}

	cards, err := CollectFailureCards(reportDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(cards) != 1 || cards[0].Invocation == nil || cards[0].Invocation.ErrorEnvelope == nil {
		t.Fatalf("expected direct envelope card, got %+v", cards)
	}
	if got := cards[0].Invocation.ErrorEnvelope.Code; got != "KB_INSTALL_PORT_IN_USE" {
		t.Errorf("code=%q want KB_INSTALL_PORT_IN_USE", got)
	}
}

func TestFailureCardHostWindowFiltersOnlyErrorAndFatal(t *testing.T) {
	reportDir := t.TempDir()
	hostState := t.TempDir()
	t0 := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)

	var lines []string
	lines = append(lines,
		fmt.Sprintf(`{"level":"info","time":%d,"msg":"noise info"}`, t0.Add(100*time.Millisecond).UnixMilli()),
		fmt.Sprintf(`{"level":30,"time":%d,"msg":"noise numeric info"}`, t0.Add(200*time.Millisecond).UnixMilli()),
		fmt.Sprintf(`{"level":"warn","time":%d,"msg":"noise warn"}`, t0.Add(300*time.Millisecond).UnixMilli()),
		fmt.Sprintf(`{"level":40,"time":%d,"msg":"noise numeric warn"}`, t0.Add(400*time.Millisecond).UnixMilli()),
	)
	for i := 1; i <= 10; i++ {
		ts := t0.Add(time.Duration(500+i*10) * time.Millisecond).UnixMilli()
		switch i % 4 {
		case 0:
			lines = append(lines, fmt.Sprintf(`{"level":"error","time":%d,"msg":"err-str-%d"}`, ts, i))
		case 1:
			lines = append(lines, fmt.Sprintf(`{"level":"FATAL","time":%d,"msg":"fatal-str-%d"}`, ts, i))
		case 2:
			lines = append(lines, fmt.Sprintf(`{"level":50,"time":%d,"msg":"err-num-%d"}`, ts, i))
		case 3:
			lines = append(lines, fmt.Sprintf(`{"level":60,"time":%d,"msg":"fatal-num-%d"}`, ts, i))
		}
	}
	if err := os.WriteFile(filepath.Join(hostState, "host.jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostState, "host.log"), []byte("residue should be ignored\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, _, err := WriteBundle(BundleInput{
		ReportDir:    reportDir,
		RunID:        "run-win",
		StepName:     "Host window errors",
		Status:       "FAIL",
		StartedAt:    t0,
		FinishedAt:   t0.Add(2 * time.Second),
		HostStateDir: hostState,
	}); err != nil {
		t.Fatal(err)
	}

	cards, err := CollectFailureCards(reportDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(cards) != 1 {
		t.Fatalf("expected 1 card, got %d", len(cards))
	}
	card := cards[0]
	if len(card.HostErrors) != 8 {
		t.Fatalf("expected 8 most recent error/fatal lines, got %d: %v", len(card.HostErrors), card.HostErrors)
	}
	if len(card.HostResidue) != 0 {
		t.Errorf("expected no residue fallback when host errors exist, got %v", card.HostResidue)
	}
	joined := strings.Join(card.HostErrors, "\n")
	for _, noise := range []string{"noise info", "noise numeric info", "noise warn", "noise numeric warn", "fatal-str-1", "err-num-2"} {
		if strings.Contains(joined, noise) {
			t.Errorf("unexpected line %q in host errors:\n%s", noise, joined)
		}
	}
	for _, want := range []string{"fatal-num-3", "err-str-4", "fatal-str-5", "err-num-6", "fatal-num-7", "err-str-8", "fatal-str-9", "err-num-10"} {
		if !strings.Contains(joined, want) {
			t.Errorf("missing expected line %q in host errors:\n%s", want, joined)
		}
	}
}

func TestFailureCardResidueFallback(t *testing.T) {
	reportDir := t.TempDir()
	t0 := time.Date(2026, 12, 13, 8, 0, 0, 0, time.UTC)

	// Case 1: host-window.jsonl absent.
	hostNoWin := t.TempDir()
	var residueLines []string
	for i := 1; i <= 20; i++ {
		residueLines = append(residueLines, fmt.Sprintf("residue line %02d", i))
	}
	if err := os.WriteFile(filepath.Join(hostNoWin, "host.log"), []byte(strings.Join(residueLines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := WriteBundle(BundleInput{
		ReportDir:    reportDir,
		RunID:        "run-res",
		StepName:     "No window file",
		StepSlug:     "no-window",
		Status:       "FAIL",
		StartedAt:    t0,
		FinishedAt:   t0.Add(time.Second),
		HostStateDir: hostNoWin,
	}); err != nil {
		t.Fatal(err)
	}

	// Case 2: host-window.jsonl present with only INFO/WARN lines.
	hostInfoOnly := t.TempDir()
	infoLog := fmt.Sprintf(`{"level":"info","time":%d,"msg":"all quiet"}`+"\n", t0.Add(500*time.Millisecond).UnixMilli())
	if err := os.WriteFile(filepath.Join(hostInfoOnly, "host.jsonl"), []byte(infoLog), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostInfoOnly, "host.log"), []byte("fallback after info-only window\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := WriteBundle(BundleInput{
		ReportDir:    reportDir,
		RunID:        "run-res",
		StepName:     "Info only window",
		StepSlug:     "info-window",
		Status:       "FAIL",
		StartedAt:    t0.Add(2 * time.Second),
		FinishedAt:   t0.Add(3 * time.Second),
		HostStateDir: hostInfoOnly,
	}); err != nil {
		t.Fatal(err)
	}

	cards, err := CollectFailureCards(reportDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(cards) != 2 {
		t.Fatalf("expected 2 cards, got %d", len(cards))
	}
	if len(cards[0].HostResidue) != 15 {
		t.Fatalf("expected last 15 residue lines, got %d: %v", len(cards[0].HostResidue), cards[0].HostResidue)
	}
	if cards[0].HostResidue[0] != "residue line 06" || cards[0].HostResidue[14] != "residue line 20" {
		t.Errorf("unexpected residue window: first=%q last=%q", cards[0].HostResidue[0], cards[0].HostResidue[14])
	}
	if len(cards[1].HostResidue) != 1 || cards[1].HostResidue[0] != "fallback after info-only window" {
		t.Errorf("expected residue fallback on info-only window, got %v", cards[1].HostResidue)
	}
}

func TestHostDossierDetectionAndDeduplication(t *testing.T) {
	reportDir := t.TempDir()

	// Standalone unreferenced host dossier should be reported.
	dossierDir := filepath.Join(reportDir, "host-dossier")
	if err := os.MkdirAll(dossierDir, 0o750); err != nil {
		t.Fatal(err)
	}
	ports, _ := json.Marshal(map[string]any{
		"ports":       []int{5050, 5051},
		"hostPort":    5050,
		"gatewayPort": 5051,
		"baseUrl":     "http://127.0.0.1:5050",
		"healthUrl":   "http://127.0.0.1:5050/health",
	})
	if err := os.WriteFile(filepath.Join(dossierDir, "ports.json"), ports, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dossierDir, "host.log"), []byte("booting\nFATAL bind EADDRINUSE 5050\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Referenced dossier should be skipped to avoid duplicating an existing step card.
	refDossierDir := filepath.Join(reportDir, "ref-dossier")
	if err := os.MkdirAll(refDossierDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(refDossierDir, "ports.json"), ports, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(refDossierDir, "host.log"), []byte("referenced log\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := WriteBundle(BundleInput{
		ReportDir:    reportDir,
		RunID:        "run-ref",
		StepName:     "Boot failed",
		Status:       "FAIL",
		ErrorMessage: fmt.Sprintf("managed host failed (dossier=%s)", refDossierDir),
		StartedAt:    time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC),
		FinishedAt:   time.Date(2026, 12, 14, 10, 0, 2, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}

	cards, err := CollectFailureCards(reportDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(cards) != 2 {
		t.Fatalf("expected 2 cards (1 step + 1 unreferenced dossier), got %d: %+v", len(cards), cards)
	}
	if cards[0].Kind != CardKindStep {
		t.Errorf("expected step card first, got %q", cards[0].Kind)
	}
	dossier := cards[1]
	if dossier.Kind != CardKindHostDossier {
		t.Errorf("expected host-dossier kind, got %q", dossier.Kind)
	}
	if !strings.Contains(dossier.PortsSummary, "hostPort=5050") || !strings.Contains(dossier.PortsSummary, "gatewayPort=5051") {
		t.Errorf("unexpected ports summary: %q", dossier.PortsSummary)
	}
	md := RenderFailureSummaryMarkdown(cards)
	if !strings.Contains(md, "host-dossier") || !strings.Contains(md, "EADDRINUSE 5050") {
		t.Errorf("dossier details missing from markdown:\n%s", md)
	}
	if strings.Contains(md, "referenced log") {
		t.Errorf("referenced dossier should have been skipped:\n%s", md)
	}
}

func TestFailureSummaryRedactsSecretsDefensively(t *testing.T) {
	cards := []FailureCard{
		{
			Kind:       CardKindStep,
			StepName:   "Auth failure",
			StepSlug:   "auth-failure",
			Status:     "FAIL",
			BundlePath: "diag/run-sec/auth-failure",
			Error:      "request failed with Authorization: Bearer top-secret-bearer-token-123 and password=super-secret-pw",
			Invocation: &InvocationExcerpt{
				Command:  "kb",
				Argv:     []string{"kb", "login", "--token", "flag-secret-tok-999", "--password=inline-secret-pw-888"},
				ExitCode: 1,
				ErrorEnvelope: &ErrorEnvelopeExcerpt{
					Code:    "KB_AUTH_DENIED",
					Message: "rejected token=msg-secret-777",
					Hint:    "check --api-key hint-secret-666",
				},
				StderrExcerpt: "Authorization: Bearer stderr-bearer-555\npostgres://admin:dbpass444@db.internal:5432/kb",
			},
			HostResidue: []string{
				`{"token":"json-secret-333","msg":"unauthorized"}`,
			},
		},
	}

	md := RenderFailureSummaryMarkdown(cards)
	secrets := []string{
		"top-secret-bearer-token-123",
		"super-secret-pw",
		"flag-secret-tok-999",
		"inline-secret-pw-888",
		"msg-secret-777",
		"hint-secret-666",
		"stderr-bearer-555",
		"dbpass444",
		"json-secret-333",
	}
	for _, secret := range secrets {
		if strings.Contains(md, secret) {
			t.Errorf("secret %q leaked into rendered markdown:\n%s", secret, md)
		}
	}
	if !strings.Contains(md, Redacted) {
		t.Errorf("expected %q marker in rendered markdown:\n%s", Redacted, md)
	}
}

func TestFailureCardsDeterministicSortAndTruncationCap(t *testing.T) {
	reportDir := t.TempDir()
	t1 := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	t2 := t1.Add(10 * time.Second)

	write := func(runID, slug string, ts time.Time) {
		t.Helper()
		if _, _, err := WriteBundle(BundleInput{
			ReportDir:  reportDir,
			RunID:      runID,
			StepName:   slug,
			StepSlug:   slug,
			Status:     "FAIL",
			StartedAt:  ts,
			FinishedAt: ts.Add(time.Second),
		}); err != nil {
			t.Fatal(err)
		}
	}
	write("r2", "zeta", t1)
	write("r1", "alpha", t2)
	write("r1", "beta", t1)
	write("r1", "beta", t1) // same slug, same run -> overwrites same path

	// Add a duplicate slug under another run with identical StartedAt to verify BundlePath tiebreak.
	write("r3", "beta", t1)

	cards, err := CollectFailureCards(reportDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(cards) != 4 {
		t.Fatalf("expected 4 cards, got %d", len(cards))
	}
	gotOrder := []string{
		cards[0].BundlePath,
		cards[1].BundlePath,
		cards[2].BundlePath,
		cards[3].BundlePath,
	}
	wantOrder := []string{
		"diag/r1/beta",
		"diag/r3/beta",
		"diag/r2/zeta",
		"diag/r1/alpha",
	}
	for i := range wantOrder {
		if gotOrder[i] != wantOrder[i] {
			t.Errorf("order[%d]=%q want %q (full=%v)", i, gotOrder[i], wantOrder[i], gotOrder)
		}
	}

	// Build many large cards to verify total Markdown output stays capped cleanly.
	var many []FailureCard
	bigLine := strings.Repeat("x", 1200)
	for i := 0; i < 60; i++ {
		many = append(many, FailureCard{
			Kind:       CardKindStep,
			StepName:   fmt.Sprintf("Failure %02d", i),
			StepSlug:   fmt.Sprintf("failure-%02d", i),
			Status:     "FAIL",
			BundlePath: fmt.Sprintf("diag/big/failure-%02d", i),
			Error:      "step failed",
			Invocation: &InvocationExcerpt{
				Command:       "kb",
				ExitCode:      1,
				StderrExcerpt: bigLine,
				StdoutExcerpt: bigLine,
			},
		})
	}
	md := RenderFailureSummaryMarkdown(many)
	if len(md) > maxSummaryMarkdownBytes {
		t.Errorf("rendered markdown exceeded cap: len=%d cap=%d", len(md), maxSummaryMarkdownBytes)
	}
	if !strings.Contains(md, "**Truncated:**") {
		t.Errorf("expected truncation notice in capped markdown")
	}
}
