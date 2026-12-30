package preflight

import (
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/contracts"
)

const (
	MinimumAvailableMemory uint64 = (6 << 30) / 5 // 1.20 GiB: 992.3 MiB measured peak plus 236.5 MiB headroom
	MinimumFreeDisk        uint64 = 2 << 30       // 4.5x the measured 446.7 MiB installed root

	MinimumPlatformDisk  uint64 = 1 << 30   // 1 GiB for staged/active platform root
	MinimumTempDisk      uint64 = 512 << 20 // 512 MiB for temp extraction/staging
	MinimumPnpmStoreDisk uint64 = 512 << 20 // 512 MiB for install-owned pnpm store

	CodeDiskInsufficient       = "KB_INSTALL_DISK_INSUFFICIENT"
	CodeDiskCapacityUnknown    = "KB_INSTALL_DISK_CAPACITY_UNKNOWN"
	bytesPerMiB         uint64 = 1 << 20
)

// DiskRequirement describes disk space needed at a path before staging starts.
type DiskRequirement struct {
	Path          string
	RequiredBytes uint64
	Label         string
}

// VolumeStat is the filesystem measurement for a single resolved path.
type VolumeStat struct {
	VolumeID       string
	VolumePath     string
	AvailableBytes uint64
	TotalBytes     uint64
}

// VolumeCheck records the deduplicated space requirement and measurement for
// one filesystem volume.
type VolumeCheck struct {
	VolumeID       string   `json:"volumeId"`
	Volume         string   `json:"volume"`
	RequiredBytes  uint64   `json:"requiredBytes"`
	AvailableBytes uint64   `json:"availableBytes"`
	TotalBytes     uint64   `json:"totalBytes"`
	RequiredMiB    uint64   `json:"requiredMiB"`
	AvailableMiB   uint64   `json:"availableMiB"`
	Paths          []string `json:"paths"`
	Labels         []string `json:"labels,omitempty"`
	UnknownSize    bool     `json:"unknownSize,omitempty"`
}

// DiskPreflightWarning reports a non-blocking condition observed during disk
// preflight (such as a filesystem reporting unknown/zero total capacity).
type DiskPreflightWarning struct {
	Code           string   `json:"code"`
	Volume         string   `json:"volume"`
	Paths          []string `json:"paths"`
	TotalBytes     uint64   `json:"totalBytes"`
	AvailableBytes uint64   `json:"availableBytes"`
	Detail         string   `json:"detail"`
}

// DiskPreflightResult contains per-volume measurements and any non-blocking
// warnings produced by CheckDiskPreflight.
type DiskPreflightResult struct {
	Volumes  []VolumeCheck          `json:"volumes"`
	Warnings []DiskPreflightWarning `json:"warnings,omitempty"`
}

// CheckAvailableMemory verifies available memory meets MinimumAvailableMemory.
func CheckAvailableMemory() error {
	available, err := availableMemory()
	if err != nil {
		return fmt.Errorf("read available memory: %w", err)
	}
	return validateMemory(available)
}

// CheckDiskPreflight verifies free disk space per deduplicated volume before
// staging or package installation begins. Shared mount points are summed once.
// Filesystems reporting unknown/zero total capacity emit a structured warning
// instead of failing, relying on transactional ENOSPC rollback. No garbage
// collection is performed.
func CheckDiskPreflight(requirements []DiskRequirement) (DiskPreflightResult, error) {
	return checkDiskPreflightWith(requirements, statVolume)
}

func checkDiskPreflightWith(requirements []DiskRequirement, stat func(path string) (VolumeStat, error)) (DiskPreflightResult, error) {
	type aggregate struct {
		volumeID       string
		volumePath     string
		availableBytes uint64
		totalBytes     uint64
		requiredBytes  uint64
		paths          map[string]struct{}
		labels         map[string]struct{}
	}
	byVolume := make(map[string]*aggregate)
	for _, req := range requirements {
		if strings.TrimSpace(req.Path) == "" {
			return DiskPreflightResult{}, fmt.Errorf("disk preflight path is empty")
		}
		vs, err := stat(req.Path)
		if err != nil {
			label := req.Label
			if label == "" {
				label = req.Path
			}
			return DiskPreflightResult{}, fmt.Errorf("read free disk space for %s (%s): %w", label, req.Path, err)
		}
		id := vs.VolumeID
		if id == "" {
			id = vs.VolumePath
		}
		agg, exists := byVolume[id]
		if !exists {
			agg = &aggregate{
				volumeID:       id,
				volumePath:     vs.VolumePath,
				availableBytes: vs.AvailableBytes,
				totalBytes:     vs.TotalBytes,
				paths:          make(map[string]struct{}),
				labels:         make(map[string]struct{}),
			}
			byVolume[id] = agg
		} else {
			if vs.AvailableBytes < agg.availableBytes {
				agg.availableBytes = vs.AvailableBytes
			}
			if agg.totalBytes == 0 || (vs.TotalBytes > 0 && vs.TotalBytes < agg.totalBytes) {
				agg.totalBytes = vs.TotalBytes
			}
		}
		agg.requiredBytes = addUint64Saturated(agg.requiredBytes, req.RequiredBytes)
		agg.paths[req.Path] = struct{}{}
		if req.Label != "" {
			agg.labels[req.Label] = struct{}{}
		}
	}

	ids := make([]string, 0, len(byVolume))
	for id := range byVolume {
		ids = append(ids, id)
	}
	sort.Strings(ids)

	var result DiskPreflightResult
	var firstFailure error
	for _, id := range ids {
		agg := byVolume[id]
		paths := sortedSetKeys(agg.paths)
		labels := sortedSetKeys(agg.labels)
		check := VolumeCheck{
			VolumeID:       agg.volumeID,
			Volume:         agg.volumePath,
			RequiredBytes:  agg.requiredBytes,
			AvailableBytes: agg.availableBytes,
			TotalBytes:     agg.totalBytes,
			RequiredMiB:    ceilMiB(agg.requiredBytes),
			AvailableMiB:   floorMiB(agg.availableBytes),
			Paths:          paths,
			Labels:         labels,
		}
		if agg.totalBytes == 0 {
			check.UnknownSize = true
			result.Warnings = append(result.Warnings, DiskPreflightWarning{
				Code:           CodeDiskCapacityUnknown,
				Volume:         agg.volumePath,
				Paths:          paths,
				TotalBytes:     agg.totalBytes,
				AvailableBytes: agg.availableBytes,
				Detail:         fmt.Sprintf("Filesystem capacity on volume %s is unknown (reported 0 bytes); proceeding under transactional ENOSPC rollback protection.", agg.volumePath),
			})
			result.Volumes = append(result.Volumes, check)
			continue
		}
		result.Volumes = append(result.Volumes, check)
		if agg.availableBytes < agg.requiredBytes && firstFailure == nil {
			failure, err := diag.FromCatalog(CodeDiskInsufficient, map[string]string{
				"volume":       agg.volumePath,
				"requiredMiB":  strconv.FormatUint(check.RequiredMiB, 10),
				"availableMiB": strconv.FormatUint(check.AvailableMiB, 10),
				"paths":        strings.Join(paths, ", "),
			})
			if err != nil {
				firstFailure = err
			} else {
				firstFailure = failure
			}
		}
	}
	return result, firstFailure
}

// CheckInstallResources checks the two resources needed before the launcher
// stages artifacts or starts pnpm. The memory floor includes headroom over the
// measured peak from the tuned exact-artifact installer.
func CheckInstallResources(platformRoot string) error {
	availableMemory, err := availableMemory()
	if err != nil {
		return fmt.Errorf("read available memory: %w", err)
	}
	freeDisk, err := availableDisk(platformRoot)
	if err != nil {
		return fmt.Errorf("read free disk space for platform root: %w", err)
	}
	return validateResources(platformRoot, availableMemory, freeDisk)
}

func validateMemory(availableMemory uint64) error {
	if availableMemory < MinimumAvailableMemory {
		failure := contracts.NewDiag(contracts.CodeMemoryInsufficient,
			fmt.Sprintf("The platform install needs at least %s of available memory; %s is available.", formatMemoryBytes(MinimumAvailableMemory), formatMemoryBytes(availableMemory)),
			"Close memory-heavy applications or increase the machine memory, then run `kb-create install` again.", nil)
		failure.Meta = map[string]any{
			"minimum": formatMemoryBytes(MinimumAvailableMemory), "available": formatMemoryBytes(availableMemory),
			"minimumBytes": fmt.Sprintf("%d", MinimumAvailableMemory), "availableBytes": fmt.Sprintf("%d", availableMemory),
		}
		return failure
	}
	return nil
}

func validateResources(platformRoot string, availableMemory, freeDisk uint64) error {
	if err := validateMemory(availableMemory); err != nil {
		return err
	}
	if freeDisk < MinimumFreeDisk {
		failure, err := diag.FromCatalog("KB_INSTALL_NO_DISK_SPACE", map[string]string{
			"path": platformRoot, "needed": formatBytes(MinimumFreeDisk), "available": formatBytes(freeDisk),
		})
		if err != nil {
			return err
		}
		return failure
	}
	return nil
}

func ceilMiB(bytes uint64) uint64 {
	q := bytes / bytesPerMiB
	if bytes%bytesPerMiB != 0 {
		return q + 1
	}
	return q
}

func floorMiB(bytes uint64) uint64 {
	return bytes / bytesPerMiB
}

func addUint64Saturated(a, b uint64) uint64 {
	if a > math.MaxUint64-b {
		return math.MaxUint64
	}
	return a + b
}

func mulUint64Saturated(a, b uint64) uint64 {
	if a == 0 || b == 0 {
		return 0
	}
	if a > math.MaxUint64/b {
		return math.MaxUint64
	}
	return a * b
}

func sortedSetKeys(values map[string]struct{}) []string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

func formatBytes(bytes uint64) string {
	return fmt.Sprintf("%.2f GiB", float64(bytes)/(1<<30))
}

func formatMemoryBytes(bytes uint64) string {
	return fmt.Sprintf("%.2f MiB (%d bytes)", float64(bytes)/(1<<20), bytes)
}
