package shell

import "testing"

func TestShellQuote(t *testing.T) {
	for input, want := range map[string]string{
		"":                    "''",
		"simple":              "'simple'",
		"two words":           "'two words'",
		"with 'quote' inside": `'with '\''quote'\'' inside'`,
		"$HOME $(pwd)":        "'$HOME $(pwd)'",
		"`pwd`":               "'`pwd`'",
		"one\ntwo":            "'one\ntwo'",
		`"quoted"`:            `'"quoted"'`,
	} {
		if got := Quote(input); got != want {
			t.Errorf("Quote(%q) = %q, want %q", input, got, want)
		}
	}
}

func TestQuotePath(t *testing.T) {
	for input, want := range map[string]string{
		"~/app name/$file": `"$HOME"'/app name/$file'`,
		"~":                `"$HOME"`,
		"/opt/it's here":   `'/opt/it'\''s here'`,
	} {
		if got := QuotePath(input); got != want {
			t.Errorf("QuotePath(%q) = %q, want %q", input, got, want)
		}
	}
}
