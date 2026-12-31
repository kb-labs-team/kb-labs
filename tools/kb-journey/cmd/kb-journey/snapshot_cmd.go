package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/clikit/result"
	"github.com/spf13/cobra"

	"github.com/kb-labs/kb-journey/internal/snapshot"
)

// snapshotInspectReport is the structured payload emitted by `kb-journey snapshot inspect`.
type snapshotInspectReport struct {
	Schema             string    `json:"schema"`
	ID                 string    `json:"id"`
	SnapshotDir        string    `json:"snapshotDir"`
	ManifestPath       string    `json:"manifestPath"`
	Root               string    `json:"root"`
	Format             string    `json:"format"`
	Platform           string    `json:"platform"`
	CreatedAt          time.Time `json:"createdAt"`
	FileCount          int       `json:"fileCount"`
	TotalBytes         int64     `json:"totalBytes"`
	ArchiveSHA256      string    `json:"archiveSha256,omitempty"`
	VolatileExclusions []string  `json:"volatileExclusions"`
	StrippedCount      int       `json:"strippedCount"`
}

func newSnapshotCommand() *cobra.Command {
	snap := &cobra.Command{
		Use:   "snapshot",
		Short: "Create, inspect, or restore deterministic platform snapshots",
	}
	snap.AddCommand(
		newSnapshotCreateCommand(),
		newSnapshotInspectCommand(),
		newSnapshotRestoreCommand(),
	)
	return snap
}

func newSnapshotCreateCommand() *cobra.Command {
	var (
		fromPath             string
		rootPath             string
		outPath              string
		manifestPath         string
		id                   string
		format               string
		fallbackToTarZst     bool
		requireCanonicalRoot bool
		sanitizeSecrets      bool
	)
	cmd := &cobra.Command{
		Use:   "create",
		Short: "Create a CoW, copy, or tar.zst deterministic platform snapshot",
		RunE: func(cmd *cobra.Command, _ []string) error {
			srcPath, err := resolveSnapshotSource(fromPath, rootPath)
			if err != nil {
				return err
			}
			if strings.TrimSpace(outPath) == "" {
				return diag.New("KB_RUNTIME_INPUT_INVALID", "Snapshot output path --out is required.",
					diag.WithHint("Pass --out <snapshot-dir-or-archive>."))
			}

			resolvedFormat := strings.ToLower(strings.TrimSpace(format))
			if resolvedFormat == "" {
				if strings.HasSuffix(strings.ToLower(outPath), ".tar.zst") {
					resolvedFormat = snapshot.FormatTarZst
				} else {
					resolvedFormat = snapshot.FormatCoW
				}
			}

			opts := snapshot.Options{
				RequireCanonicalRoot: requireCanonicalRoot,
				ID:                   id,
				Format:               resolvedFormat,
				FallbackToTarZst:     fallbackToTarZst,
				SanitizeSecrets:      sanitizeSecrets,
			}
			ctx := cmd.Context()
			if ctx == nil {
				ctx = context.Background()
			}

			var m snapshot.Manifest
			switch resolvedFormat {
			case snapshot.FormatTarZst:
				m, err = snapshot.CreateArchive(ctx, srcPath, outPath, manifestPath, opts)
			case snapshot.FormatCoW:
				opts.FallbackToTarZst = false
				m, err = snapshot.CreateCoW(ctx, srcPath, outPath, manifestPath, opts)
				if errors.Is(err, snapshot.ErrCoWUnsupported) {
					if fallbackToTarZst {
						opts.FallbackToTarZst = true
						m, err = snapshot.CreateCoW(ctx, srcPath, outPath, manifestPath, opts)
					} else {
						opts.Format = snapshot.FormatCopy
						m, err = snapshot.CreateCopy(ctx, srcPath, outPath, manifestPath, opts)
					}
				}
			case snapshot.FormatCopy:
				m, err = snapshot.CreateCopy(ctx, srcPath, outPath, manifestPath, opts)
			default:
				return diag.New("KB_RUNTIME_INPUT_INVALID", fmt.Sprintf("Unsupported snapshot format %q.", format),
					diag.WithHint("Use --format cow, --format copy, or --format tar.zst."))
			}
			if err != nil {
				return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Failed to create snapshot.", diag.WithCause(err.Error()))
			}
			return result.Return(m)
		},
	}
	cmd.Flags().StringVar(&fromPath, "from", "", "Source platform root directory")
	cmd.Flags().StringVar(&rootPath, "root", "", "Source platform root directory (alias for --from)")
	cmd.Flags().StringVar(&outPath, "out", "", "Destination snapshot directory or .tar.zst archive path")
	cmd.Flags().StringVar(&manifestPath, "manifest", "", "Optional explicit manifest.json output path")
	cmd.Flags().StringVar(&id, "id", "", "Optional snapshot identifier")
	cmd.Flags().StringVar(&format, "format", "", "Snapshot format (cow|copy|tar.zst; defaults to tar.zst for .tar.zst outputs, otherwise cow)")
	cmd.Flags().BoolVar(&fallbackToTarZst, "fallback-tar-zst", false, "Fall back to tar.zst instead of directory copy when CoW is unsupported")
	cmd.Flags().BoolVar(&requireCanonicalRoot, "require-canonical-root", false, "Enforce fixed container root "+snapshot.CanonicalContainerRoot)
	cmd.Flags().BoolVar(&sanitizeSecrets, "sanitize-secrets", false, "Strip generated secrets and bootstrap metadata (preserving only installation.id) before snapshotting")
	_ = cmd.MarkFlagRequired("out")
	return cmd
}

func resolveSnapshotSource(fromPath, rootPath string) (string, error) {
	trimmedFrom := strings.TrimSpace(fromPath)
	trimmedRoot := strings.TrimSpace(rootPath)
	if trimmedFrom == "" && trimmedRoot == "" {
		return "", diag.New("KB_RUNTIME_INPUT_INVALID", "Source platform root is required.",
			diag.WithHint("Pass --from <platform-root> (or --root <platform-root>)."))
	}
	if trimmedFrom != "" && trimmedRoot != "" && filepath.Clean(trimmedFrom) != filepath.Clean(trimmedRoot) {
		return "", diag.New("KB_RUNTIME_INPUT_INVALID",
			fmt.Sprintf("Conflicting --from %q and --root %q.", fromPath, rootPath),
			diag.WithHint("Pass only one of --from or --root, or pass the same path to both."))
	}
	if trimmedFrom != "" {
		return trimmedFrom, nil
	}
	return trimmedRoot, nil
}

func newSnapshotInspectCommand() *cobra.Command {
	var (
		dirPath      string
		manifestPath string
	)
	cmd := &cobra.Command{
		Use:   "inspect",
		Short: "Inspect a snapshot manifest and report format, size, timestamp, and volatile exclusions",
		RunE: func(_ *cobra.Command, _ []string) error {
			trimmedDir := strings.TrimSpace(dirPath)
			if trimmedDir == "" {
				return diag.New("KB_RUNTIME_INPUT_INVALID", "Snapshot directory --dir is required.",
					diag.WithHint("Pass --dir <snapshot-dir>."))
			}
			absDir, err := filepath.Abs(trimmedDir)
			if err != nil {
				return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Failed to resolve snapshot path.")
			}
			info, err := os.Stat(absDir)
			if err != nil {
				return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", fmt.Sprintf("Snapshot path %q is missing or unreadable.", absDir))
			}

			resolvedManifest, err := snapshot.ResolveManifestPath(absDir, manifestPath)
			if err != nil {
				return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Snapshot manifest not found.")
			}
			m, err := snapshot.ReadManifest(resolvedManifest)
			if err != nil {
				return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Invalid snapshot manifest.")
			}
			if (m.Format == snapshot.FormatCoW || m.Format == snapshot.FormatCopy) && !info.IsDir() {
				return diag.New("KB_RUNTIME_INPUT_INVALID",
					fmt.Sprintf("Snapshot format %q requires --dir %q to be a directory.", m.Format, absDir),
					diag.WithHint("Pass the snapshot directory containing the cloned platform root."))
			}

			exclusions := make([]string, len(m.Stripped))
			copy(exclusions, m.Stripped)
			return result.Return(snapshotInspectReport{
				Schema:             m.Schema,
				ID:                 m.ID,
				SnapshotDir:        absDir,
				ManifestPath:       resolvedManifest,
				Root:               m.Root,
				Format:             m.Format,
				Platform:           m.Platform,
				CreatedAt:          m.CreatedAt,
				FileCount:          m.FileCount,
				TotalBytes:         m.TotalBytes,
				ArchiveSHA256:      m.ArchiveSHA256,
				VolatileExclusions: exclusions,
				StrippedCount:      len(exclusions),
			})
		},
	}
	cmd.Flags().StringVar(&dirPath, "dir", "", "Snapshot directory (or archive path) to inspect")
	cmd.Flags().StringVar(&manifestPath, "manifest", "", "Optional explicit manifest.json path")
	_ = cmd.MarkFlagRequired("dir")
	return cmd
}

func newSnapshotRestoreCommand() *cobra.Command {
	var (
		srcPath              string
		manifestPath         string
		rootPath             string
		format               string
		expectedSHA          string
		requireCanonicalRoot bool
	)
	cmd := &cobra.Command{
		Use:   "restore",
		Short: "Verify manifest/sha256 and atomically restore a snapshot",
		RunE: func(cmd *cobra.Command, _ []string) error {
			opts := snapshot.Options{
				RequireCanonicalRoot:  requireCanonicalRoot,
				ExpectedArchiveSHA256: expectedSHA,
			}
			ctx := cmd.Context()
			if ctx == nil {
				ctx = context.Background()
			}
			resolvedFormat := strings.ToLower(format)
			if resolvedFormat == "" {
				if strings.HasSuffix(strings.ToLower(srcPath), ".tar.zst") {
					resolvedFormat = snapshot.FormatTarZst
				} else {
					resolvedFormat = snapshot.FormatCoW
				}
			}
			var (
				m   snapshot.Manifest
				err error
			)
			switch resolvedFormat {
			case snapshot.FormatTarZst:
				m, err = snapshot.RestoreArchive(ctx, srcPath, manifestPath, rootPath, opts)
			case snapshot.FormatCoW:
				m, err = snapshot.RestoreCoW(ctx, srcPath, manifestPath, rootPath, opts)
			default:
				return diag.New("KB_RUNTIME_INPUT_INVALID", fmt.Sprintf("Unsupported snapshot format %q.", resolvedFormat),
					diag.WithHint("Use --format tar.zst or --format cow."))
			}
			if err != nil {
				return err
			}
			return result.Return(m)
		},
	}
	cmd.Flags().StringVar(&srcPath, "src", "", "Source archive (.tar.zst) or CoW clone directory")
	cmd.Flags().StringVar(&manifestPath, "manifest", "", "Optional explicit manifest.json path")
	cmd.Flags().StringVar(&rootPath, "root", "", "Destination platform root directory")
	cmd.Flags().StringVar(&format, "format", "", "Snapshot format override (tar.zst|cow)")
	cmd.Flags().StringVar(&expectedSHA, "expected-sha256", "", "Optional expected tar.zst sha256 digest")
	cmd.Flags().BoolVar(&requireCanonicalRoot, "require-canonical-root", false, "Enforce fixed container root "+snapshot.CanonicalContainerRoot)
	_ = cmd.MarkFlagRequired("src")
	_ = cmd.MarkFlagRequired("root")
	return cmd
}
