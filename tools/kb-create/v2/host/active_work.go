package host

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"strconv"
	"time"

	"github.com/kb-labs/clikit/diag"
)

type ActiveWorkKind string

const (
	ActiveWorkWorkflow                    ActiveWorkKind = "workflow"
	ActiveWorkJob                         ActiveWorkKind = "job"
	ActiveWorkServiceJob                  ActiveWorkKind = "service-job"
	ActiveWorkLongCommand                 ActiveWorkKind = "long-command"
	ActiveWorkProjectRuntimeIndeterminate ActiveWorkKind = "project-runtime-indeterminate"
	ActiveWorkProjectRuntimeStartup       ActiveWorkKind = "project-runtime-startup"
	ActiveWorkProjectRuntimeReload        ActiveWorkKind = "project-runtime-reload"
	ActiveWorkProjectRuntimeDraining      ActiveWorkKind = "project-runtime-draining"
	ActiveWorkProjectRuntimeCleanup       ActiveWorkKind = "project-runtime-cleanup"
)

type ActiveWorkItem struct {
	Kind          ActiveWorkKind `json:"kind"`
	ID            string         `json:"id"`
	OwningService string         `json:"owningService"`
}

func NewDrainToken() (string, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw[:]), nil
}

// RestartWorkInFlight preserves KB_RESTART_WORK_IN_FLIGHT for existing control callers.
func RestartWorkInFlight(items []ActiveWorkItem, interruptCommand string) (*diag.Diag, error) {
	if len(items) == 0 || interruptCommand == "" {
		return nil, fmt.Errorf("active-work refusal requires work items and an interrupt command")
	}
	for _, item := range items {
		if item.ID == "" || item.OwningService == "" || !validActiveWorkKind(item.Kind) {
			return nil, fmt.Errorf("active-work refusal contains an incomplete work item")
		}
	}
	return diag.FromCatalog("KB_RESTART_WORK_IN_FLIGHT", map[string]string{"interruptCommand": interruptCommand},
		diag.WithMeta(map[string]any{"items": items}))
}

// HostActiveWork returns the catalogued KB_HOST_ACTIVE_WORK diagnostic for active or indeterminate work.
func HostActiveWork(items []ActiveWorkItem, interruptCommand string) (*diag.Diag, error) {
	if len(items) == 0 || interruptCommand == "" {
		return nil, fmt.Errorf("active-work refusal requires work items and an interrupt command")
	}
	for _, item := range items {
		if item.ID == "" || item.OwningService == "" || !validActiveWorkKind(item.Kind) {
			return nil, fmt.Errorf("active-work refusal contains an incomplete work item")
		}
	}
	return diag.FromCatalog("KB_HOST_ACTIVE_WORK", map[string]string{"interruptCommand": interruptCommand},
		diag.WithMeta(map[string]any{"items": items}))
}

// HostControlTimeout returns KB_HOST_CONTROL_TIMEOUT when a control call times out without confirming shutdown.
func HostControlTimeout(operation string, timeout time.Duration, cause error) error {
	meta := map[string]any{
		"operation": operation,
		"timeoutMs": strconv.FormatInt(timeout.Milliseconds(), 10),
	}
	var opts []diag.Opt
	opts = append(opts, diag.WithMeta(meta))
	if cause != nil {
		opts = append(opts, diag.WithCauseAndReason(cause.Error()))
	}
	diagnostic, err := diag.FromCatalog("KB_HOST_CONTROL_TIMEOUT", nil, opts...)
	if err != nil {
		return err
	}
	return diagnostic
}

// HostControlUnavailable returns KB_HOST_CONTROL_UNAVAILABLE when the host control endpoint rejects or fails a call.
func HostControlUnavailable(address string, cause error) error {
	reason := "host control endpoint is unavailable"
	if cause != nil && cause.Error() != "" {
		reason = cause.Error()
	}
	hint := "Check host health and active work, or rerun with --interrupt to force a restart."
	if address != "" {
		hint = fmt.Sprintf("Check host control endpoint %s and active work, or rerun with --interrupt to force a restart.", address)
	}
	diagnostic, err := diag.FromCatalog("KB_HOST_CONTROL_UNAVAILABLE", nil,
		diag.WithHint(hint),
		diag.WithCauseAndReason(reason))
	if err != nil {
		return err
	}
	return diagnostic
}

// HostIdentityUnverified returns KB_HOST_IDENTITY_UNVERIFIED when signaling is blocked without sending any OS signal.
func HostIdentityUnverified(pid int, platformRoot, reason string) *diag.Diag {
	meta := map[string]any{
		"pid":          strconv.Itoa(pid),
		"platformRoot": platformRoot,
		"reason":       reason,
	}
	diagnostic, err := diag.FromCatalog("KB_HOST_IDENTITY_UNVERIFIED", nil, diag.WithMeta(meta))
	if err != nil {
		return diag.New("KB_HOST_IDENTITY_UNVERIFIED", "The target host process identity could not be verified; no OS signal was sent.", diag.WithMeta(meta))
	}
	return diagnostic
}

func validActiveWorkKind(kind ActiveWorkKind) bool {
	switch kind {
	case ActiveWorkWorkflow,
		ActiveWorkJob,
		ActiveWorkServiceJob,
		ActiveWorkLongCommand,
		ActiveWorkProjectRuntimeIndeterminate,
		ActiveWorkProjectRuntimeStartup,
		ActiveWorkProjectRuntimeReload,
		ActiveWorkProjectRuntimeDraining,
		ActiveWorkProjectRuntimeCleanup:
		return true
	default:
		return false
	}
}
