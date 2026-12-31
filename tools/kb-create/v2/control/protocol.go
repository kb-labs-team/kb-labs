// Package control is the launcher's local control channel (ADR-0045): a small
// versioned JSON protocol served on loopback with a bearer token. It is the
// only bridge from the host (and Studio through it) to launcher lifecycle
// operations. The wire contract is pinned by the JSON fixtures in
// core/platform/src/launcher-control/fixtures, shared with the TS client.
package control

import (
	"github.com/kb-labs/clikit/diag"
	"time"

	"github.com/kb-labs/create/v2/host"
)

// ProtocolVersion is the wire protocol version; endpoints live under /v1.
const ProtocolVersion = 1

// File is control.json: how a local client finds and authenticates to the
// launcher. It is written 0600 and removed when the launcher exits.
type File struct {
	Protocol        int    `json:"protocol"`
	Address         string `json:"address"`
	Token           string `json:"token"`
	PID             int    `json:"pid"`
	ProcessIdentity string `json:"processIdentity"`
	Version         string `json:"version"`
}

// LauncherInfo identifies the running launcher.
type LauncherInfo struct {
	Version   string    `json:"version"`
	PID       int       `json:"pid"`
	StartedAt time.Time `json:"startedAt"`
}

// QueueSummary counts update requests by state.
type QueueSummary struct {
	Pending int `json:"pending"`
}

// StatusResponse is the body of GET /v1/status.
type StatusResponse struct {
	OK                   bool              `json:"ok"`
	Protocol             int               `json:"protocol"`
	Launcher             LauncherInfo      `json:"launcher"`
	Host                 host.Status       `json:"host"`
	UpdateRequests       QueueSummary      `json:"updateRequests"`
	LastRestartOperation *RestartOperation `json:"lastRestartOperation,omitempty"`
}

// RestartOperation describes a durable two-phase async host restart (ADR-0066 / ADR-0073).
type RestartOperation struct {
	OperationID          string     `json:"operationId"`
	Status               string     `json:"status"`
	Interrupt            bool       `json:"interrupt,omitempty"`
	PriorBootID          string     `json:"priorBootId,omitempty"`
	NewBootID            string     `json:"newBootId,omitempty"`
	TargetConfigRevision string     `json:"targetConfigRevision,omitempty"`
	ActiveConfigRevision string     `json:"activeConfigRevision,omitempty"`
	TargetVersion        string     `json:"targetVersion,omitempty"`
	RunningVersion       string     `json:"runningVersion,omitempty"`
	UpdateOperationID    string     `json:"updateOperationId,omitempty"`
	RolledBack           bool       `json:"rolledBack,omitempty"`
	FailureReason        string     `json:"failureReason,omitempty"`
	NextCommand          string     `json:"nextCommand,omitempty"`
	RequestedBy          string     `json:"requestedBy,omitempty"`
	StartedAt            time.Time  `json:"startedAt"`
	UpdatedAt            time.Time  `json:"updatedAt"`
	FinishedAt           *time.Time `json:"finishedAt,omitempty"`
}

// PrepareRestartRequest is the body of POST /v1/host/restart/prepare.
type PrepareRestartRequest struct {
	Interrupt            bool   `json:"interrupt,omitempty"`
	PriorBootID          string `json:"priorBootId,omitempty"`
	TargetConfigRevision string `json:"targetConfigRevision,omitempty"`
	TargetVersion        string `json:"targetVersion,omitempty"`
	UpdateOperationID    string `json:"updateOperationId,omitempty"`
	RequestedBy          string `json:"requestedBy,omitempty"`
}

// PrepareRestartResponse is the 200 body of POST /v1/host/restart/prepare.
type PrepareRestartResponse struct {
	OK           bool             `json:"ok"`
	Protocol     int              `json:"protocol"`
	Deduplicated bool             `json:"deduplicated"`
	Operation    RestartOperation `json:"operation"`
}

// CommitRestartRequest is the body of POST /v1/host/restart/commit.
type CommitRestartRequest struct {
	OperationID string `json:"operationId"`
}

// CommitRestartResponse is the 202 body of POST /v1/host/restart/commit.
type CommitRestartResponse struct {
	OK        bool             `json:"ok"`
	Protocol  int              `json:"protocol"`
	Operation RestartOperation `json:"operation"`
}

// RestartOperationResponse is the 200 body of GET /v1/host/restart/{id}.
type RestartOperationResponse struct {
	OK        bool             `json:"ok"`
	Protocol  int              `json:"protocol"`
	Operation RestartOperation `json:"operation"`
}

// RestartRequest controls whether the caller explicitly interrupts active work.
type RestartRequest struct {
	Interrupt bool `json:"interrupt"`
}

// RestartResponse is the body of POST /v1/host/restart.
type RestartResponse struct {
	OK       bool            `json:"ok"`
	Protocol int             `json:"protocol"`
	Stopped  host.StopResult `json:"stopped"`
	Host     host.Info       `json:"host"`
}

// UpdateRequestInput is the body of POST /v1/update-request. Exactly one of
// Version and Channel must be set.
type UpdateRequestInput struct {
	Version     string `json:"version,omitempty"`
	Channel     string `json:"channel,omitempty"`
	RequestedBy string `json:"requestedBy,omitempty"`
}

// UpdateRequest is a recorded, not yet executed, update request.
type UpdateRequest struct {
	ID          string    `json:"id"`
	Status      string    `json:"status"`
	Version     string    `json:"version,omitempty"`
	Channel     string    `json:"channel,omitempty"`
	RequestedBy string    `json:"requestedBy,omitempty"`
	CreatedAt   time.Time `json:"createdAt"`
}

// UpdateRequestResponse is the 202 body of POST /v1/update-request.
type UpdateRequestResponse struct {
	OK       bool          `json:"ok"`
	Protocol int           `json:"protocol"`
	Request  UpdateRequest `json:"request"`
}

// CoordinatedPlugin identifies a compatible Marketplace plugin version to pre-stage with a major upgrade.
type CoordinatedPlugin struct {
	ID      string `json:"id"`
	Version string `json:"version"`
}

// UpdateOperation describes a durable async platform update operation (ADR-0073).
type UpdateOperation struct {
	OperationID        string              `json:"operationId"`
	Phase              string              `json:"phase"`
	TargetVersion      string              `json:"targetVersion"`
	Channel            string              `json:"channel"`
	CatalogDigest      string              `json:"catalogDigest"`
	InstalledVersion   string              `json:"installedVersion,omitempty"`
	RunningVersion     string              `json:"runningVersion,omitempty"`
	IdempotencyKey     string              `json:"idempotencyKey,omitempty"`
	CoordinatedPlugins []CoordinatedPlugin `json:"coordinatedPlugins,omitempty"`
	PausedPlugins      []string            `json:"pausedPlugins,omitempty"`
	FailureCode        string              `json:"failureCode,omitempty"`
	FailureReason      string              `json:"failureReason,omitempty"`
	NextCommand        string              `json:"nextCommand,omitempty"`
	RequestedBy        string              `json:"requestedBy,omitempty"`
	StartedAt          time.Time           `json:"startedAt"`
	UpdatedAt          time.Time           `json:"updatedAt"`
	FinishedAt         *time.Time          `json:"finishedAt,omitempty"`
}

// ApplyUpdateRequest is the body of POST /v1/update/apply.
type ApplyUpdateRequest struct {
	TargetVersion            string              `json:"targetVersion"`
	Channel                  string              `json:"channel"`
	CatalogDigest            string              `json:"catalogDigest"`
	IdempotencyKey           string              `json:"idempotencyKey,omitempty"`
	CoordinatedPlugins       []CoordinatedPlugin `json:"coordinatedPlugins,omitempty"`
	PauseIncompatiblePlugins []string            `json:"pauseIncompatiblePlugins,omitempty"`
	RequestedBy              string              `json:"requestedBy,omitempty"`
}

// ApplyUpdateResponse is the 202 body of POST /v1/update/apply.
type ApplyUpdateResponse struct {
	OK           bool            `json:"ok"`
	Protocol     int             `json:"protocol"`
	Deduplicated bool            `json:"deduplicated"`
	Operation    UpdateOperation `json:"operation"`
}

// UpdateOperationResponse is the 200 body of GET /v1/update/operations/{id}.
type UpdateOperationResponse struct {
	OK        bool            `json:"ok"`
	Protocol  int             `json:"protocol"`
	Operation UpdateOperation `json:"operation"`
}

// ErrorResponse wraps the unified error envelope.
type ErrorResponse struct {
	OK    bool       `json:"ok"`
	Error *diag.Diag `json:"error"`
}
