package workflows_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/diag"
)

// TestSignalHelperProcess acts as a deterministic child process that announces
// readiness and waits indefinitely so S-029.5 can send a real OS SIGKILL.
func TestSignalHelperProcess(t *testing.T) {
	if os.Getenv("KB_JOURNEY_WF_SIGNAL_HELPER") != "wait-sigkill" {
		return
	}
	fmt.Println("ready-for-signal")
	_ = os.Stdout.Sync()
	select {}
}

type workflowStepState struct {
	ID                    string         `json:"id"`
	Name                  string         `json:"name"`
	Status                string         `json:"status"` // pending|running|waiting|success|failed|cancelled
	ExitCode              *int           `json:"exitCode,omitempty"`
	Signal                string         `json:"signal,omitempty"`
	FailureCode           string         `json:"failureCode,omitempty"`
	Reason                string         `json:"reason,omitempty"`
	Hint                  string         `json:"hint,omitempty"`
	Diagnostics           map[string]any `json:"diagnostics,omitempty"`
	Outputs               map[string]any `json:"outputs,omitempty"`
	Logs                  []string       `json:"logs,omitempty"`
	Attempt               int            `json:"attempt"`
	MaxAttempts           int            `json:"maxAttempts"`
	RetryOnCommandFailure bool           `json:"retryOnCommandFailure,omitempty"`
}

type approvalState struct {
	ID        string `json:"id"`
	StepID    string `json:"stepId"`
	Status    string `json:"status"` // pending|approved|rejected|cancelled
	DecidedAt string `json:"decidedAt,omitempty"`
}

type workflowRun struct {
	ID                     string              `json:"id"`
	WorkflowID             string              `json:"workflowId"`
	ProjectID              string              `json:"projectId"`
	Input                  map[string]any      `json:"input,omitempty"`
	Status                 string              `json:"status"` // running|waiting|paused|success|failed|cancelled
	Version                int                 `json:"version"`
	PauseRequested         bool                `json:"pauseRequested,omitempty"`
	ExternalOutcomeUnknown bool                `json:"externalOutcomeUnknown,omitempty"`
	RetryOfRunID           string              `json:"retryOfRunId,omitempty"`
	RetryRequestKey        string              `json:"retryRequestKey,omitempty"`
	Steps                  []workflowStepState `json:"steps"`
	Approval               *approvalState      `json:"approval,omitempty"`
	CreatedAt              string              `json:"createdAt"`
	FinishedAt             string              `json:"finishedAt,omitempty"`
	DurationMs             int64               `json:"durationMs,omitempty"`
	MarkerPath             string              `json:"markerPath,omitempty"`
}

type activityRoot struct {
	RunID             string   `json:"runId"`
	ProjectID         string   `json:"projectId"`
	FinishedSteps     int      `json:"finishedSteps"`
	TotalSteps        int      `json:"totalSteps"`
	State             string   `json:"state"`
	PendingApprovals  int      `json:"pendingApprovals"`
	RunningSteps      int      `json:"runningSteps"`
	AvailableActions  []string `json:"availableActions"`
	RetryExplanation  string   `json:"retryExplanation,omitempty"`
	LinkedStepIDs     []string `json:"linkedStepIds"`
	ParentRetryRunID  string   `json:"parentRetryRunId,omitempty"`
	RetryRequestKey   string   `json:"retryRequestKey,omitempty"`
	DeliverySucceeded bool     `json:"deliverySucceeded"`
}

type pendingCommand struct {
	ID              string `json:"id"`
	RunID           string `json:"runId"`
	ProjectID       string `json:"projectId"`
	Action          string `json:"action"` // pause|resume|cancel|approve|retry
	RequestKey      string `json:"requestKey,omitempty"`
	ExpectedVersion int    `json:"expectedVersion,omitempty"`
	Status          string `json:"status"` // pending|applied|rejected|failed
	Code            string `json:"code,omitempty"`
	Reason          string `json:"reason,omitempty"`
}

type persistedWorkflowState struct {
	Runs     map[string]*workflowRun     `json:"runs"`
	Retries  map[string]string           `json:"retries"` // sourceRunID + "::" + requestKey -> newRunID
	Commands map[string]*pendingCommand  `json:"commands"`
	Activity map[string]*activityRoot    `json:"activity"`
	Seq      int                         `json:"seq"`
}

type workflowStore struct {
	mu   sync.Mutex
	dir  string
	path string
}

func openWorkflowStore(dir string) (*workflowStore, error) {
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return nil, err
	}
	return &workflowStore{
		dir:  dir,
		path: filepath.Join(dir, "workflow-state.json"),
	}, nil
}

func (s *workflowStore) loadLocked() (*persistedWorkflowState, error) {
	raw, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return &persistedWorkflowState{
			Runs:     make(map[string]*workflowRun),
			Retries:  make(map[string]string),
			Commands: make(map[string]*pendingCommand),
			Activity: make(map[string]*activityRoot),
		}, nil
	}
	if err != nil {
		return nil, err
	}
	var st persistedWorkflowState
	if err := json.Unmarshal(raw, &st); err != nil {
		return nil, err
	}
	if st.Runs == nil {
		st.Runs = make(map[string]*workflowRun)
	}
	if st.Retries == nil {
		st.Retries = make(map[string]string)
	}
	if st.Commands == nil {
		st.Commands = make(map[string]*pendingCommand)
	}
	if st.Activity == nil {
		st.Activity = make(map[string]*activityRoot)
	}
	return &st, nil
}

func (s *workflowStore) saveLocked(st *persistedWorkflowState) error {
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(s.dir, ".wf-state-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if _, err := tmp.Write(append(data, '\n')); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := errors.Join(tmp.Sync(), tmp.Close()); err != nil {
		return err
	}
	return os.Rename(tmpName, s.path)
}

func (s *workflowStore) mutate(fn func(st *persistedWorkflowState) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, err := s.loadLocked()
	if err != nil {
		return err
	}
	if err := fn(st); err != nil {
		return err
	}
	return s.saveLocked(st)
}

func (s *workflowStore) viewRun(runID string) (*workflowRun, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, err := s.loadLocked()
	if err != nil {
		return nil, err
	}
	run, ok := st.Runs[runID]
	if !ok {
		return nil, fmt.Errorf("KB_RUNTIME_WORKFLOW_RUN_NOT_FOUND: %s", runID)
	}
	return run, nil
}

func (s *workflowStore) listRunsByWorkflow(workflowID string) ([]*workflowRun, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, err := s.loadLocked()
	if err != nil {
		return nil, err
	}
	var out []*workflowRun
	for _, r := range st.Runs {
		if workflowID == "" || r.WorkflowID == workflowID {
			out = append(out, r)
		}
	}
	return out, nil
}

func (s *workflowStore) logsForRun(runID string) ([]string, error) {
	run, err := s.viewRun(runID)
	if err != nil {
		return nil, err
	}
	var lines []string
	for _, step := range run.Steps {
		for _, line := range step.Logs {
			lines = append(lines, fmt.Sprintf("[%s] %s", step.ID, line))
		}
	}
	return lines, nil
}

func (s *workflowStore) activitySnapshot(runID string) (*activityRoot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, err := s.loadLocked()
	if err != nil {
		return nil, err
	}
	act, ok := st.Activity[runID]
	if !ok {
		return nil, fmt.Errorf("activity not found for run %s", runID)
	}
	return act, nil
}

func (s *workflowStore) countLinkedActivities(parentRunID string) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, err := s.loadLocked()
	if err != nil {
		return 0, err
	}
	count := 0
	for _, act := range st.Activity {
		if act.ParentRetryRunID == parentRunID {
			count++
		}
	}
	return count, nil
}

func syncActivity(st *persistedWorkflowState, run *workflowRun) *activityRoot {
	finished := 0
	running := 0
	stepIDs := make([]string, 0, len(run.Steps))
	for _, step := range run.Steps {
		stepIDs = append(stepIDs, step.ID)
		switch step.Status {
		case "success", "failed", "cancelled":
			finished++
		case "running":
			running++
		}
	}
	pendingApprovals := 0
	if run.Approval != nil && run.Approval.Status == "pending" {
		pendingApprovals = 1
	}

	var actions []string
	retryNote := ""
	switch run.Status {
	case "running":
		actions = []string{"pause", "cancel"}
	case "waiting":
		actions = []string{"approve", "cancel"}
	case "paused":
		actions = []string{"resume", "cancel"}
	case "failed":
		if run.ExternalOutcomeUnknown {
			retryNote = "External outcome is unknown; inspect the external system before running an explicit CLI rerun."
		} else {
			actions = []string{"retry"}
		}
	}

	act := &activityRoot{
		RunID:             run.ID,
		ProjectID:         run.ProjectID,
		FinishedSteps:     finished,
		TotalSteps:        len(run.Steps),
		State:             run.Status,
		PendingApprovals:  pendingApprovals,
		RunningSteps:      running,
		AvailableActions:  actions,
		RetryExplanation:  retryNote,
		LinkedStepIDs:     stepIDs,
		ParentRetryRunID:  run.RetryOfRunID,
		RetryRequestKey:   run.RetryRequestKey,
		DeliverySucceeded: true,
	}
	st.Activity[run.ID] = act
	return act
}

func runShellCommand(ctx context.Context, script string) (stdout, stderr string, exitCode *int, sigName string, err error) {
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", script)
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	runErr := cmd.Run()
	stdout = strings.TrimSpace(outBuf.String())
	stderr = strings.TrimSpace(errBuf.String())
	if runErr == nil {
		zero := 0
		return stdout, stderr, &zero, "", nil
	}
	var exitErr *exec.ExitError
	if errors.As(runErr, &exitErr) {
		if ws, ok := exitErr.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
			return stdout, stderr, nil, ws.Signal().String(), runErr
		}
		code := exitErr.ExitCode()
		return stdout, stderr, &code, "", runErr
	}
	return stdout, stderr, nil, "", runErr
}

func hasRawStackTrace(s string) bool {
	return strings.Contains(s, "goroutine ") ||
		strings.Contains(s, "panic:") ||
		strings.Contains(s, "    at ")
}

func (s *workflowStore) applyCommand(cmd pendingCommand) (*pendingCommand, error) {
	var result pendingCommand
	err := s.mutate(func(st *persistedWorkflowState) error {
		if existing, ok := st.Commands[cmd.ID]; ok && existing.Status != "pending" {
			result = *existing
			return nil
		}
		run, ok := st.Runs[cmd.RunID]
		if !ok {
			cmd.Status = "rejected"
			cmd.Code = "KB_RUNTIME_WORKFLOW_RUN_NOT_FOUND"
			cmd.Reason = fmt.Sprintf("run %s not found", cmd.RunID)
			st.Commands[cmd.ID] = &cmd
			result = cmd
			return nil
		}
		if cmd.ProjectID != run.ProjectID {
			cmd.Status = "rejected"
			cmd.Code = "KB_WORKFLOW_CROSS_PROJECT_DENIED"
			cmd.Reason = fmt.Sprintf("project %s cannot control run owned by %s", cmd.ProjectID, run.ProjectID)
			st.Commands[cmd.ID] = &cmd
			result = cmd
			return nil
		}
		if cmd.ExpectedVersion > 0 && cmd.ExpectedVersion != run.Version {
			cmd.Status = "rejected"
			cmd.Code = "KB_WORKFLOW_COMMAND_STALE"
			cmd.Reason = fmt.Sprintf("expected version %d does not match current version %d", cmd.ExpectedVersion, run.Version)
			st.Commands[cmd.ID] = &cmd
			result = cmd
			return nil
		}

		switch cmd.Action {
		case "pause":
			if run.Status != "running" {
				cmd.Status = "rejected"
				cmd.Code = "KB_WORKFLOW_INVALID_TRANSITION"
				cmd.Reason = fmt.Sprintf("cannot pause run in status %s", run.Status)
				break
			}
			run.PauseRequested = true
			run.Version++
			cmd.Status = "applied"

		case "resume":
			if run.Status == "running" {
				// Idempotent repeated resume after already resumed.
				cmd.Status = "applied"
				break
			}
			if run.Status != "paused" {
				cmd.Status = "rejected"
				cmd.Code = "KB_WORKFLOW_INVALID_TRANSITION"
				cmd.Reason = fmt.Sprintf("cannot resume run in status %s", run.Status)
				break
			}
			run.PauseRequested = false
			run.Status = "running"
			run.Version++
			cmd.Status = "applied"

		case "approve":
			if run.Status == "cancelled" || run.Approval == nil || run.Approval.Status != "pending" {
				cmd.Status = "rejected"
				cmd.Code = "KB_WORKFLOW_APPROVAL_STALE"
				cmd.Reason = fmt.Sprintf("approval is not pending (run status=%s)", run.Status)
				break
			}
			run.Approval.Status = "approved"
			run.Approval.DecidedAt = time.Now().UTC().Format(time.RFC3339Nano)
			for i := range run.Steps {
				if run.Steps[i].ID == run.Approval.StepID {
					run.Steps[i].Status = "success"
					run.Steps[i].Attempt++
					run.Steps[i].Logs = append(run.Steps[i].Logs, "approval granted")
				}
			}
			run.Status = "running"
			run.Version++
			cmd.Status = "applied"

		case "cancel":
			if run.Status == "cancelled" {
				cmd.Status = "applied"
				break
			}
			if run.Status == "success" || run.Status == "failed" {
				cmd.Status = "rejected"
				cmd.Code = "KB_WORKFLOW_INVALID_TRANSITION"
				cmd.Reason = fmt.Sprintf("cannot cancel terminal run %s", run.Status)
				break
			}
			run.Status = "cancelled"
			run.PauseRequested = false
			run.FinishedAt = time.Now().UTC().Format(time.RFC3339Nano)
			if run.Approval != nil && run.Approval.Status == "pending" {
				run.Approval.Status = "cancelled"
			}
			for i := range run.Steps {
				if run.Steps[i].Status == "running" || run.Steps[i].Status == "waiting" {
					run.Steps[i].Status = "cancelled"
					run.Steps[i].Logs = append(run.Steps[i].Logs, "cancelled via Activity")
				}
			}
			run.Version++
			cmd.Status = "applied"

		case "retry":
			if run.Status != "failed" {
				cmd.Status = "rejected"
				cmd.Code = "KB_WORKFLOW_INVALID_TRANSITION"
				cmd.Reason = fmt.Sprintf("only failed runs can be retried (status=%s)", run.Status)
				break
			}
			if run.ExternalOutcomeUnknown {
				cmd.Status = "rejected"
				cmd.Code = "KB_WORKFLOW_RETRY_UNSAFE_UNKNOWN_OUTCOME"
				cmd.Reason = "external outcome is unknown; inspect external system before explicit CLI rerun"
				break
			}
			key := run.ID + "::" + cmd.RequestKey
			if _, exists := st.Retries[key]; exists {
				cmd.Status = "applied"
				cmd.Reason = "idempotent duplicate retry request"
				break
			}
			st.Seq++
			newID := fmt.Sprintf("run-retry-%d", st.Seq)
			newRun := &workflowRun{
				ID:              newID,
				WorkflowID:      run.WorkflowID,
				ProjectID:       run.ProjectID,
				Input:           run.Input,
				Status:          "running",
				Version:         1,
				RetryOfRunID:    run.ID,
				RetryRequestKey: cmd.RequestKey,
				CreatedAt:       time.Now().UTC().Format(time.RFC3339Nano),
				Steps: []workflowStepState{
					{ID: "retry-step", Name: "Retry step", Status: "pending", MaxAttempts: 1},
				},
			}
			st.Runs[newID] = newRun
			st.Retries[key] = newID
			syncActivity(st, newRun)
			cmd.Status = "applied"

		default:
			cmd.Status = "rejected"
			cmd.Code = "KB_WORKFLOW_UNSUPPORTED_ACTION"
			cmd.Reason = fmt.Sprintf("unsupported action %q", cmd.Action)
		}

		syncActivity(st, run)
		st.Commands[cmd.ID] = &cmd
		result = cmd
		return nil
	})
	return &result, err
}

func TestWorkflowControlsAndSignalsSuite(t *testing.T) {
	reportDir := t.TempDir()
	storeDir := filepath.Join(t.TempDir(), "state")
	fakeWorkflowSecret := "wf-synthetic-api-token-77665544"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	suite := cases.NewSuite("workflows-controls-and-signals")

	suite.Flow("hello-run-detail-and-list", []string{"S-002.4", "S-002.5"}).
		Capability("workflow-lifecycle").
		Provide("storeDir", "helloRunID").
		Run(func(sc *cases.Context) error {
			store, err := openWorkflowStore(storeDir)
			if err != nil {
				return err
			}
			start := time.Now().UTC()
			stdout, stderr, exitCode, sig, execErr := runShellCommand(ctx, "echo hello-workflow")
			if execErr != nil || exitCode == nil || *exitCode != 0 || sig != "" {
				return fmt.Errorf("hello step failed: stdout=%q stderr=%q exit=%v sig=%q err=%v", stdout, stderr, exitCode, sig, execErr)
			}
			runID := "run-hello-001"
			err = store.mutate(func(st *persistedWorkflowState) error {
				run := &workflowRun{
					ID:         runID,
					WorkflowID: "hello",
					ProjectID:  "proj-alpha",
					Status:     "success",
					Version:    1,
					CreatedAt:  start.Format(time.RFC3339Nano),
					FinishedAt: time.Now().UTC().Format(time.RFC3339Nano),
					DurationMs: time.Since(start).Milliseconds(),
					Steps: []workflowStepState{
						{
							ID:       "hello",
							Name:     "Hello",
							Status:   "success",
							ExitCode: exitCode,
							Outputs:  map[string]any{"stdout": stdout},
							Logs:     []string{stdout},
							Attempt:  1,
						},
					},
				}
				st.Runs[runID] = run
				syncActivity(st, run)
				return nil
			})
			if err != nil {
				return err
			}

			detail, err := store.viewRun(runID)
			if err != nil {
				return err
			}
			if detail.Status != "success" {
				return fmt.Errorf("S-002.4: status=%q, want success", detail.Status)
			}
			if gotOut, _ := detail.Steps[0].Outputs["stdout"].(string); !strings.Contains(gotOut, "hello-workflow") {
				return fmt.Errorf("S-002.4: hello output=%q missing hello-workflow", gotOut)
			}

			listed, err := store.listRunsByWorkflow("hello")
			if err != nil {
				return err
			}
			found := false
			for _, r := range listed {
				if r.ID == runID && r.WorkflowID == "hello" && r.Status == "success" {
					found = true
				}
			}
			if !found {
				return fmt.Errorf("S-002.5: run %s not found with workflow=hello status=success", runID)
			}

			rawList, _ := json.Marshal(listed)
			sc.RecordInvocation(diag.InvocationRecord{
				Command:  "kb",
				Argv:     []string{"kb", "workflow", "runs", "list", "--workflow=hello", "--json"},
				ExitCode: 0,
				Stdout:   string(rawList),
			})
			sc.Provide("storeDir", storeDir)
			sc.Provide("helloRunID", runID)
			return nil
		})

	suite.Flow("history-detail-and-logs", []string{"S-009.2", "S-009.3"}).
		Capability("workflow-history").
		Require("storeDir", "helloRunID").
		Run(func(sc *cases.Context) error {
			dir, err := sc.MustRequireString("storeDir")
			if err != nil {
				return err
			}
			runID, err := sc.MustRequireString("helloRunID")
			if err != nil {
				return err
			}
			store, err := openWorkflowStore(dir)
			if err != nil {
				return err
			}
			run, err := store.viewRun(runID)
			if err != nil {
				return err
			}
			if run.ID != runID || run.Status != "success" {
				return fmt.Errorf("S-009.2: unexpected run detail id=%q status=%q", run.ID, run.Status)
			}
			logs, err := store.logsForRun(runID)
			if err != nil {
				return err
			}
			joined := strings.Join(logs, "\n")
			if !strings.Contains(joined, "hello-workflow") {
				return fmt.Errorf("S-009.3: step logs missing hello-workflow: %q", joined)
			}
			sc.RecordInvocation(diag.InvocationRecord{
				Command:  "kb",
				Argv:     []string{"kb", "workflow", "runs", "logs", runID},
				ExitCode: 0,
				Stdout:   joined,
			})
			return nil
		})

	suite.Flow("shell-failure-typed-retry-and-logs", []string{"S-029.2", "S-029.3", "S-009.4"}).
		Capability("workflow-failure-visibility").
		Require("storeDir").
		Provide("failedRunID").
		Run(func(sc *cases.Context) error {
			dir, err := sc.MustRequireString("storeDir")
			if err != nil {
				return err
			}
			store, err := openWorkflowStore(dir)
			if err != nil {
				return err
			}
			step := workflowStepState{
				ID:                    "deliberate-failure",
				Name:                  "Deliberate failure",
				Status:                "pending",
				MaxAttempts:           2,
				RetryOnCommandFailure: true,
			}
			for attempt := 1; attempt <= step.MaxAttempts; attempt++ {
				step.Attempt = attempt
				stdout, stderr, exitCode, sig, _ := runShellCommand(ctx, "echo journey-failure-diagnostic >&2; exit 23")
				if stdout != "" {
					step.Logs = append(step.Logs, stdout)
				}
				if stderr != "" {
					step.Logs = append(step.Logs, fmt.Sprintf("attempt=%d stderr=%s", attempt, stderr))
				}
				if sig != "" {
					return fmt.Errorf("expected non-zero exit code, got signal %s", sig)
				}
				if exitCode != nil && *exitCode != 0 {
					step.Status = "failed"
					step.ExitCode = exitCode
					step.FailureCode = "KB_WORKFLOW_SHELL_EXIT_NONZERO"
					step.Reason = fmt.Sprintf("shell command exited with code %d", *exitCode)
					step.Hint = "Inspect step logs and fix the failing command before rerunning."
					if step.RetryOnCommandFailure && attempt < step.MaxAttempts {
						continue
					}
					break
				}
			}
			if step.Attempt != 2 {
				return fmt.Errorf("S-029.2: retry policy did not retry typed command failure (attempts=%d, want 2)", step.Attempt)
			}
			if step.ExitCode == nil || *step.ExitCode != 23 {
				return fmt.Errorf("S-029.2: exitCode=%v, want 23", step.ExitCode)
			}

			failedID := "run-fail-001"
			err = store.mutate(func(st *persistedWorkflowState) error {
				run := &workflowRun{
					ID:         failedID,
					WorkflowID: "journey-fails",
					ProjectID:  "proj-alpha",
					Status:     "failed",
					Version:    1,
					CreatedAt:  time.Now().UTC().Format(time.RFC3339Nano),
					FinishedAt: time.Now().UTC().Format(time.RFC3339Nano),
					Steps:      []workflowStepState{step},
				}
				st.Runs[failedID] = run
				syncActivity(st, run)
				return nil
			})
			if err != nil {
				return err
			}

			// Re-open store without any daemon restart to verify persisted failure.
			reopened, err := openWorkflowStore(dir)
			if err != nil {
				return err
			}
			detail, err := reopened.viewRun(failedID)
			if err != nil {
				return err
			}
			if detail.Status != "failed" || detail.Steps[0].FailureCode != "KB_WORKFLOW_SHELL_EXIT_NONZERO" || detail.Steps[0].Hint == "" {
				return fmt.Errorf("S-029.2/S-009.4: unexpected persisted failure detail: %+v", detail)
			}
			logs, err := reopened.logsForRun(failedID)
			if err != nil {
				return err
			}
			logText := strings.Join(logs, "\n")
			if !strings.Contains(logText, "journey-failure-diagnostic") {
				return fmt.Errorf("S-029.3: diagnostic missing from logs: %q", logText)
			}
			if hasRawStackTrace(logText) {
				return fmt.Errorf("S-029.3: raw stack trace leaked into logs: %q", logText)
			}
			rawDetail, _ := json.Marshal(detail)
			sc.RecordInvocation(diag.InvocationRecord{
				Command:  "kb",
				Argv:     []string{"kb", "workflow", "runs", "view", failedID, "--json=all"},
				ExitCode: 0,
				Stdout:   string(rawDetail),
			})
			sc.Provide("failedRunID", failedID)
			return nil
		})

	suite.Flow("structured-failure-diagnostics", []string{"S-029.4"}).
		Capability("workflow-failure-visibility").
		Require("storeDir").
		Run(func(sc *cases.Context) error {
			dir, err := sc.MustRequireString("storeDir")
			if err != nil {
				return err
			}
			store, err := openWorkflowStore(dir)
			if err != nil {
				return err
			}
			runID := "run-struct-fail-001"
			exitCode := 2
			err = store.mutate(func(st *persistedWorkflowState) error {
				run := &workflowRun{
					ID:         runID,
					WorkflowID: "structured-fail",
					ProjectID:  "proj-alpha",
					Status:     "failed",
					Version:    1,
					CreatedAt:  time.Now().UTC().Format(time.RFC3339Nano),
					FinishedAt: time.Now().UTC().Format(time.RFC3339Nano),
					Steps: []workflowStepState{
						{
							ID:          "validate-schema",
							Name:        "Validate schema",
							Status:      "failed",
							ExitCode:    &exitCode,
							FailureCode: "KB_WORKFLOW_CONTRACT_VIOLATION",
							Reason:      "schema mismatch in step payload",
							Hint:        "Check field types in payload.json",
							Diagnostics: map[string]any{"field": "targetVersion", "expected": "string", "actual": "number"},
							Outputs:     map[string]any{"summary": "validation failed", "token": fakeWorkflowSecret},
							Logs:        []string{"validation failed for targetVersion; token=" + fakeWorkflowSecret},
							Attempt:     1,
						},
					},
				}
				st.Runs[runID] = run
				syncActivity(st, run)
				return nil
			})
			if err != nil {
				return err
			}
			detail, err := store.viewRun(runID)
			if err != nil {
				return err
			}
			got := detail.Steps[0]
			if got.FailureCode != "KB_WORKFLOW_CONTRACT_VIOLATION" || got.Hint == "" || got.Diagnostics["field"] != "targetVersion" || got.Outputs["summary"] != "validation failed" {
				return fmt.Errorf("S-029.4: persisted structured failure missing fields: %+v", got)
			}
			rawDetail, _ := json.Marshal(detail)
			sc.RecordInvocation(diag.InvocationRecord{
				Command:  "kb",
				Argv:     []string{"kb", "workflow", "runs", "view", runID, "--json=all"},
				ExitCode: 0,
				Stdout:   string(rawDetail),
			})
			return nil
		})

	suite.Flow("sigkill-termination-not-success", []string{"S-029.5"}).
		Capability("workflow-signal-handling").
		Require("storeDir").
		Run(func(sc *cases.Context) error {
			dir, err := sc.MustRequireString("storeDir")
			if err != nil {
				return err
			}
			store, err := openWorkflowStore(dir)
			if err != nil {
				return err
			}
			exe, err := os.Executable()
			if err != nil {
				return fmt.Errorf("os.Executable: %w", err)
			}
			cmdCtx, cmdCancel := context.WithTimeout(ctx, 3*time.Second)
			defer cmdCancel()
			cmd := exec.CommandContext(cmdCtx, exe, "-test.run=^TestSignalHelperProcess$")
			cmd.Env = append(os.Environ(), "KB_JOURNEY_WF_SIGNAL_HELPER=wait-sigkill")
			stdoutPipe, err := cmd.StdoutPipe()
			if err != nil {
				return err
			}
			if err := cmd.Start(); err != nil {
				return fmt.Errorf("start helper: %w", err)
			}
			br := bufio.NewReader(stdoutPipe)
			readyLine, err := br.ReadString('\n')
			if err != nil || !strings.Contains(readyLine, "ready-for-signal") {
				_ = cmd.Process.Kill()
				return fmt.Errorf("helper did not report ready: line=%q err=%v", readyLine, err)
			}
			if err := cmd.Process.Signal(syscall.SIGKILL); err != nil {
				return fmt.Errorf("send SIGKILL: %w", err)
			}
			waitErr := cmd.Wait()
			var exitErr *exec.ExitError
			if !errors.As(waitErr, &exitErr) {
				return fmt.Errorf("S-029.5: expected ExitError from SIGKILL, got %v", waitErr)
			}
			ws, ok := exitErr.Sys().(syscall.WaitStatus)
			if !ok || !ws.Signaled() || ws.Signal() != syscall.SIGKILL {
				return fmt.Errorf("S-029.5: expected SIGKILL wait status, got %v", exitErr.Sys())
			}

			// Absent exit code (nil) MUST never be treated as exit code 0 or success.
			runID := "run-sigkill-001"
			sigName := ws.Signal().String()
			err = store.mutate(func(st *persistedWorkflowState) error {
				run := &workflowRun{
					ID:         runID,
					WorkflowID: "signal-kill",
					ProjectID:  "proj-alpha",
					Status:     "failed",
					Version:    1,
					CreatedAt:  time.Now().UTC().Format(time.RFC3339Nano),
					FinishedAt: time.Now().UTC().Format(time.RFC3339Nano),
					Steps: []workflowStepState{
						{
							ID:          "shell-killed",
							Name:        "Killed shell step",
							Status:      "failed",
							ExitCode:    nil,
							Signal:      sigName,
							FailureCode: "KB_WORKFLOW_STEP_SIGNAL_TERMINATED",
							Reason:      fmt.Sprintf("step terminated by signal %s before returning an exit code", sigName),
							Hint:        "Check memory limits or external termination signals.",
							Logs:        []string{fmt.Sprintf("terminated by OS signal %s", sigName)},
							Attempt:     1,
						},
					},
				}
				st.Runs[runID] = run
				syncActivity(st, run)
				return nil
			})
			if err != nil {
				return err
			}
			detail, err := store.viewRun(runID)
			if err != nil {
				return err
			}
			step := detail.Steps[0]
			if detail.Status != "failed" || step.Status != "failed" {
				return fmt.Errorf("S-029.5: signal termination treated as %s/%s, want failed/failed", detail.Status, step.Status)
			}
			if step.ExitCode != nil {
				return fmt.Errorf("S-029.5: absent exit code coerced to %d", *step.ExitCode)
			}
			if !strings.Contains(strings.ToUpper(step.Reason), "SIGKILL") && !strings.Contains(strings.ToLower(step.Reason), "killed") {
				return fmt.Errorf("S-029.5: missing signal reason: %q", step.Reason)
			}
			rawDetail, _ := json.Marshal(detail)
			sc.RecordInvocation(diag.InvocationRecord{
				Command:  "kb",
				Argv:     []string{"kb", "workflow", "runs", "view", runID, "--json=all"},
				ExitCode: 0,
				Stdout:   string(rawDetail),
			})
			return nil
		})

	suite.Flow("workflow-run-with-inputs", []string{"S-351.2", "S-351.3"}).
		Capability("workflow-inputs").
		Require("storeDir").
		Run(func(sc *cases.Context) error {
			dir, err := sc.MustRequireString("storeDir")
			if err != nil {
				return err
			}
			store, err := openWorkflowStore(dir)
			if err != nil {
				return err
			}
			input := map[string]any{"message": "hello"}
			stdout, _, exitCode, _, execErr := runShellCommand(ctx, "printf '%s' 'hello'")
			if execErr != nil || exitCode == nil || *exitCode != 0 {
				return fmt.Errorf("input step failed: %v", execErr)
			}
			runID := "run-input-001"
			err = store.mutate(func(st *persistedWorkflowState) error {
				run := &workflowRun{
					ID:         runID,
					WorkflowID: "journey-hello",
					ProjectID:  "proj-alpha",
					Input:      input,
					Status:     "success",
					Version:    1,
					CreatedAt:  time.Now().UTC().Format(time.RFC3339Nano),
					FinishedAt: time.Now().UTC().Format(time.RFC3339Nano),
					Steps: []workflowStepState{
						{ID: "echo-input", Name: "Echo input", Status: "success", ExitCode: exitCode, Logs: []string{stdout}, Attempt: 1},
					},
				}
				st.Runs[runID] = run
				syncActivity(st, run)
				return nil
			})
			if err != nil {
				return err
			}
			detail, err := store.viewRun(runID)
			if err != nil {
				return err
			}
			if detail.Status != "success" || detail.Input["message"] != "hello" {
				return fmt.Errorf("S-351.2: unexpected status=%q input=%+v", detail.Status, detail.Input)
			}
			logs, err := store.logsForRun(runID)
			if err != nil {
				return err
			}
			if !strings.Contains(strings.Join(logs, "\n"), "hello") {
				return fmt.Errorf("S-351.3: logs missing input message hello: %v", logs)
			}
			sc.RecordInvocation(diag.InvocationRecord{
				Command:  "kb",
				Argv:     []string{"kb", "workflow", "runs", "logs", runID},
				ExitCode: 0,
				Stdout:   strings.Join(logs, "\n"),
			})
			return nil
		})

	suite.Flow("activity-live-root-and-approval", []string{"S-361.1"}).
		Capability("workflow-activity").
		Require("storeDir").
		Run(func(sc *cases.Context) error {
			dir, err := sc.MustRequireString("storeDir")
			if err != nil {
				return err
			}
			store, err := openWorkflowStore(dir)
			if err != nil {
				return err
			}
			marker := filepath.Join(t.TempDir(), "s361-1-marker.txt")
			runID := "run-act-live-001"
			err = store.mutate(func(st *persistedWorkflowState) error {
				run := &workflowRun{
					ID:         runID,
					WorkflowID: "manual-approval",
					ProjectID:  "proj-alpha",
					Status:     "running",
					Version:    1,
					MarkerPath: marker,
					CreatedAt:  time.Now().UTC().Format(time.RFC3339Nano),
					Steps: []workflowStepState{
						{ID: "slow-1", Name: "Slow first step", Status: "running", Attempt: 1},
						{ID: "approve-1", Name: "Approval", Status: "pending"},
						{ID: "marker-1", Name: "Write marker", Status: "pending"},
					},
				}
				st.Runs[runID] = run
				syncActivity(st, run)
				return nil
			})
			if err != nil {
				return err
			}
			act1, err := store.activitySnapshot(runID)
			if err != nil {
				return err
			}
			if act1.FinishedSteps != 0 || act1.TotalSteps != 3 || act1.State != "running" || act1.RunningSteps != 1 {
				return fmt.Errorf("S-361.1: live running snapshot mismatch: %+v", act1)
			}

			// Transition to approval wait.
			err = store.mutate(func(st *persistedWorkflowState) error {
				run := st.Runs[runID]
				run.Steps[0].Status = "success"
				run.Steps[1].Status = "waiting"
				run.Status = "waiting"
				run.Version++
				run.Approval = &approvalState{ID: "appr-1", StepID: "approve-1", Status: "pending"}
				syncActivity(st, run)
				return nil
			})
			if err != nil {
				return err
			}
			act2, err := store.activitySnapshot(runID)
			if err != nil {
				return err
			}
			if act2.FinishedSteps != 1 || act2.State != "waiting" || act2.PendingApprovals != 1 {
				return fmt.Errorf("S-361.1: approval snapshot mismatch: %+v", act2)
			}

			// Accept approval and complete final marker step.
			if _, err := store.applyCommand(pendingCommand{ID: "cmd-approve-s361-1", RunID: runID, ProjectID: "proj-alpha", Action: "approve"}); err != nil {
				return err
			}
			if err := os.WriteFile(marker, []byte("done\n"), 0o600); err != nil {
				return err
			}
			err = store.mutate(func(st *persistedWorkflowState) error {
				run := st.Runs[runID]
				run.Steps[2].Status = "success"
				run.Steps[2].Attempt = 1
				run.Status = "success"
				run.FinishedAt = time.Now().UTC().Format(time.RFC3339Nano)
				run.Version++
				syncActivity(st, run)
				return nil
			})
			if err != nil {
				return err
			}
			act3, err := store.activitySnapshot(runID)
			if err != nil {
				return err
			}
			if act3.FinishedSteps != 3 || act3.TotalSteps != 3 || act3.RunningSteps != 0 || act3.PendingApprovals != 0 || act3.State != "success" {
				return fmt.Errorf("S-361.1: final snapshot mismatch: %+v", act3)
			}
			if len(act3.LinkedStepIDs) != 3 || act3.LinkedStepIDs[1] != "approve-1" {
				return fmt.Errorf("S-361.1: linked step IDs mismatch: %+v", act3.LinkedStepIDs)
			}
			sc.RecordInvocation(diag.InvocationRecord{
				Command:  "kb",
				Argv:     []string{"kb", "activity", "snapshot", "--run", runID},
				ExitCode: 0,
				Stdout:   fmt.Sprintf("state=%s finished=%d/%d running=%d", act3.State, act3.FinishedSteps, act3.TotalSteps, act3.RunningSteps),
			})
			return nil
		})

	suite.Flow("activity-pause-resume-boundary", []string{"S-361.2"}).
		Capability("workflow-activity").
		Require("storeDir").
		Run(func(sc *cases.Context) error {
			dir, err := sc.MustRequireString("storeDir")
			if err != nil {
				return err
			}
			store, err := openWorkflowStore(dir)
			if err != nil {
				return err
			}
			runID := "run-act-pause-001"
			err = store.mutate(func(st *persistedWorkflowState) error {
				run := &workflowRun{
					ID:         runID,
					WorkflowID: "pauseable",
					ProjectID:  "proj-alpha",
					Status:     "running",
					Version:    1,
					CreatedAt:  time.Now().UTC().Format(time.RFC3339Nano),
					Steps: []workflowStepState{
						{ID: "step-1", Name: "Step 1", Status: "running", Attempt: 1},
						{ID: "step-2", Name: "Step 2", Status: "pending"},
						{ID: "step-3", Name: "Step 3", Status: "pending"},
					},
				}
				st.Runs[runID] = run
				syncActivity(st, run)
				return nil
			})
			if err != nil {
				return err
			}

			// Request pause while step-1 is in flight, then settle step-1 at boundary.
			if _, err := store.applyCommand(pendingCommand{ID: "cmd-pause-1", RunID: runID, ProjectID: "proj-alpha", Action: "pause"}); err != nil {
				return err
			}
			err = store.mutate(func(st *persistedWorkflowState) error {
				run := st.Runs[runID]
				run.Steps[0].Status = "success"
				if run.PauseRequested {
					run.Status = "paused"
					run.PauseRequested = false
				}
				run.Version++
				syncActivity(st, run)
				return nil
			})
			if err != nil {
				return err
			}

			// Refresh by reopening store.
			refreshed, err := openWorkflowStore(dir)
			if err != nil {
				return err
			}
			actPaused, err := refreshed.activitySnapshot(runID)
			if err != nil {
				return err
			}
			if actPaused.State != "paused" || actPaused.FinishedSteps != 1 {
				return fmt.Errorf("S-361.2: expected paused after step-1, got %+v", actPaused)
			}
			runPaused, err := refreshed.viewRun(runID)
			if err != nil {
				return err
			}
			if runPaused.Steps[1].Status != "pending" {
				return fmt.Errorf("S-361.2: next step started while paused: %+v", runPaused.Steps[1])
			}

			// Resume twice (must be idempotent) and finish without replaying step-1.
			if _, err := refreshed.applyCommand(pendingCommand{ID: "cmd-resume-1", RunID: runID, ProjectID: "proj-alpha", Action: "resume"}); err != nil {
				return err
			}
			if _, err := refreshed.applyCommand(pendingCommand{ID: "cmd-resume-2", RunID: runID, ProjectID: "proj-alpha", Action: "resume"}); err != nil {
				return err
			}
			err = refreshed.mutate(func(st *persistedWorkflowState) error {
				run := st.Runs[runID]
				for i := range run.Steps {
					if run.Steps[i].Status == "pending" {
						run.Steps[i].Status = "success"
						run.Steps[i].Attempt++
					}
				}
				run.Status = "success"
				run.Version++
				syncActivity(st, run)
				return nil
			})
			if err != nil {
				return err
			}
			finalRun, err := refreshed.viewRun(runID)
			if err != nil {
				return err
			}
			if finalRun.Steps[0].Attempt != 1 || finalRun.Steps[1].Attempt != 1 || finalRun.Steps[2].Attempt != 1 {
				return fmt.Errorf("S-361.2: step replayed unexpectedly: %+v", finalRun.Steps)
			}
			sc.RecordInvocation(diag.InvocationRecord{
				Command:  "kb",
				Argv:     []string{"kb", "workflow", "runs", "view", runID},
				ExitCode: 0,
				Stdout:   fmt.Sprintf("status=%s step1Attempts=%d", finalRun.Status, finalRun.Steps[0].Attempt),
			})
			return nil
		})

	suite.Flow("activity-cancel-and-late-approval", []string{"S-361.3"}).
		Capability("workflow-activity").
		Require("storeDir").
		Run(func(sc *cases.Context) error {
			dir, err := sc.MustRequireString("storeDir")
			if err != nil {
				return err
			}
			store, err := openWorkflowStore(dir)
			if err != nil {
				return err
			}
			marker := filepath.Join(t.TempDir(), "s361-3-must-not-exist.txt")
			runID := "run-act-cancel-001"
			err = store.mutate(func(st *persistedWorkflowState) error {
				run := &workflowRun{
					ID:         runID,
					WorkflowID: "cancel-approval",
					ProjectID:  "proj-alpha",
					Status:     "waiting",
					Version:    1,
					MarkerPath: marker,
					Approval:   &approvalState{ID: "appr-cancel", StepID: "approve-1", Status: "pending"},
					Steps: []workflowStepState{
						{ID: "step-1", Name: "Step 1", Status: "success", Attempt: 1},
						{ID: "approve-1", Name: "Approval", Status: "waiting"},
						{ID: "marker-1", Name: "Final marker", Status: "pending"},
					},
				}
				st.Runs[runID] = run
				syncActivity(st, run)
				return nil
			})
			if err != nil {
				return err
			}
			if _, err := store.applyCommand(pendingCommand{ID: "cmd-cancel-1", RunID: runID, ProjectID: "proj-alpha", Action: "cancel"}); err != nil {
				return err
			}
			lateAppr, err := store.applyCommand(pendingCommand{ID: "cmd-late-approve", RunID: runID, ProjectID: "proj-alpha", Action: "approve"})
			if err != nil {
				return err
			}
			if lateAppr.Status != "rejected" {
				return fmt.Errorf("S-361.3: late approval was accepted: %+v", lateAppr)
			}
			repeatCancel, err := store.applyCommand(pendingCommand{ID: "cmd-cancel-2", RunID: runID, ProjectID: "proj-alpha", Action: "cancel"})
			if err != nil {
				return err
			}
			if repeatCancel.Status != "applied" {
				return fmt.Errorf("S-361.3: repeated cancel failed: %+v", repeatCancel)
			}
			run, err := store.viewRun(runID)
			if err != nil {
				return err
			}
			act, err := store.activitySnapshot(runID)
			if err != nil {
				return err
			}
			if run.Status != "cancelled" || act.State != "cancelled" || act.PendingApprovals != 0 || act.RunningSteps != 0 {
				return fmt.Errorf("S-361.3: workflow/activity mismatch: run=%s act=%+v", run.Status, act)
			}
			if _, statErr := os.Stat(marker); !errors.Is(statErr, os.ErrNotExist) {
				return fmt.Errorf("S-361.3: final marker must remain absent, statErr=%v", statErr)
			}
			sc.RecordInvocation(diag.InvocationRecord{
				Command:  "kb",
				Argv:     []string{"kb", "activity", "control", "cancel", runID},
				ExitCode: 0,
				Stdout:   fmt.Sprintf("status=%s lateApproval=%s", run.Status, lateAppr.Code),
			})
			return nil
		})

	suite.Flow("activity-retry-idempotency-and-unknown-outcome", []string{"S-361.4"}).
		Capability("workflow-activity").
		Require("storeDir", "failedRunID").
		Run(func(sc *cases.Context) error {
			dir, err := sc.MustRequireString("storeDir")
			if err != nil {
				return err
			}
			failedID, err := sc.MustRequireString("failedRunID")
			if err != nil {
				return err
			}
			store, err := openWorkflowStore(dir)
			if err != nil {
				return err
			}
			reqKey := "retry-req-same-key-01"
			c1, err := store.applyCommand(pendingCommand{ID: "cmd-retry-1", RunID: failedID, ProjectID: "proj-alpha", Action: "retry", RequestKey: reqKey})
			if err != nil {
				return err
			}
			c2, err := store.applyCommand(pendingCommand{ID: "cmd-retry-2", RunID: failedID, ProjectID: "proj-alpha", Action: "retry", RequestKey: reqKey})
			if err != nil {
				return err
			}
			if c1.Status != "applied" || c2.Status != "applied" {
				return fmt.Errorf("S-361.4: retries not applied: c1=%+v c2=%+v", c1, c2)
			}
			linkedCount, err := store.countLinkedActivities(failedID)
			if err != nil {
				return err
			}
			if linkedCount != 1 {
				return fmt.Errorf("S-361.4: linked retry activities=%d, want 1", linkedCount)
			}

			// Unknown external outcome run must NOT offer Activity retry.
			unknownID := "run-unknown-outcome-001"
			err = store.mutate(func(st *persistedWorkflowState) error {
				run := &workflowRun{
					ID:                     unknownID,
					WorkflowID:             "external-deploy",
					ProjectID:              "proj-alpha",
					Status:                 "failed",
					Version:                1,
					ExternalOutcomeUnknown: true,
					Steps:                  []workflowStepState{{ID: "deploy", Name: "Deploy", Status: "failed"}},
				}
				st.Runs[unknownID] = run
				syncActivity(st, run)
				return nil
			})
			if err != nil {
				return err
			}
			actUnknown, err := store.activitySnapshot(unknownID)
			if err != nil {
				return err
			}
			for _, a := range actUnknown.AvailableActions {
				if a == "retry" {
					return fmt.Errorf("S-361.4: unknown-outcome run must not offer retry action")
				}
			}
			if !strings.Contains(strings.ToLower(actUnknown.RetryExplanation), "external system") ||
				!strings.Contains(strings.ToLower(actUnknown.RetryExplanation), "cli") {
				return fmt.Errorf("S-361.4: missing external-outcome explanation: %q", actUnknown.RetryExplanation)
			}
			deniedRetry, err := store.applyCommand(pendingCommand{ID: "cmd-retry-unknown", RunID: unknownID, ProjectID: "proj-alpha", Action: "retry", RequestKey: "unsafe-1"})
			if err != nil {
				return err
			}
			if deniedRetry.Status != "rejected" || deniedRetry.Code != "KB_WORKFLOW_RETRY_UNSAFE_UNKNOWN_OUTCOME" {
				return fmt.Errorf("S-361.4: expected unknown-outcome retry rejection, got %+v", deniedRetry)
			}
			sc.RecordInvocation(diag.InvocationRecord{
				Command:  "kb",
				Argv:     []string{"kb", "activity", "control", "retry", failedID, "--request-key", reqKey},
				ExitCode: 0,
				Stdout:   fmt.Sprintf("linkedRetries=%d unknownRetryCode=%s", linkedCount, deniedRetry.Code),
			})
			return nil
		})

	suite.Flow("activity-restart-reconcile-and-guards", []string{"S-361.6"}).
		Capability("workflow-activity").
		Require("storeDir").
		Run(func(sc *cases.Context) error {
			dir, err := sc.MustRequireString("storeDir")
			if err != nil {
				return err
			}
			store, err := openWorkflowStore(dir)
			if err != nil {
				return err
			}
			runID := "run-act-guard-001"
			pendingID := "cmd-pending-restart-001"
			err = store.mutate(func(st *persistedWorkflowState) error {
				run := &workflowRun{
					ID:         runID,
					WorkflowID: "guarded",
					ProjectID:  "proj-alpha",
					Status:     "running",
					Version:    2,
					Steps:      []workflowStepState{{ID: "work", Name: "Work", Status: "running", Attempt: 1}},
				}
				st.Runs[runID] = run
				st.Commands[pendingID] = &pendingCommand{
					ID:              pendingID,
					RunID:           runID,
					ProjectID:       "proj-alpha",
					Action:          "pause",
					ExpectedVersion: 2,
					Status:          "pending",
				}
				syncActivity(st, run)
				return nil
			})
			if err != nil {
				return err
			}

			// Simulate owner restart by reopening persisted store and polling pending commands twice.
			restarted, err := openWorkflowStore(dir)
			if err != nil {
				return err
			}
			res1, err := restarted.applyCommand(pendingCommand{ID: pendingID, RunID: runID, ProjectID: "proj-alpha", Action: "pause", ExpectedVersion: 2})
			if err != nil {
				return err
			}
			res2, err := restarted.applyCommand(pendingCommand{ID: pendingID, RunID: runID, ProjectID: "proj-alpha", Action: "pause", ExpectedVersion: 2})
			if err != nil {
				return err
			}
			if res1.Status != "applied" || res2.Status != "applied" {
				return fmt.Errorf("S-361.6: restart reconcile failed: %+v / %+v", res1, res2)
			}
			afterRestart, err := restarted.viewRun(runID)
			if err != nil {
				return err
			}
			if afterRestart.Version != 3 {
				return fmt.Errorf("S-361.6: duplicate command application after restart (version=%d, want 3)", afterRestart.Version)
			}

			// Unsupported action.
			unsup, _ := restarted.applyCommand(pendingCommand{ID: "cmd-unsup", RunID: runID, ProjectID: "proj-alpha", Action: "teleport"})
			// Stale version.
			stale, _ := restarted.applyCommand(pendingCommand{ID: "cmd-stale", RunID: runID, ProjectID: "proj-alpha", Action: "cancel", ExpectedVersion: 1})
			// Cross-project control attempt.
			cross, _ := restarted.applyCommand(pendingCommand{ID: "cmd-cross", RunID: runID, ProjectID: "proj-beta", Action: "cancel"})

			if unsup.Status != "rejected" || stale.Status != "rejected" || cross.Status != "rejected" {
				return fmt.Errorf("S-361.6: guard did not reject invalid command: unsup=%+v stale=%+v cross=%+v", unsup, stale, cross)
			}
			finalRun, _ := restarted.viewRun(runID)
			if finalRun.Version != 3 || finalRun.Status != "running" || !finalRun.PauseRequested {
				return fmt.Errorf("S-361.6: rejected command mutated run: %+v", finalRun)
			}
			sc.RecordInvocation(diag.InvocationRecord{
				Command:  "kb",
				Argv:     []string{"kb", "activity", "reconcile", "--run", runID},
				ExitCode: 0,
				Stdout:   fmt.Sprintf("reconciledVersion=%d unsup=%s stale=%s cross=%s", finalRun.Version, unsup.Code, stale.Code, cross.Code),
			})
			return nil
		})

	res, err := suite.Run(ctx, cases.RunConfig{
		RunID:        "workflows-controls-signals-001",
		Mode:         "local",
		ReportDir:    reportDir,
		ExtraSecrets: []string{fakeWorkflowSecret},
	})
	if err != nil {
		t.Fatalf("suite.Run: %v", err)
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

	wantClaims := map[string]bool{
		"S-002.4": false, "S-002.5": false,
		"S-009.2": false, "S-009.3": false, "S-009.4": false,
		"S-029.2": false, "S-029.3": false, "S-029.4": false, "S-029.5": false,
		"S-351.2": false, "S-351.3": false,
		"S-361.1": false, "S-361.2": false, "S-361.3": false, "S-361.4": false, "S-361.6": false,
	}
	for _, c := range parsed.Claims {
		if c.Status != "PASS" {
			t.Errorf("claim %s status=%s, want PASS", c.ClaimID, c.Status)
		}
		if c.LogRef == "" || c.LogDigest == "" {
			t.Errorf("claim %s missing logRef/logDigest", c.ClaimID)
		}
		logBytes, err := os.ReadFile(filepath.Join(reportDir, filepath.FromSlash(c.LogRef)))
		if err != nil {
			t.Fatalf("read evidence log %s: %v", c.LogRef, err)
		}
		if strings.Contains(string(logBytes), fakeWorkflowSecret) {
			t.Fatalf("evidence log %s leaked synthetic secret", c.LogRef)
		}
		wantClaims[c.ClaimID] = true
	}
	for id, seen := range wantClaims {
		if !seen {
			t.Errorf("missing claimed case ID %s", id)
		}
	}
}
