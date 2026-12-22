// Package cases provides the Journey Step/Suite DSL and strict writers/validators
// for kb.qa-case-run/v3 and kb.service-journey/v1 reports.
package cases

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/kb-labs/kb-journey/internal/diag"
)

const (
	// CaseRunSchema is the strict QA case evidence run schema (additionalProperties: false).
	CaseRunSchema = "kb.qa-case-run/v3"

	// ServiceJourneySchema wraps CaseRun for compatibility with existing coverage consumers.
	ServiceJourneySchema = "kb.service-journey/v1"
)

var (
	claimIDRe = regexp.MustCompile(`^(S|PC)-[0-9]{3}\.[0-9]+$`)
	digestRe  = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

// Claim represents one verified claim entry in kb.qa-case-run/v3.
// NO extra fields may be added (JSON schema sets additionalProperties: false).
type Claim struct {
	ClaimID      string `json:"claimId"`
	Kind         string `json:"kind"`
	Status       string `json:"status"`
	ConfigRef    string `json:"configRef,omitempty"`
	ConfigDigest string `json:"configDigest,omitempty"`
	LogRef       string `json:"logRef,omitempty"`
	LogDigest    string `json:"logDigest,omitempty"`
}

// CaseRun represents the strict kb.qa-case-run/v3 envelope.
// NO extra fields may be added (JSON schema sets additionalProperties: false).
type CaseRun struct {
	Schema      string            `json:"schema"`
	RunID       string            `json:"runId"`
	Mode        string            `json:"mode"`
	CandidateID string            `json:"candidateId,omitempty"`
	Profile     map[string]string `json:"profile,omitempty"`
	Selection   []string          `json:"selection,omitempty"`
	Claims      []Claim           `json:"claims"`
}

// ServiceStep records one step entry inside a kb.service-journey/v1 report.
type ServiceStep struct {
	Name            string   `json:"name"`
	Capability      string   `json:"capability,omitempty"`
	Mode            string   `json:"mode"`
	Cases           []string `json:"cases,omitempty"`
	Status          string   `json:"status"`
	DurationSeconds float64  `json:"duration_seconds"`
	Message         string   `json:"message,omitempty"`
	DiagBundle      string   `json:"diag_bundle,omitempty"`
}

// ServiceJourneyReport wraps a strict kb.qa-case-run/v3 record in the legacy
// kb.service-journey/v1 envelope consumed by scoreboard/coverage tools.
type ServiceJourneyReport struct {
	Schema     string        `json:"schema"`
	RunID      string        `json:"run_id"`
	Status     string        `json:"status"`
	StartedAt  time.Time     `json:"started_at"`
	FinishedAt time.Time     `json:"finished_at"`
	Steps      []ServiceStep `json:"steps"`
	CaseRun    *CaseRun      `json:"case_run"`
}

// AllowedRootKeys is the exact allowlist of kb.qa-case-run/v3 root keys.
var AllowedRootKeys = map[string]bool{
	"schema":      true,
	"runId":       true,
	"mode":        true,
	"candidateId": true,
	"profile":     true,
	"selection":   true,
	"claims":      true,
}

// AllowedClaimKeys is the exact allowlist of kb.qa-case-run/v3 per-claim keys.
var AllowedClaimKeys = map[string]bool{
	"claimId":      true,
	"kind":         true,
	"status":       true,
	"configRef":    true,
	"configDigest": true,
	"logRef":       true,
	"logDigest":    true,
}

// ValidateCaseRun validates a CaseRun against the kb.qa-case-run/v3 contract.
// When reportDir is non-empty, every configRef and logRef is verified to stay
// inside reportDir and match its lowercase 64-hex sha256 digest on disk.
func ValidateCaseRun(r *CaseRun, reportDir string) error {
	if r == nil {
		return errors.New("case run is nil")
	}
	if r.Schema != CaseRunSchema {
		return fmt.Errorf("invalid schema %q (expected %q)", r.Schema, CaseRunSchema)
	}
	if strings.TrimSpace(r.RunID) == "" {
		return errors.New("runId is required")
	}
	if r.Mode != "local" && r.Mode != "secured" {
		return fmt.Errorf("invalid mode %q (expected local or secured)", r.Mode)
	}
	if r.Profile != nil {
		if len(r.Profile) == 0 {
			return errors.New("profile must not be empty when present")
		}
		for k, v := range r.Profile {
			if strings.TrimSpace(k) == "" || strings.TrimSpace(v) == "" {
				return fmt.Errorf("profile entry %q must have non-empty key and value", k)
			}
		}
	}
	for _, s := range r.Selection {
		if strings.TrimSpace(s) == "" {
			return errors.New("selection entries must be non-empty")
		}
	}
	if r.Claims == nil {
		return errors.New("claims must be an array (not null)")
	}
	for i, c := range r.Claims {
		if !claimIDRe.MatchString(c.ClaimID) {
			return fmt.Errorf("claims[%d].claimId %q does not match ^(S|PC)-[0-9]{3}\\.[0-9]+$", i, c.ClaimID)
		}
		if c.Kind != "journey" && c.Kind != "e2e" && c.Kind != "unit" {
			return fmt.Errorf("claims[%d].kind %q must be journey, e2e, or unit", i, c.Kind)
		}
		if c.Status != "PASS" && c.Status != "FAIL" {
			return fmt.Errorf("claims[%d].status %q must be PASS or FAIL", i, c.Status)
		}
		if err := validateEvidenceRef(reportDir, fmt.Sprintf("claims[%d].config", i), c.ConfigRef, c.ConfigDigest); err != nil {
			return err
		}
		if err := validateEvidenceRef(reportDir, fmt.Sprintf("claims[%d].log", i), c.LogRef, c.LogDigest); err != nil {
			return err
		}
		if reportDir != "" && c.LogRef != "" {
			if err := verifyStepLogSidecars(reportDir, fmt.Sprintf("claims[%d].log", i), c.LogRef); err != nil {
				return err
			}
		}
	}
	return nil
}

// ValidateCaseRunRawJSON enforces additionalProperties: false on arbitrary JSON
// bytes before decoding and validating semantics.
func ValidateCaseRunRawJSON(data []byte, reportDir string) (*CaseRun, error) {
	var rawRoot map[string]json.RawMessage
	if err := json.Unmarshal(data, &rawRoot); err != nil {
		return nil, fmt.Errorf("decode case run JSON: %w", err)
	}
	for k := range rawRoot {
		if !AllowedRootKeys[k] {
			return nil, fmt.Errorf("unexpected root key %q in %s", k, CaseRunSchema)
		}
	}
	for _, req := range []string{"schema", "runId", "mode", "claims"} {
		if _, ok := rawRoot[req]; !ok {
			return nil, fmt.Errorf("missing required root key %q in %s", req, CaseRunSchema)
		}
	}
	var rawClaims []map[string]json.RawMessage
	if err := json.Unmarshal(rawRoot["claims"], &rawClaims); err != nil {
		return nil, fmt.Errorf("decode claims array: %w", err)
	}
	for i, rc := range rawClaims {
		for k := range rc {
			if !AllowedClaimKeys[k] {
				return nil, fmt.Errorf("unexpected key %q in claims[%d] of %s", k, i, CaseRunSchema)
			}
		}
		for _, req := range []string{"claimId", "kind", "status"} {
			if _, ok := rc[req]; !ok {
				return nil, fmt.Errorf("missing required key %q in claims[%d]", req, i)
			}
		}
	}

	var parsed CaseRun
	if err := json.Unmarshal(data, &parsed); err != nil {
		return nil, err
	}
	if err := ValidateCaseRun(&parsed, reportDir); err != nil {
		return nil, err
	}
	return &parsed, nil
}

func validateEvidenceRef(reportDir, label, ref, digest string) error {
	if ref == "" && digest == "" {
		return nil
	}
	if ref == "" || digest == "" {
		return fmt.Errorf("%sRef and %sDigest must both be present or both omitted", label, label)
	}
	if !digestRe.MatchString(digest) {
		return fmt.Errorf("%sDigest %q must be lowercase 64-hex sha256", label, digest)
	}
	if filepath.IsAbs(ref) || strings.HasPrefix(ref, "/") || strings.ContainsRune(ref, '\\') {
		return fmt.Errorf("%sRef %q must be a relative POSIX path", label, ref)
	}
	clean := filepath.ToSlash(filepath.Clean(filepath.FromSlash(ref)))
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") || strings.Contains(clean, "/../") {
		return fmt.Errorf("%sRef %q escapes report directory", label, ref)
	}
	if reportDir != "" {
		absReport, err := filepath.EvalSymlinks(reportDir)
		if err != nil {
			return fmt.Errorf("resolve report dir: %w", err)
		}
		full := filepath.Join(absReport, filepath.FromSlash(clean))
		resolved, err := filepath.EvalSymlinks(full)
		if err != nil {
			return fmt.Errorf("%sRef %q does not exist: %w", label, ref, err)
		}
		rel, err := filepath.Rel(absReport, resolved)
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
			return fmt.Errorf("%sRef %q escapes report directory via symlink", label, ref)
		}
		actual, err := SHA256File(resolved)
		if err != nil {
			return err
		}
		if actual != digest {
			return fmt.Errorf("%sDigest mismatch for %q: declared=%s actual=%s", label, ref, digest, actual)
		}
	}
	return nil
}

// WriteCaseRunJSON validates and atomically writes a strict kb.qa-case-run/v3 JSON file.
func WriteCaseRunJSON(path string, r *CaseRun, reportDir string) error {
	if r != nil && r.Claims == nil {
		r.Claims = []Claim{}
	}
	if err := ValidateCaseRun(r, reportDir); err != nil {
		return err
	}
	data, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(path, append(data, '\n'), 0o600)
}

// WriteServiceJourneyJSON validates the nested CaseRun and atomically writes a
// kb.service-journey/v1 report.
func WriteServiceJourneyJSON(path string, r *ServiceJourneyReport, reportDir string) error {
	if r == nil {
		return errors.New("service journey report is nil")
	}
	if r.Schema == "" {
		r.Schema = ServiceJourneySchema
	}
	if r.Schema != ServiceJourneySchema {
		return fmt.Errorf("invalid service journey schema %q (expected %q)", r.Schema, ServiceJourneySchema)
	}
	if r.CaseRun != nil {
		if r.CaseRun.Claims == nil {
			r.CaseRun.Claims = []Claim{}
		}
		if err := ValidateCaseRun(r.CaseRun, reportDir); err != nil {
			return err
		}
	}
	data, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(path, append(data, '\n'), 0o600)
}

// EvidenceArtifact holds a verified relative POSIX path and lowercase sha256 digest.
type EvidenceArtifact struct {
	Ref    string
	Digest string
}

// EvidenceDirForRun returns <reportDir>/qa-evidence/<sha256(runID)[:16]>.
func EvidenceDirForRun(reportDir, runID string) string {
	runSum := sha256.Sum256([]byte(runID))
	runHash := hex.EncodeToString(runSum[:])[:16]
	return filepath.Join(reportDir, "qa-evidence", runHash)
}

// SidecarForFile computes a reportDir-relative POSIX ref and lowercase SHA-256
// digest for an existing file contained inside reportDir.
func SidecarForFile(reportDir, filePath string) (EvidenceArtifact, error) {
	absReport, err := filepath.EvalSymlinks(reportDir)
	if err != nil {
		return EvidenceArtifact{}, fmt.Errorf("resolve report dir: %w", err)
	}
	resolved, err := filepath.EvalSymlinks(filePath)
	if err != nil {
		return EvidenceArtifact{}, fmt.Errorf("resolve sidecar %q: %w", filePath, err)
	}
	rel, err := filepath.Rel(absReport, resolved)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return EvidenceArtifact{}, fmt.Errorf("sidecar %q escapes report directory", filePath)
	}
	digest, err := SHA256File(resolved)
	if err != nil {
		return EvidenceArtifact{}, err
	}
	return EvidenceArtifact{
		Ref:    filepath.ToSlash(rel),
		Digest: digest,
	}, nil
}

func verifyStepLogSidecars(reportDir, label, logRef string) error {
	clean := filepath.ToSlash(filepath.Clean(filepath.FromSlash(logRef)))
	full := filepath.Join(reportDir, filepath.FromSlash(clean))
	data, err := os.ReadFile(full)
	if err != nil {
		return fmt.Errorf("%s sidecar check read %q: %w", label, logRef, err)
	}
	lines := strings.Split(string(data), "\n")
	for idx, line := range lines {
		trimmed := strings.TrimSpace(line)
		if !strings.HasPrefix(trimmed, "{") || !strings.Contains(trimmed, `"sidecar"`) {
			continue
		}
		var sc struct {
			Type   string `json:"type"`
			Kind   string `json:"kind"`
			Ref    string `json:"ref"`
			Digest string `json:"digest"`
		}
		if err := json.Unmarshal([]byte(trimmed), &sc); err != nil || sc.Type != "sidecar" {
			continue
		}
		if err := validateEvidenceRef(reportDir, fmt.Sprintf("%s.sidecar[%d](%s)", label, idx, sc.Kind), sc.Ref, sc.Digest); err != nil {
			return err
		}
	}
	return nil
}

// WriteEvidenceArtifact writes redacted content under
// <reportDir>/qa-evidence/<sha256(runId)[:16]>/<filename> and returns its
// relative POSIX path and lowercase 64-hex sha256 digest.
func WriteEvidenceArtifact(reportDir, runID, filename, content string, env map[string]string, extraSecrets ...string) (EvidenceArtifact, error) {
	if strings.TrimSpace(reportDir) == "" || strings.TrimSpace(runID) == "" || strings.TrimSpace(filename) == "" {
		return EvidenceArtifact{}, errors.New("reportDir, runID, and filename are required")
	}
	base := filepath.Base(filename)
	if base != filename || base == "." || base == ".." || strings.ContainsAny(filename, `/\`) {
		return EvidenceArtifact{}, fmt.Errorf("evidence filename %q must be a single path segment", filename)
	}
	runSum := sha256.Sum256([]byte(runID))
	runHash := hex.EncodeToString(runSum[:])[:16]
	rel := filepath.ToSlash(filepath.Join("qa-evidence", runHash, base))
	full := filepath.Join(reportDir, filepath.FromSlash(rel))

	redacted := diag.RedactText(content, env, extraSecrets...)
	data := []byte(redacted)
	if err := writeFileAtomic(full, data, 0o600); err != nil {
		return EvidenceArtifact{}, err
	}
	sum := sha256.Sum256(data)
	return EvidenceArtifact{
		Ref:    rel,
		Digest: hex.EncodeToString(sum[:]),
	}, nil
}

// SHA256File returns the lowercase 64-hex SHA-256 digest of a file.
func SHA256File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(mode); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := errors.Join(tmp.Sync(), tmp.Close()); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}
