package control

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/kb-labs/create/v2/host"
)

func TestAsyncRestartEndpointsAndConflictStatus(t *testing.T) {
	server, _, state := startServer(t)
	now := time.Now().UTC()
	server.PrepareRestart = func(_ context.Context, req PrepareRestartRequest) (PrepareRestartResponse, error) {
		if !req.Interrupt {
			failure, err := host.RestartWorkInFlight(
				[]host.ActiveWorkItem{{Kind: host.ActiveWorkWorkflow, ID: "wf-1", OwningService: "workflow"}},
				"kb-create restart --interrupt",
			)
			if err != nil {
				return PrepareRestartResponse{}, err
			}
			return PrepareRestartResponse{}, failure
		}
		return PrepareRestartResponse{
			OK:       true,
			Protocol: ProtocolVersion,
			Operation: RestartOperation{
				OperationID: "rst_test_1",
				Status:      "prepared",
				Interrupt:   true,
				StartedAt:   now,
				UpdatedAt:   now,
			},
		}, nil
	}
	server.CommitRestart = func(_ context.Context, req CommitRestartRequest) (CommitRestartResponse, error) {
		return CommitRestartResponse{
			OK:       true,
			Protocol: ProtocolVersion,
			Operation: RestartOperation{
				OperationID: req.OperationID,
				Status:      "restarting",
				StartedAt:   now,
				UpdatedAt:   now,
			},
		}, nil
	}
	server.GetRestartOperation = func(_ context.Context, id string) (RestartOperation, bool, error) {
		if id != "rst_test_1" {
			return RestartOperation{}, false, nil
		}
		return RestartOperation{OperationID: id, Status: "succeeded", StartedAt: now, UpdatedAt: now}, true, nil
	}

	status, body, _ := call(t, server, http.MethodPost, "/v1/host/restart/prepare", server.Token(), PrepareRestartRequest{Interrupt: false}, nil)
	if status != http.StatusConflict || !strings.Contains(string(body), "KB_RESTART_WORK_IN_FLIGHT") {
		t.Fatalf("conflict prepare: status=%d body=%s", status, body)
	}

	server.PrepareRestart = func(_ context.Context, _ PrepareRestartRequest) (PrepareRestartResponse, error) {
		failure, err := host.HostActiveWork(
			[]host.ActiveWorkItem{{Kind: host.ActiveWorkProjectRuntimeReload, ID: "proj-1", OwningService: "host"}},
			"kb-create restart --interrupt",
		)
		if err != nil {
			return PrepareRestartResponse{}, err
		}
		return PrepareRestartResponse{}, failure
	}
	status, body, _ = call(t, server, http.MethodPost, "/v1/host/restart/prepare", server.Token(), PrepareRestartRequest{Interrupt: false}, nil)
	if status != http.StatusConflict || !strings.Contains(string(body), "KB_HOST_ACTIVE_WORK") {
		t.Fatalf("host active work conflict prepare: status=%d body=%s", status, body)
	}
	server.PrepareRestart = func(_ context.Context, req PrepareRestartRequest) (PrepareRestartResponse, error) {
		return PrepareRestartResponse{
			OK:       true,
			Protocol: ProtocolVersion,
			Operation: RestartOperation{
				OperationID: "rst_test_1",
				Status:      "prepared",
				Interrupt:   true,
				StartedAt:   now,
				UpdatedAt:   now,
			},
		}, nil
	}

	client, err := Connect(state)
	if err != nil {
		t.Fatal(err)
	}
	prep, err := client.PrepareRestart(context.Background(), PrepareRestartRequest{Interrupt: true})
	if err != nil || prep.Operation.OperationID != "rst_test_1" {
		t.Fatalf("prepare: %+v err=%v", prep, err)
	}
	commit, err := client.CommitRestart(context.Background(), CommitRestartRequest{OperationID: prep.Operation.OperationID})
	if err != nil || commit.Operation.Status != "restarting" {
		t.Fatalf("commit: %+v err=%v", commit, err)
	}
	fetched, err := client.GetRestartOperation(context.Background(), prep.Operation.OperationID)
	if err != nil || fetched.Operation.Status != "succeeded" {
		t.Fatalf("get op: %+v err=%v", fetched, err)
	}
}
