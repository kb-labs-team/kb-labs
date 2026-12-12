package marketplace

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"

	"github.com/kb-labs/clikit/toolchain"
	"github.com/kb-labs/create/v2/contracts"
)

const (
	BootstrapSchema       = "kb.marketplace.bootstrap/v1"
	BootstrapResultSchema = "kb.marketplace.bootstrap-result/v1"
)

type BootstrapPnpm struct {
	Node   string `json:"node"`
	Script string `json:"script"`
}

type BootstrapSealedArtifact struct {
	Package string `json:"package"`
	SHA256  string `json:"sha256"`
}

type BootstrapRequest struct {
	Schema           string                            `json:"schema"`
	Adapters         []contracts.MarketplacePackagePin `json:"adapters"`
	PreservedEntries []PreservedEntry                  `json:"preservedEntries,omitempty"`
	SealedArtifacts  []BootstrapSealedArtifact         `json:"sealedArtifacts"`
	Pnpm             BootstrapPnpm                     `json:"pnpm"`
}

type BootstrapSource struct {
	Kind string `json:"kind"`
	URL  string `json:"url"`
}

type BootstrapInstalled struct {
	ID              string          `json:"id"`
	Package         string          `json:"package"`
	Version         string          `json:"version"`
	SHA256          string          `json:"sha256"`
	Integrity       string          `json:"integrity"`
	Source          BootstrapSource `json:"source"`
	SignatureStatus string          `json:"signatureStatus"`
}

type BootstrapResult struct {
	Schema    string               `json:"schema"`
	Installed []BootstrapInstalled `json:"installed"`
}

type BootstrapEnvelope struct {
	OK    bool             `json:"ok"`
	Data  *BootstrapResult `json:"data,omitempty"`
	Error *struct {
		Code    string         `json:"code"`
		Message string         `json:"message"`
		Cause   string         `json:"cause,omitempty"`
		Hint    string         `json:"hint,omitempty"`
		Details map[string]any `json:"details,omitempty"`
	} `json:"error,omitempty"`
}

type BootstrapRunner func(context.Context, toolchain.Invocation) (toolchain.Result, error)

// MachineBootstrapper calls the staged Marketplace app's one-shot command.
// Resolution and package placement remain owned by Marketplace.
type MachineBootstrapper struct {
	NodePath   string
	PnpmScript string
	Runner     BootstrapRunner
}

func (bootstrapper MachineBootstrapper) Bootstrap(ctx context.Context, stageRoot string, pins []contracts.MarketplacePackagePin, preserved []PreservedEntry, sealed []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
	if stageRoot == "" || len(pins) == 0 && len(preserved) == 0 {
		return nil, fmt.Errorf("Marketplace bootstrap requires a staged root and default pins or preserved entries")
	}
	nodePath, pnpmScript := bootstrapper.NodePath, bootstrapper.PnpmScript
	if nodePath == "" || pnpmScript == "" {
		resolvedNode, resolvedScript, err := toolchain.PnpmExecutable()
		if err != nil {
			return nil, fmt.Errorf("resolve pinned pnpm runtime for Marketplace bootstrap: %w", err)
		}
		if nodePath == "" {
			nodePath = resolvedNode
		}
		if pnpmScript == "" {
			pnpmScript = resolvedScript
		}
	}
	nodePath, err := filepath.Abs(nodePath)
	if err != nil {
		return nil, fmt.Errorf("resolve Node.js executable for Marketplace bootstrap: %w", err)
	}
	pnpmScript, err = filepath.Abs(pnpmScript)
	if err != nil {
		return nil, fmt.Errorf("resolve pinned pnpm script for Marketplace bootstrap: %w", err)
	}
	stageRoot, err = filepath.Abs(stageRoot)
	if err != nil {
		return nil, fmt.Errorf("resolve Marketplace bootstrap stage: %w", err)
	}
	entrypoint := filepath.Join(stageRoot, "node_modules", "@kb-labs", "marketplace-app", "dist", "bin.js")
	if _, err := os.Stat(entrypoint); err != nil {
		return nil, fmt.Errorf("resolve staged Marketplace bootstrap entrypoint: %w", err)
	}
	request := BootstrapRequest{
		Schema:           BootstrapSchema,
		Adapters:         append([]contracts.MarketplacePackagePin(nil), pins...),
		PreservedEntries: append([]PreservedEntry(nil), preserved...),
		Pnpm:             BootstrapPnpm{Node: nodePath, Script: pnpmScript},
	}
	for _, artifact := range sealed {
		if artifact.Package == "" || artifact.SHA256 == "" {
			return nil, fmt.Errorf("sealed platform artifact must declare package and SHA-256")
		}
		request.SealedArtifacts = append(request.SealedArtifacts, BootstrapSealedArtifact{Package: artifact.Package, SHA256: artifact.SHA256})
	}
	sort.Slice(request.SealedArtifacts, func(i, j int) bool { return request.SealedArtifacts[i].Package < request.SealedArtifacts[j].Package })
	input, err := json.Marshal(request)
	if err != nil {
		return nil, fmt.Errorf("encode Marketplace bootstrap request: %w", err)
	}
	runner := bootstrapper.Runner
	if runner == nil {
		runner = toolchain.Run
	}
	command, err := runner(ctx, toolchain.Invocation{
		Tool: "Marketplace bootstrap", Executable: nodePath,
		Args: []string{entrypoint, "bootstrap-adapters", "--json"}, Dir: stageRoot,
		Operation: toolchain.OperationPackageManager, SafeCaptureOutput: true,
		MaxCapturedOutputBytes: 64 * 1024, Stdin: bytes.NewReader(input),
	})
	if err != nil {
		return nil, fmt.Errorf("run Marketplace bootstrap command: %w", err)
	}
	var envelope BootstrapEnvelope
	if err := json.Unmarshal([]byte(command.Stdout), &envelope); err != nil {
		return nil, fmt.Errorf("decode Marketplace bootstrap response: %w", err)
	}
	if !envelope.OK {
		if envelope.Error == nil {
			return nil, fmt.Errorf("Marketplace bootstrap returned a failed response without an error envelope")
		}
		return nil, fmt.Errorf("Marketplace bootstrap failed: %s: %s", envelope.Error.Code, envelope.Error.Message)
	}
	if envelope.Data == nil || envelope.Data.Schema != BootstrapResultSchema {
		return nil, fmt.Errorf("Marketplace bootstrap response has an unsupported result schema")
	}
	installed := make([]contracts.MarketplaceInstallRecord, 0, len(envelope.Data.Installed))
	for _, record := range envelope.Data.Installed {
		installed = append(installed, contracts.MarketplaceInstallRecord{
			ID: record.ID, Package: record.Package, Spec: record.Package + "@" + record.Version,
			Version: record.Version, SHA256: record.SHA256, Integrity: record.Integrity,
			PrimaryKind: "adapter", Source: record.Source.Kind, SourceURL: record.Source.URL,
			SignatureStatus: record.SignatureStatus,
		})
	}
	return installed, nil
}

func DecodeBootstrapRequest(reader io.Reader) (BootstrapRequest, error) {
	var request BootstrapRequest
	if err := json.NewDecoder(reader).Decode(&request); err != nil {
		return BootstrapRequest{}, err
	}
	if request.Schema != BootstrapSchema || len(request.Adapters) == 0 && len(request.PreservedEntries) == 0 || request.Pnpm.Node == "" || request.Pnpm.Script == "" {
		return BootstrapRequest{}, fmt.Errorf("invalid Marketplace bootstrap request")
	}
	return request, nil
}
