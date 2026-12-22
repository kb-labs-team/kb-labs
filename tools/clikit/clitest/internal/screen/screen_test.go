package screen

import (
	"strings"
	"testing"
)

func TestBufferPlainAndRedraw(t *testing.T) {
	b := New(10, 40)
	// Simulate progress overwrite using CR.
	_, _ = b.Write([]byte("Downloading 10%\rDownloading 50%\rDownloading 100%\r\n"))
	got := b.Text()
	if got != "Downloading 100%" {
		t.Fatalf("after CR overwrite = %q, want %q", got, "Downloading 100%")
	}

	// Simulate line erase and cursor repositioning.
	_, _ = b.Write([]byte("Old status line\r\x1b[2KNew status: OK"))
	got = b.Text()
	if strings.Contains(got, "Old status") || !strings.Contains(got, "New status: OK") {
		t.Fatalf("after EL2 erase = %q, want old removed and new present", got)
	}
}

func TestBufferCursorUpOverwrite(t *testing.T) {
	b := New(10, 40)
	_, _ = b.Write([]byte("Line A\r\nLine B\r\nLine C"))
	// Move cursor up 2 lines, return to col 1, clear line, rewrite.
	_, _ = b.Write([]byte("\x1b[2A\r\x1b[2KLine A*"))
	got := b.Text()
	want := "Line A*\nLine B\nLine C"
	if got != want {
		t.Fatalf("after cursor up rewrite = %q, want %q", got, want)
	}
}

func TestBufferUnicodeAndBoxDrawing(t *testing.T) {
	b := New(10, 40)
	_, _ = b.Write([]byte("┌─────────┐\r\n│ Привет  │\r\n│ café ✓  │\r\n└─────────┘\r\n"))
	got := b.Text()
	for _, want := range []string{"┌─────────┐", "Привет", "café ✓", "└─────────┘"} {
		if !strings.Contains(got, want) {
			t.Fatalf("Unicode screen missing %q; got:\n%s", want, got)
		}
	}
}

func TestBufferAltScreen(t *testing.T) {
	b := New(6, 30)
	_, _ = b.Write([]byte("before alt\r\n"))
	// Enter alt screen, draw menu, leave alt screen.
	_, _ = b.Write([]byte("\x1b[?1049h\x1b[HMenu Option 1"))
	if got := b.Text(); !strings.Contains(got, "Menu Option 1") {
		t.Fatalf("alt screen missing menu; got %q", got)
	}
	_, _ = b.Write([]byte("\x1b[?1049l"))
	if got := b.Text(); !strings.Contains(got, "before alt") {
		t.Fatalf("main screen missing after alt exit; got %q", got)
	}
}

func TestBufferResizeAndEmpty(t *testing.T) {
	b := New(0, 0)
	if got := b.Text(); got != "" {
		t.Fatalf("empty screen = %q, want empty", got)
	}
	b.Resize(12, 50)
	_, _ = b.Write([]byte("Prompt> "))
	if got := b.Text(); got != "Prompt>" {
		t.Fatalf("prompt screen = %q, want %q", got, "Prompt>")
	}
}
