package workflows

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
)

// NewWorkflowActivitySuite returns a Go Journey suite claiming S-361.2, S-361.3, and S-361.4.
func NewWorkflowActivitySuite(cfg Config) *cases.Suite {
	resolved := normalizeConfig(cfg)
	suite := cases.NewSuite("workflows-activity")

	suite.Step("pause and resume workflow via Activity at step boundary", []string{"S-361.2"}, func(ctx *cases.Context) error {
		gate := filepath.Join(resolved.ProjectDir, ".kb", "workflow-control-gate")
		first := filepath.Join(resolved.ProjectDir, ".kb", "workflow-control-first")
		finish := filepath.Join(resolved.ProjectDir, ".kb", "workflow-control-finish")
		for _, p := range []string{gate, first, finish} {
			_ = os.Remove(p)
		}
		defer func() {
			_ = writeEmptyFile(gate)
			for _, p := range []string{gate, first, finish} {
				_ = os.Remove(p)
			}
		}()

		runID, err := startControlWorkflow(ctx, resolved, "journey-controls")
		if err != nil {
			return err
		}
		running, err := waitControlState(ctx, resolved, runID, hasRunningStep)
		if err != nil {
			return err
		}
		rootID, _ := running["activityId"].(string)
		if strings.TrimSpace(rootID) == "" {
			return fmt.Errorf("workflow run %q missing activityId", runID)
		}
		pauseReceipt, err := sendActivityControlWithRetry(ctx, resolved, rootID, "pause")
		if err != nil {
			return err
		}
		if _, err := waitControlState(ctx, resolved, runID, func(r map[string]any) bool {
			return stringField(r, "activityControlState") == "paused"
		}); err != nil {
			return err
		}
		if err := writeEmptyFile(gate); err != nil {
			return err
		}
		if _, err := waitActivityReceipt(ctx, resolved, rootID, stringField(pauseReceipt, "id")); err != nil {
			return err
		}
		if !fileExists(first) || fileExists(finish) {
			return fmt.Errorf("pause did not stop at the step boundary (first=%v, finish=%v)", fileExists(first), fileExists(finish))
		}
		resumeReceipt, err := sendActivityControlWithRetry(ctx, resolved, rootID, "resume")
		if err != nil {
			return err
		}
		if _, err := waitActivityReceipt(ctx, resolved, rootID, stringField(resumeReceipt, "id")); err != nil {
			return err
		}
		if _, err := waitControlState(ctx, resolved, runID, hasWaitingApprovalStep); err != nil {
			return err
		}
		if res, err := runCLI(ctx, resolved, "workflow", "runs", "approve", runID, "--json"); err != nil {
			return err
		} else if _, err := requireSuccessData(res, "kb workflow runs approve "+runID+" --json"); err != nil {
			return err
		}
		done, err := pollTerminalRun(ctx, resolved, runID, resolved.TerminalTimeout)
		if err != nil {
			return err
		}
		if stringField(done, "status") != "success" {
			return fmt.Errorf("resumed workflow run %q ended with status %q, want success", runID, stringField(done, "status"))
		}
		return nil
	})

	suite.Step("cancel running and approval-waiting workflows via Activity", []string{"S-361.3"}, func(ctx *cases.Context) error {
		gate := filepath.Join(resolved.ProjectDir, ".kb", "workflow-control-gate")
		finish := filepath.Join(resolved.ProjectDir, ".kb", "workflow-control-finish")
		_ = os.Remove(gate)
		_ = os.Remove(finish)
		defer func() {
			_ = writeEmptyFile(gate)
			_ = os.Remove(gate)
		}()

		// Cancel while running.
		runID, err := startControlWorkflow(ctx, resolved, "journey-controls")
		if err != nil {
			return err
		}
		running, err := waitControlState(ctx, resolved, runID, hasRunningStep)
		if err != nil {
			return err
		}
		cancelID := stringField(running, "activityId")
		cancelReceipt, err := sendActivityControlWithRetry(ctx, resolved, cancelID, "cancel")
		if err != nil {
			return err
		}
		if _, err := waitActivityReceipt(ctx, resolved, stringField(running, "activityId"), stringField(cancelReceipt, "id")); err != nil {
			return err
		}
		cancelled, err := waitControlState(ctx, resolved, runID, func(r map[string]any) bool {
			return stringField(r, "status") == "cancelled"
		})
		if err != nil {
			return err
		}
		if fileExists(finish) || hasRunningStep(cancelled) {
			return fmt.Errorf("cancellation left running work on run %q", runID)
		}

		// Cancel while waiting approval and reject late approval.
		if err := writeEmptyFile(gate); err != nil {
			return err
		}
		approvalRunID, err := startControlWorkflow(ctx, resolved, "journey-controls")
		if err != nil {
			return err
		}
		waiting, err := waitControlState(ctx, resolved, approvalRunID, hasWaitingApprovalStep)
		if err != nil {
			return err
		}
		interactionID := findApprovalInteractionID(waiting)
		if interactionID == "" {
			return fmt.Errorf("approval-waiting run %q missing approvalInteractionId", approvalRunID)
		}
		cancelID2 := stringField(waiting, "activityId")
		cancelReceipt2, err := sendActivityControlWithRetry(ctx, resolved, cancelID2, "cancel")
		if err != nil {
			return err
		}
		if _, err := waitActivityReceipt(ctx, resolved, stringField(waiting, "activityId"), stringField(cancelReceipt2, "id")); err != nil {
			return err
		}
		payload, _ := json.Marshal(map[string]any{
			"id":              interactionID,
			"expectedVersion": 1,
			"answer":          map[string]any{"action": "approve"},
			"requestKey":      randomRequestKey(),
		})
		lateRes, err := runCLI(ctx, resolved, "activity", "interaction-answer", "--input", string(payload), "--json")
		if err != nil {
			return err
		}
		if lateRes.exitCode == 0 || fileExists(finish) {
			return fmt.Errorf("late approval resumed cancelled workflow run %q", approvalRunID)
		}
		return nil
	})

	suite.Step("retry failed workflow once via Activity idempotent requestKey", []string{"S-361.4"}, func(ctx *cases.Context) error {
		runID, err := startControlWorkflow(ctx, resolved, "journey-control-failure")
		if err != nil {
			return err
		}
		failed, err := waitControlState(ctx, resolved, runID, func(r map[string]any) bool {
			return stringField(r, "status") == "failed"
		})
		if err != nil {
			return err
		}
		rootID := stringField(failed, "activityId")
		readData, err := callActivityCLI(ctx, resolved, "read", map[string]any{"id": rootID})
		if err != nil {
			return err
		}
		version := 1
		if rec, ok := readData["record"].(map[string]any); ok {
			if v, ok := rec["version"].(float64); ok && v > 0 {
				version = int(v)
			}
		}
		priorChildren := collectActivityChildIDs(ctx, resolved, rootID)
		cmd := map[string]any{
			"id":              rootID,
			"action":          "retry",
			"expectedVersion": version,
			"requestKey":      randomRequestKey(),
		}
		receipt, err := callActivityCLI(ctx, resolved, "control", cmd)
		if err != nil {
			return err
		}
		repeated, err := callActivityCLI(ctx, resolved, "control", cmd)
		if err != nil {
			return err
		}
		if stringField(receipt, "id") == "" || stringField(receipt, "id") != stringField(repeated, "id") {
			return fmt.Errorf("retry did not reuse command receipt (%q vs %q)", stringField(receipt, "id"), stringField(repeated, "id"))
		}
		result, err := waitActivityReceiptExcluding(ctx, resolved, rootID, stringField(receipt, "id"), priorChildren)
		if err != nil {
			return err
		}
		childrenData, err := callActivityCLI(ctx, resolved, "children", map[string]any{"parentId": rootID})
		if err != nil {
			return err
		}
		attemptID := stringField(result, "attemptId")
		attemptRunID := findRetryAttemptRunID(childrenData, attemptID)
		if attemptRunID == "" || attemptRunID == runID {
			return fmt.Errorf("retry did not publish a distinct linked workflow attempt (attemptId=%q, runId=%q)", attemptID, runID)
		}
		origView, err := runCLI(ctx, resolved, "workflow", "runs", "view", runID, "--json=all")
		if err != nil {
			return err
		}
		origData, err := requireSuccessData(origView, "kb workflow runs view "+runID+" --json=all")
		if err != nil {
			return err
		}
		if origMap, ok := origData.(map[string]any); !ok || stringField(origMap, "status") != "failed" {
			return fmt.Errorf("retry replaced original failed run %q", runID)
		}
		_, err = pollTerminalRun(ctx, resolved, attemptRunID, resolved.TerminalTimeout)
		return err
	})

	return suite
}

func startControlWorkflow(ctx *cases.Context, cfg Config, workflowID string) (string, error) {
	res, err := runCLI(ctx, cfg, "workflow", "run", "--workflow-id="+workflowID, "--json")
	if err != nil {
		return "", err
	}
	data, err := requireSuccessData(res, "kb workflow run --workflow-id="+workflowID+" --json")
	if err != nil {
		return "", err
	}
	return extractRunID(data)
}

func waitControlState(ctx *cases.Context, cfg Config, runID string, predicate func(map[string]any) bool) (map[string]any, error) {
	deadline := time.Now().Add(cfg.TerminalTimeout)
	for {
		res, err := runCLI(ctx, cfg, "workflow", "runs", "view", runID, "--json=all")
		if err != nil {
			return nil, err
		}
		data, err := requireSuccessData(res, "kb workflow runs view "+runID+" --json=all")
		if err == nil {
			if m, ok := data.(map[string]any); ok && predicate(m) {
				return m, nil
			}
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("timed out waiting for workflow run %q state", runID)
		}
		time.Sleep(cfg.PollInterval)
	}
}

func callActivityCLI(ctx *cases.Context, cfg Config, subcommand string, input map[string]any) (map[string]any, error) {
	raw, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	res, err := runCLI(ctx, cfg, "activity", subcommand, "--input", string(raw), "--json")
	if err != nil {
		return nil, err
	}
	data, err := requireSuccessData(res, "kb activity "+subcommand+" --json")
	if err != nil {
		return nil, err
	}
	m, ok := data.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("kb activity %s returned non-object data", subcommand)
	}
	return m, nil
}

func readActivityVersion(ctx *cases.Context, cfg Config, activityID string) (int, error) {
	readData, err := callActivityCLI(ctx, cfg, "read", map[string]any{"id": activityID})
	if err != nil {
		return 0, err
	}
	if rec, ok := readData["record"].(map[string]any); ok {
		if v, ok := rec["version"].(float64); ok && v > 0 {
			return int(v), nil
		}
	}
	return 1, nil
}

func sendActivityControl(ctx *cases.Context, cfg Config, activityID, action string, expectedVersion int) (map[string]any, error) {
	return callActivityCLI(ctx, cfg, "control", map[string]any{
		"id":              activityID,
		"action":          action,
		"expectedVersion": expectedVersion,
		"requestKey":      randomRequestKey(),
	})
}

func sendActivityControlWithRetry(ctx *cases.Context, cfg Config, activityID, action string) (map[string]any, error) {
	var lastErr error
	for attempt := 0; attempt < 40; attempt++ {
		ver, err := readActivityVersion(ctx, cfg, activityID)
		if err != nil {
			return nil, err
		}
		receipt, err := sendActivityControl(ctx, cfg, activityID, action, ver)
		if err == nil {
			return receipt, nil
		}
		lastErr = err
		if !strings.Contains(err.Error(), "KB_ACTIVITY_CONFLICT") {
			return nil, err
		}
		time.Sleep(75 * time.Millisecond)
	}
	return nil, lastErr
}

func collectActivityChildIDs(ctx *cases.Context, cfg Config, activityID string) map[string]bool {
	out := make(map[string]bool)
	children, err := callActivityCLI(ctx, cfg, "children", map[string]any{"parentId": activityID})
	if err != nil {
		return out
	}
	records, _ := children["records"].([]any)
	for _, item := range records {
		rec, _ := item.(map[string]any)
		if id := stringField(rec, "id"); id != "" {
			out[id] = true
		}
	}
	return out
}

func waitActivityReceipt(ctx *cases.Context, cfg Config, activityID, receiptID string) (map[string]any, error) {
	return waitActivityReceiptExcluding(ctx, cfg, activityID, receiptID, nil)
}

func waitActivityReceiptExcluding(ctx *cases.Context, cfg Config, activityID, receiptID string, excludeChildIDs map[string]bool) (map[string]any, error) {
	deadline := time.Now().Add(cfg.TerminalTimeout)
	for {
		data, err := callActivityCLI(ctx, cfg, "control-pull", map[string]any{
			"id": receiptID,
		})
		if err == nil {
			if records, ok := data["records"].([]any); ok {
				for _, item := range records {
					rec, _ := item.(map[string]any)
					if stringField(rec, "id") != receiptID {
						continue
					}
					state := stringField(rec, "status")
					if state == "applied" || state == "completed" || state == "rejected" || state == "failed" || state == "acknowledged" {
						return rec, nil
					}
				}
			}
			// Fallback for unit-test stubs that return a single receipt object directly.
			if state := stringField(data, "status"); state == "applied" || state == "completed" || state == "rejected" || state == "failed" {
				return data, nil
			}
		}
		// `activity.control.pull` is owner-scoped; when running as a separate CLI actor,
		// observe the owner-published child attempt on the activity record directly.
		if children, cErr := callActivityCLI(ctx, cfg, "children", map[string]any{"parentId": activityID}); cErr == nil {
			if records, ok := children["records"].([]any); ok {
				for _, item := range records {
					rec, _ := item.(map[string]any)
					childID := stringField(rec, "id")
					if childID == "" || childID == activityID || excludeChildIDs[childID] {
						continue
					}
					return map[string]any{"id": receiptID, "status": "applied", "attemptId": childID}, nil
				}
			}
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("timed out waiting for activity receipt %q on %q", receiptID, activityID)
		}
		time.Sleep(cfg.PollInterval)
	}
}

func hasRunningStep(run map[string]any) bool {
	return anyStep(run, func(step map[string]any) bool {
		return stringField(step, "status") == "running"
	})
}

func hasWaitingApprovalStep(run map[string]any) bool {
	return anyStep(run, func(step map[string]any) bool {
		return stringField(step, "status") == "waiting_approval" && stringField(step, "approvalInteractionId") != ""
	})
}

func findApprovalInteractionID(run map[string]any) string {
	jobs, _ := run["jobs"].([]any)
	for _, j := range jobs {
		jm, _ := j.(map[string]any)
		steps, _ := jm["steps"].([]any)
		for _, s := range steps {
			sm, _ := s.(map[string]any)
			if id := stringField(sm, "approvalInteractionId"); id != "" {
				return id
			}
		}
	}
	return ""
}

func anyStep(run map[string]any, pred func(map[string]any) bool) bool {
	jobs, _ := run["jobs"].([]any)
	for _, j := range jobs {
		jm, _ := j.(map[string]any)
		steps, _ := jm["steps"].([]any)
		for _, s := range steps {
			if sm, ok := s.(map[string]any); ok && pred(sm) {
				return true
			}
		}
	}
	return false
}

func findRetryAttemptRunID(childrenData map[string]any, attemptID string) string {
	records, _ := childrenData["records"].([]any)
	for _, r := range records {
		rm, _ := r.(map[string]any)
		if attemptID != "" && stringField(rm, "id") != attemptID {
			continue
		}
		refs, _ := rm["references"].([]any)
		for _, ref := range refs {
			refMap, _ := ref.(map[string]any)
			entity, _ := refMap["entityRef"].(map[string]any)
			if stringField(entity, "kind") == "workflow-run" {
				return stringField(entity, "id")
			}
		}
	}
	return ""
}

func stringField(m map[string]any, key string) string {
	v, _ := m[key].(string)
	return strings.TrimSpace(v)
}

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func writeEmptyFile(path string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	return os.WriteFile(path, nil, 0o600)
}

func randomRequestKey() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}
