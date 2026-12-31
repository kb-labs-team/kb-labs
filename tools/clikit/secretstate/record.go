// Package secretstate owns the serialized launcher secret contract and the
// values that are safe to project into a host process.
package secretstate

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/clikit/operationlock"
)

const (
	SchemaVersion                = 2
	UnsupportedCode              = "KB_INSTALL_SECRET_STORE_UNSUPPORTED"
	BootstrapPasswordEnvironment = "GATEWAY_BOOTSTRAP_ADMIN_PASSWORD"
	BootstrapPasswordRequirement = "gateway.bootstrap.password"
)

var ErrUnsupportedFormat = errors.New("unsupported launcher secret state")

type BootstrapPasswordOrigin string

const (
	OriginSupplied  BootstrapPasswordOrigin = "supplied"
	OriginGenerated BootstrapPasswordOrigin = "generated"
)

type Record struct {
	schema       int
	generation   uint64
	requirements map[string]string
	bootstrap    bootstrapState
}

type bootstrapState struct {
	completed         string
	passwordOrigin    BootstrapPasswordOrigin
	passwordDisclosed bool
}

type wireRecord struct {
	Schema       int               `json:"schema"`
	Generation   uint64            `json:"generation"`
	Requirements map[string]string `json:"requirements"`
	Bootstrap    wireBootstrap     `json:"bootstrap"`
}

type wireBootstrap struct {
	Completed         string                  `json:"bootstrapCompleted,omitempty"`
	PasswordOrigin    BootstrapPasswordOrigin `json:"bootstrapPasswordOrigin,omitempty"`
	PasswordDisclosed bool                    `json:"bootstrapPasswordDisclosed,omitempty"`
}

type HostProjection struct {
	Values     map[string]string
	Suppressed []string
}

var environmentName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

func NewRecord() Record {
	return Record{schema: SchemaVersion, generation: 1, requirements: map[string]string{}}
}

func Decode(data []byte) (Record, error) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	var wire wireRecord
	if err := decoder.Decode(&wire); err != nil {
		return Record{}, unsupported()
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return Record{}, unsupported()
	}
	if wire.Schema != SchemaVersion || wire.Generation == 0 || wire.Requirements == nil {
		return Record{}, unsupported()
	}
	return Record{
		schema:       wire.Schema,
		generation:   wire.Generation,
		requirements: wire.Requirements,
		bootstrap: bootstrapState{
			completed:         wire.Bootstrap.Completed,
			passwordOrigin:    wire.Bootstrap.PasswordOrigin,
			passwordDisclosed: wire.Bootstrap.PasswordDisclosed,
		},
	}, nil
}

func Encode(record Record) ([]byte, error) {
	if record.schema != SchemaVersion || record.requirements == nil {
		return nil, unsupported()
	}
	return json.Marshal(wireRecord{
		Schema:       record.schema,
		Generation:   record.generation,
		Requirements: record.requirements,
		Bootstrap: wireBootstrap{
			Completed:         record.bootstrap.completed,
			PasswordOrigin:    record.bootstrap.passwordOrigin,
			PasswordDisclosed: record.bootstrap.passwordDisclosed,
		},
	})
}

// Generation identifies the serialized base from which this record was read.
func (record Record) Generation() uint64 { return record.generation }

// AdvanceFrom accepts a commit only when it was based on the current record.
// It also preserves the irreversible lifecycle facts when deciding whether a
// candidate may replace the current state.
func (record *Record) AdvanceFrom(current Record) bool {
	if record.generation != current.generation {
		return false
	}
	if current.bootstrap.passwordDisclosed {
		if !record.bootstrap.passwordDisclosed {
			return false
		}
		if record.bootstrap.passwordOrigin != current.bootstrap.passwordOrigin {
			return false
		}
		if _, present := record.requirements[BootstrapPasswordRequirement]; present {
			return false
		}
		if _, present := record.requirements[BootstrapPasswordEnvironment]; present {
			return false
		}
	}
	if current.bootstrap.completed != "" && record.bootstrap.completed == "" {
		return false
	}
	record.generation = current.generation + 1
	return true
}

func (record Record) Requirement(name string) (string, bool) {
	value, ok := record.requirements[name]
	return value, ok
}

func (record Record) Requirements() map[string]string {
	values := make(map[string]string, len(record.requirements))
	for name, value := range record.requirements {
		values[name] = value
	}
	return values
}

func (record *Record) SetRequirement(name, value string) {
	if record.requirements == nil {
		record.requirements = map[string]string{}
	}
	record.requirements[name] = value
}

func (record *Record) SetBootstrapPassword(value string, origin BootstrapPasswordOrigin) {
	record.SetRequirement(BootstrapPasswordRequirement, value)
	record.SetRequirement(BootstrapPasswordEnvironment, value)
	record.bootstrap.passwordOrigin = origin
}

func (record *Record) MarkBootstrapCompleted(value string) {
	record.bootstrap.completed = value
}

func (record Record) BootstrapCompleted() (string, bool) {
	return record.bootstrap.completed, record.bootstrap.completed != ""
}

func (record *Record) MarkBootstrapDisclosed() {
	record.bootstrap.passwordDisclosed = true
	delete(record.requirements, BootstrapPasswordRequirement)
	delete(record.requirements, BootstrapPasswordEnvironment)
}

func (record Record) BootstrapPasswordDisclosed() bool {
	return record.bootstrap.passwordDisclosed
}

func (record Record) BootstrapPasswordOrigin() (BootstrapPasswordOrigin, bool) {
	return record.bootstrap.passwordOrigin, record.bootstrap.passwordOrigin != ""
}

func (record Record) DeleteRequirement(name string) {
	delete(record.requirements, name)
}

// Load reads one state record. A missing file means the installation has not
// stored launcher secrets; malformed or unknown records fail closed.
func Load(path string) (Record, bool, error) {
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return NewRecord(), false, nil
	}
	if err != nil {
		return Record{}, false, err
	}
	record, err := Decode(data)
	if err != nil {
		return Record{}, true, err
	}
	return record, true, nil
}

// HostEnvironment is the sole projection of launcher state into host env.
func HostEnvironment(path string) (HostProjection, error) {
	record, _, err := Load(path)
	if err != nil {
		return HostProjection{}, err
	}
	return ProjectHost(record), nil
}

// ProjectHost returns only secret values safe for the host to receive.
func ProjectHost(record Record) HostProjection {
	values := make(map[string]string, len(record.requirements))
	for name, value := range record.requirements {
		if environmentName.MatchString(name) {
			values[name] = value
		}
	}
	projection := HostProjection{Values: values}
	if record.bootstrap.completed != "" {
		delete(projection.Values, BootstrapPasswordEnvironment)
		projection.Suppressed = []string{BootstrapPasswordEnvironment}
	}
	return projection
}

// HostEnvironmentAtRoot loads the active version's shared launcher secrets.
func HostEnvironmentAtRoot(root string) (HostProjection, error) {
	return HostEnvironment(filepath.Join(root, ".kb", "v2", "secret-state.json"))
}

// IsPrivateRecordFile reports whether rel names the launcher private state
// record file (case-insensitive basename match).
func IsPrivateRecordFile(rel string) bool {
	return strings.ToLower(filepath.Base(filepath.FromSlash(rel))) == "secret-state.json"
}

// IsTemporaryPrivateRecordFile reports whether rel names a temporary file
// created while atomically replacing the launcher private state record
// (case-insensitive basename prefix match).
func IsTemporaryPrivateRecordFile(rel string) bool {
	base := strings.ToLower(filepath.Base(filepath.FromSlash(rel)))
	return strings.HasPrefix(base, ".secret-state-") || strings.HasPrefix(base, ".secret-state.json.tmp-")
}

// CheckSnapshotPrivateBytes validates the exact raw bytes of a private state
// record before they are written into a snapshot archive or copy.
func CheckSnapshotPrivateBytes(data []byte, rel string) error {
	record, err := Decode(data)
	if err != nil {
		return fmt.Errorf("snapshot refuses unreadable private state record %q: %w", rel, err)
	}
	if record.bootstrap.completed != "" || record.bootstrap.passwordOrigin != "" || record.bootstrap.passwordDisclosed {
		return fmt.Errorf("snapshot refuses to include secret-bearing private state record %q", rel)
	}
	for name := range record.requirements {
		if name != "installation.id" {
			return fmt.Errorf("snapshot refuses to include secret-bearing private state record %q", rel)
		}
	}
	return nil
}

// CheckSnapshotPrivateFile validates whether a file may be included in a
// snapshot. Temporary private state files are always refused. Private state
// records are allowed only when missing or containing solely the opaque
// "installation.id" identity key.
func CheckSnapshotPrivateFile(absPath, rel string) error {
	if IsTemporaryPrivateRecordFile(rel) {
		return fmt.Errorf("snapshot refuses temporary private state file %q", rel)
	}
	if IsPrivateRecordFile(rel) {
		hasSecrets, err := HasNonIdentitySecrets(absPath)
		if err != nil {
			return fmt.Errorf("snapshot refuses unreadable private state record %q: %w", rel, err)
		}
		if hasSecrets {
			return fmt.Errorf("snapshot refuses to include secret-bearing private state record %q", rel)
		}
	}
	return nil
}

// HasNonIdentitySecrets reports whether the private state record at path
// contains anything beyond the opaque "installation.id" identity key (such as
// launcher credentials, bootstrap password/state, or malformed data). Missing
// files return (false, nil).
func HasNonIdentitySecrets(path string) (bool, error) {
	record, exists, err := Load(path)
	if err != nil {
		return true, err
	}
	if !exists {
		return false, nil
	}
	if record.bootstrap.completed != "" || record.bootstrap.passwordOrigin != "" || record.bootstrap.passwordDisclosed {
		return true, nil
	}
	for name := range record.requirements {
		if name != "installation.id" {
			return true, nil
		}
	}
	return false, nil
}

// SnapshotSanitizeResult summarizes private state sanitization performed
// before creating a reusable platform snapshot.
type SnapshotSanitizeResult struct {
	Sanitized               bool
	PreservedInstallationID bool
	RemovedTempFiles        []string
}

// SanitizeForSnapshot removes temporary private state files and strips
// generated secrets and bootstrap metadata from private state records under
// root, preserving only the opaque "installation.id" identity key.
func SanitizeForSnapshot(root string) (SnapshotSanitizeResult, error) {
	if strings.TrimSpace(root) == "" {
		return SnapshotSanitizeResult{}, errors.New("snapshot root path is required")
	}
	var res SnapshotSanitizeResult
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if path == root {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		relSlash := filepath.ToSlash(rel)
		if entry.Type()&os.ModeSymlink != 0 {
			return nil
		}
		if entry.IsDir() {
			return nil
		}
		if IsTemporaryPrivateRecordFile(relSlash) {
			if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
				return fmt.Errorf("remove temporary private state file %q: %w", relSlash, err)
			}
			res.RemovedTempFiles = append(res.RemovedTempFiles, relSlash)
			return nil
		}
		if !IsPrivateRecordFile(relSlash) {
			return nil
		}
		record, exists, err := Load(path)
		if err != nil {
			return fmt.Errorf("load private state record %q: %w", relSlash, err)
		}
		if !exists {
			return nil
		}
		gen := record.generation
		if gen == 0 {
			gen = 1
		}
		sanitized := Record{
			schema:       SchemaVersion,
			generation:   gen,
			requirements: map[string]string{},
		}
		if installID, ok := record.requirements["installation.id"]; ok && strings.TrimSpace(installID) != "" {
			sanitized.requirements["installation.id"] = strings.TrimSpace(installID)
			res.PreservedInstallationID = true
		}
		data, err := Encode(sanitized)
		if err != nil {
			return fmt.Errorf("encode sanitized private state record %q: %w", relSlash, err)
		}
		if err := writePrivateRecord(path, data); err != nil {
			return fmt.Errorf("write sanitized private state record %q: %w", relSlash, err)
		}
		res.Sanitized = true
		return nil
	})
	if err != nil {
		return SnapshotSanitizeResult{}, err
	}
	sort.Strings(res.RemovedTempFiles)
	return res, nil
}

// EnsureGeneratedRequirement stores a random requirement only when it is not
// already present. lockPath must be the installation operation lock shared
// with kb-create. The value is never returned, logged, or written outside the
// private secret-state record.
func EnsureGeneratedRequirement(path, lockPath, name string) (bool, error) {
	if !environmentName.MatchString(name) {
		return false, errors.New("secret requirement name is invalid")
	}
	lease, err := operationlock.Acquire(lockPath, "prepare development secret")
	if err != nil {
		return false, err
	}
	defer lease.Release()

	var created bool
	err = lease.With(func() error {
		record, _, err := Load(path)
		if err != nil {
			return err
		}
		if _, present := record.Requirement(name); present {
			return nil
		}
		random := make([]byte, 32)
		if _, err := rand.Read(random); err != nil {
			return err
		}
		record.SetRequirement(name, hex.EncodeToString(random))
		current, _, err := Load(path)
		if err != nil {
			return err
		}
		if !record.AdvanceFrom(current) {
			return errors.New("secret state changed while preparing a development secret")
		}
		data, err := Encode(record)
		if err != nil {
			return err
		}
		if err := writePrivateRecord(path, data); err != nil {
			return err
		}
		created = true
		return nil
	})
	return created, err
}

// EnsureGeneratedRequirementAtRoot stores a generated runtime requirement in
// the active launcher's shared secret state using its installation lock.
func EnsureGeneratedRequirementAtRoot(root, name string) (bool, error) {
	return EnsureGeneratedRequirement(
		filepath.Join(root, ".kb", "v2", "secret-state.json"),
		filepath.Join(root, "installer", "host", "operation.lock"),
		name,
	)
}

func writePrivateRecord(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	target := path
	if info, err := os.Lstat(path); err == nil && info.Mode()&os.ModeSymlink != 0 {
		resolved, resolveErr := filepath.EvalSymlinks(path)
		if resolveErr != nil {
			return resolveErr
		}
		target = resolved
	} else if err != nil && !os.IsNotExist(err) {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(target), ".secret-state-*")
	if err != nil {
		return err
	}
	tempPath := file.Name()
	defer func() { _ = os.Remove(tempPath) }()
	if err := file.Chmod(0o600); err != nil {
		_ = file.Close()
		return err
	}
	if _, err := file.Write(data); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(tempPath, target)
}

func unsupported() error {
	entry, ok := diag.LookupCatalog(UnsupportedCode)
	if !ok {
		return diag.Wrap(ErrUnsupportedFormat, UnsupportedCode, "The platform secret state cannot be read safely.")
	}
	return diag.Wrap(ErrUnsupportedFormat, UnsupportedCode, entry.Message, diag.WithHint(entry.Hint))
}
