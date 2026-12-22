// Package screen wraps a VT100 terminal emulator behind a minimal API that
// returns normalized visible screen text.
package screen

import (
	"strings"
	"sync"

	"github.com/hinshun/vt10x"
)

// Buffer maintains a virtual terminal screen synchronized for concurrent reads
// and writes.
type Buffer struct {
	mu   sync.Mutex
	term vt10x.Terminal
}

// New creates a new terminal screen buffer with the specified dimensions.
func New(rows, cols int) *Buffer {
	if rows <= 0 {
		rows = 24
	}
	if cols <= 0 {
		cols = 80
	}
	return &Buffer{
		term: vt10x.New(vt10x.WithSize(cols, rows)),
	}
}

// Write feeds raw terminal output bytes into the emulator.
func (b *Buffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.term.Write(p)
}

// Resize updates the virtual terminal dimensions.
func (b *Buffer) Resize(rows, cols int) {
	if rows <= 0 || cols <= 0 {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.term.Resize(cols, rows)
}

// Lines returns the normalized visible lines with trailing spaces trimmed per
// line and trailing empty lines removed.
func (b *Buffer) Lines() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.term.Lock()
	defer b.term.Unlock()

	cols, rows := b.term.Size()
	lines := make([]string, rows)
	lastNonEmpty := -1
	for r := 0; r < rows; r++ {
		var sb strings.Builder
		for c := 0; c < cols; c++ {
			glyph := b.term.Cell(c, r)
			if glyph.Char == 0 {
				sb.WriteByte(' ')
				continue
			}
			sb.WriteRune(glyph.Char)
		}
		line := strings.TrimRight(sb.String(), " \t")
		lines[r] = line
		if line != "" {
			lastNonEmpty = r
		}
	}
	if lastNonEmpty < 0 {
		return nil
	}
	return lines[:lastNonEmpty+1]
}

// Text returns the normalized visible screen text separated by '\n'.
func (b *Buffer) Text() string {
	lines := b.Lines()
	if len(lines) == 0 {
		return ""
	}
	return strings.Join(lines, "\n")
}
