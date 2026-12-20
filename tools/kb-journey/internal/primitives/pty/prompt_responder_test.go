package pty

import (
	"fmt"
	"regexp"
	"strings"
	"testing"
)

var ansiEscapeRe = regexp.MustCompile(`\x1b\[[0-?]*[ -/]*[@-~]`)

type promptExpectation struct {
	pattern *regexp.Regexp
	answer  string
}

// orderedPromptResponder drives interactive CLI prompts strictly in order,
// normalizing terminal redraws (\r and ANSI escapes), rejecting unexpected
// prompts between or after expected steps, and failing if output ends before
// all required prompts have appeared.
type orderedPromptResponder struct {
	expectations []promptExpectation
	position     int
	cursor       int
}

func newOrderedPromptResponder(steps []struct{ pattern, answer string }) *orderedPromptResponder {
	exps := make([]promptExpectation, len(steps))
	for i, s := range steps {
		exps[i] = promptExpectation{
			pattern: regexp.MustCompile("(?i)" + s.pattern),
			answer:  s.answer,
		}
	}
	return &orderedPromptResponder{expectations: exps}
}

func (r *orderedPromptResponder) nextAnswer(transcript string) (string, error) {
	if r.cursor > len(transcript) {
		r.cursor = len(transcript)
	}
	visible := normalizeTerminalRedraws(transcript[r.cursor:])
	if r.position >= len(r.expectations) {
		return "", fmt.Errorf("unexpected prompt output %q; no prompt was expected", visible)
	}
	exp := r.expectations[r.position]
	if !exp.pattern.MatchString(visible) {
		return "", fmt.Errorf("unexpected prompt %q; expected prompt %q", visible, exp.pattern.String())
	}
	r.position++
	r.cursor = len(transcript)
	return exp.answer, nil
}

func (r *orderedPromptResponder) finish(transcript string) error {
	if r.position < len(r.expectations) {
		tail := normalizeTerminalRedraws(transcript[r.cursor:])
		return fmt.Errorf("session exited before expected prompt %q; last output was %q",
			r.expectations[r.position].pattern.String(), tail)
	}
	return nil
}

func normalizeTerminalRedraws(output string) string {
	clean := ansiEscapeRe.ReplaceAllString(output, "")
	var rows []string
	var line strings.Builder
	for i := 0; i < len(clean); i++ {
		ch := clean[i]
		switch ch {
		case '\r':
			if i+1 < len(clean) && clean[i+1] == '\n' {
				if line.Len() > 0 {
					rows = append(rows, line.String())
				}
				line.Reset()
				i++
			} else {
				line.Reset()
			}
		case '\n':
			if line.Len() > 0 {
				rows = append(rows, line.String())
			}
			line.Reset()
		default:
			line.WriteByte(ch)
		}
	}
	if line.Len() > 0 {
		rows = append(rows, line.String())
	}
	return strings.TrimSpace(strings.Join(rows, "\n"))
}

func TestOrderedPromptResponderFaults(t *testing.T) {
	steps := []struct{ pattern, answer string }{
		{pattern: `Project directory`, answer: "/tmp/proj"},
		{pattern: `Scenario`, answer: "commit"},
		{pattern: `Platform channel`, answer: "stable"},
		{pattern: `Optional components`, answer: "workflow,mcp"},
		{pattern: `Access mode`, answer: "local"},
	}

	t.Run("handles split redraws and consumes prompts in order", func(t *testing.T) {
		r := newOrderedPromptResponder(steps)
		first := "Downloading… 75%\r\x1b[32mProject dire\x1b[0mctory (press Enter): "
		ans, err := r.nextAnswer(first)
		if err != nil || ans != "/tmp/proj" {
			t.Fatalf("step 0: ans=%q err=%v", ans, err)
		}
		second := first + "\nScenario [commit]: "
		ans, err = r.nextAnswer(second)
		if err != nil || ans != "commit" {
			t.Fatalf("step 1: ans=%q err=%v", ans, err)
		}
		third := second + "\nPlatform channel [stable]: "
		ans, err = r.nextAnswer(third)
		if err != nil || ans != "stable" {
			t.Fatalf("step 2: ans=%q err=%v", ans, err)
		}
		fourth := third + "\nOptional components: "
		ans, err = r.nextAnswer(fourth)
		if err != nil || ans != "workflow,mcp" {
			t.Fatalf("step 3: ans=%q err=%v", ans, err)
		}
		fifth := fourth + "\nAccess mode [local, secured]: "
		ans, err = r.nextAnswer(fifth)
		if err != nil || ans != "local" {
			t.Fatalf("step 4: ans=%q err=%v", ans, err)
		}
		if err := r.finish(fifth + "\nDone.\n"); err != nil {
			t.Fatalf("finish: %v", err)
		}
	})

	t.Run("rejects unexpected prompt between expected prompts", func(t *testing.T) {
		r := newOrderedPromptResponder(steps[:2])
		first := "Project directory: "
		if _, err := r.nextAnswer(first); err != nil {
			t.Fatalf("step 0: %v", err)
		}
		_, err := r.nextAnswer(first + "\rUnexpected prompt: ")
		if err == nil || !strings.Contains(err.Error(), "unexpected prompt") || !strings.Contains(err.Error(), "Scenario") {
			t.Fatalf("expected unexpected-prompt error mentioning Scenario, got %v", err)
		}
	})

	t.Run("rejects extra prompt after all answers", func(t *testing.T) {
		r := newOrderedPromptResponder(steps[:1])
		first := "Project directory: "
		if _, err := r.nextAnswer(first); err != nil {
			t.Fatalf("step 0: %v", err)
		}
		_, err := r.nextAnswer(first + "\nUnexpected trailing prompt: ")
		if err == nil || !strings.Contains(err.Error(), "no prompt was expected") {
			t.Fatalf("expected trailing-prompt error, got %v", err)
		}
	})

	t.Run("reports missing expected prompt on early exit", func(t *testing.T) {
		r := newOrderedPromptResponder(steps[:2])
		first := "Project directory: "
		if _, err := r.nextAnswer(first); err != nil {
			t.Fatalf("step 0: %v", err)
		}
		err := r.finish(first + "\nExiting early…\n")
		if err == nil || !strings.Contains(err.Error(), "Scenario") {
			t.Fatalf("expected early-exit error mentioning Scenario, got %v", err)
		}
	})
}
