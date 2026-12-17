// Package diagnostics builds redacted, attachable failure dossiers. Raw logs
// remain local; any secret key supplied by the engine is replaced before write.
package diagnostics

import (
	"encoding/json"
	"fmt"
	"github.com/kb-labs/clikit/diag"
	"os"
	"path/filepath"

	"strings"
	"unicode/utf8"

	"github.com/kb-labs/create/v2/contracts"
)

type Dossier struct {
	PostFailureResourceState map[string]bool      `json:"postFailureResourceState,omitempty"`
	CorrelationID            string               `json:"correlationId"`
	Error                    *diag.Diag           `json:"error"`
	PlanHash                 string               `json:"planHash"`
	ReleaseDigest            string               `json:"releaseDigest,omitempty"`
	ScenarioStateDigest      string               `json:"scenarioStateDigest,omitempty"`
	ReceiptID                string               `json:"receiptId,omitempty"`
	SnapshotID               string               `json:"snapshotId,omitempty"`
	Stage                    contracts.ErrorStage `json:"stage"`
	Toolchain                map[string]string    `json:"toolchain,omitempty"`
	ConfigHashes             map[string]string    `json:"configHashes,omitempty"`
	ServiceGraph             []string             `json:"serviceGraph,omitempty"`
	Journal                  []string             `json:"journal,omitempty"`
	Logs                     []string             `json:"logs,omitempty"`
	LogPath                  string               `json:"logPath,omitempty"`
}

const packageManagerStderrTailLimit = 4096

func Redact(value string, secrets []string) string {
	result := value
	for _, secret := range secrets {
		if secret != "" {
			result = strings.ReplaceAll(result, secret, "[REDACTED]")
		}
	}
	return result
}
func Write(directory string, dossier Dossier, secrets []string) (string, error) {
	if dossier.CorrelationID == "" {
		return "", fmt.Errorf("diagnostic correlation ID is required")
	}
	if dossier.Error != nil {
		if state, ok := dossier.Error.Data.(contracts.PrivateDiagnosticState); ok {
			dossier.PostFailureResourceState = state.PostFailureResourceState
		}
		if state, ok := dossier.Error.Meta["postFailureResourceState"].(map[string]bool); ok {
			dossier.PostFailureResourceState = state
		}
		delete(dossier.Error.Meta, "postFailureResourceState")
		dossier.Error.Reason = diag.RedactText(Redact(dossier.Error.Reason, secrets))
		dossier.Error.Cause = diag.RedactText(Redact(dossier.Error.Cause, secrets))
		for key, value := range dossier.Error.Meta {
			if text, ok := value.(string); ok {
				text = Redact(text, secrets)
				text = diag.RedactText(text)
				if key == "packageManagerStderrTail" {
					text = tail(text, packageManagerStderrTailLimit)
				}
				dossier.Error.Meta[key] = text
			}
		}
	}
	for i := range dossier.Journal {
		dossier.Journal[i] = Redact(dossier.Journal[i], secrets)
	}
	for i := range dossier.Logs {
		dossier.Logs[i] = Redact(dossier.Logs[i], secrets)
	}
	data, err := json.MarshalIndent(dossier, "", "  ")
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(directory, 0o750); err != nil {
		return "", err
	}
	path := filepath.Join(directory, dossier.CorrelationID+".json")
	if err := os.WriteFile(path, append(data, '\n'), 0o600); err != nil {
		return "", err
	}
	return path, nil
}

func tail(value string, limit int) string {
	value = strings.ToValidUTF8(value, "�")
	data := []byte(value)
	if len(data) > limit {
		data = data[len(data)-limit:]
		for len(data) > 0 && !utf8.Valid(data) {
			data = data[1:]
		}
	}
	return string(data)
}
