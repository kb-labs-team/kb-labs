package v2cli

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/mail"
	"os"
	"os/signal"
	"regexp"
	"strings"
	"syscall"
	"unicode"

	clikitcommand "github.com/kb-labs/clikit/command"
	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/supervisor"
)

type doctorRecoveryResult struct {
	OK        bool   `json:"ok"`
	Operation string `json:"operation"`
	Recovered bool   `json:"recovered"`
	Output    string `json:"output"`
}

func (doctorRecoveryResult) doctorOperationResult() {}

func (r doctorRecoveryResult) human() string {
	return "Administrator recovery completed."
}

var (
	recoveryKeyValueSecretPattern = regexp.MustCompile(`(?i)\b(generated[_-]?password|recovery[_-]?code|raw[_-]?code|password|passcode|secret|api[_-]?token|access[_-]?token|refresh[_-]?token|token|code)\s*([:=])\s*\S+`)
	recoveryLabeledLinePattern    = regexp.MustCompile(`(?i)^\s*(generated\s+password|recovery\s+code|one-time\s+code|password|secret|token|code)\s*:\s*.+$`)
	recoveryBearerPattern         = regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+`)
	recoveryPatPattern            = regexp.MustCompile(`\bkbl_(?:pat|app|host)_[A-Za-z0-9._~+/=-]+`)
)

func isSecretRecoveryJSONKey(key string) bool {
	normalized := strings.ToLower(strings.NewReplacer("-", "", "_", "").Replace(strings.TrimSpace(key)))
	switch normalized {
	case "password", "generatedpassword", "recoverycode", "rawcode", "oneTimecode", "onetimecode",
		"code", "secret", "token", "apitoken", "accesstoken", "refreshtoken", "clientsecret", "pat":
		return true
	default:
		return false
	}
}

func scrubRecoveryJSONValue(value any) any {
	switch typed := value.(type) {
	case map[string]any:
		cleaned := make(map[string]any, len(typed))
		for k, v := range typed {
			if isSecretRecoveryJSONKey(k) {
				continue
			}
			cleaned[k] = scrubRecoveryJSONValue(v)
		}
		return cleaned
	case []any:
		cleaned := make([]any, len(typed))
		for idx, elem := range typed {
			cleaned[idx] = scrubRecoveryJSONValue(elem)
		}
		return cleaned
	case string:
		return sanitizeRecoveryTextLine(typed)
	default:
		return value
	}
}

func sanitizeRecoveryTextLine(line string) string {
	if recoveryLabeledLinePattern.MatchString(line) {
		prefix := strings.SplitN(line, ":", 2)[0]
		return prefix + ": [REDACTED]"
	}
	redacted := recoveryBearerPattern.ReplaceAllString(line, "Bearer [REDACTED]")
	redacted = recoveryPatPattern.ReplaceAllString(redacted, "[REDACTED]")
	redacted = recoveryKeyValueSecretPattern.ReplaceAllString(redacted, "$1$2[REDACTED]")
	return diag.RedactText(redacted)
}

// sanitizeRecoveryToolOutput strips any secret material from recovery tool
// stdout/stderr so zero secret bytes can ever leak into JSON or terminal output (INV-08, S-400.15).
func sanitizeRecoveryToolOutput(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	var parsed any
	if err := json.Unmarshal([]byte(trimmed), &parsed); err == nil {
		switch parsed.(type) {
		case map[string]any, []any:
			cleaned := scrubRecoveryJSONValue(parsed)
			if encoded, marshalErr := json.Marshal(cleaned); marshalErr == nil {
				return string(encoded)
			}
		}
	}
	rawLines := strings.Split(trimmed, "\n")
	outLines := make([]string, 0, len(rawLines))
	for _, line := range rawLines {
		trimmedLine := strings.TrimSpace(line)
		if trimmedLine == "" {
			continue
		}
		var lineJSON any
		if strings.HasPrefix(trimmedLine, "{") && json.Unmarshal([]byte(trimmedLine), &lineJSON) == nil {
			if encoded, marshalErr := json.Marshal(scrubRecoveryJSONValue(lineJSON)); marshalErr == nil {
				outLines = append(outLines, string(encoded))
				continue
			}
		}
		outLines = append(outLines, sanitizeRecoveryTextLine(line))
	}
	return strings.Join(outLines, "\n")
}

// Validate before root discovery, confirmation or reading password input.
func (in doctorCommandInput) validateRecovery() *diag.Diag {
	invalid := func(hint string) *diag.Diag {
		return contracts.NewDiag(contracts.CodeInputRequired, "Invalid administrator recovery options.", hint, nil)
	}
	r := in.Recover
	if in.Fix || in.InputFile != "" {
		return invalid("Run --recover separately from --fix or --doctor-input.")
	}
	if r.Generate && r.PasswordStdin {
		return invalid("Choose one password source, --generate or --password-stdin.")
	}
	if r.SelectOwner != "" && (r.Email != "" || r.PasswordStdin || r.Generate) {
		return invalid("Use --select-owner without an email or password source.")
	}
	for _, arg := range []struct{ name, value string }{{"tenant", r.Tenant}, {"select-owner", r.SelectOwner}, {"email", r.Email}} {
		if arg.value == "" && (in.Command == nil || !in.Command.Flags().Changed(arg.name)) {
			continue
		}
		if arg.value == "" || strings.HasPrefix(arg.value, "-") || strings.IndexFunc(arg.value, func(c rune) bool { return unicode.IsControl(c) || unicode.IsSpace(c) }) >= 0 {
			return invalid("Supply a non-empty value without whitespace or leading dashes for --" + arg.name + ".")
		}
	}
	if r.Email != "" {
		addr, err := mail.ParseAddress(r.Email)
		if err != nil || addr.Address != r.Email {
			return invalid("Supply a single administrator address with --email.")
		}
	}
	return nil
}

func executeRecover(inv doctorCommandInput) (doctorRecoveryResult, *diag.Diag) {
	root, resolveDiag := resolvePlatformRoot(inv.PlatformRoot, inv.Executable)
	if resolveDiag != nil {
		return doctorRecoveryResult{}, resolveDiag
	}
	inv.PlatformRoot = root
	if strings.TrimSpace(inv.Recover.Email) == "" && strings.TrimSpace(inv.Recover.SelectOwner) == "" {
		if email := resolveBootstrapAdminEmail(inv.PlatformRoot); email != "" {
			inv.Recover.Email = email
			if failure := inv.validateRecovery(); failure != nil {
				return doctorRecoveryResult{}, failure
			}
		}
	}
	command := hostCommand{PlatformRoot: inv.PlatformRoot, Foreground: inv.Foreground, Executable: inv.Executable, Version: buildVersion}
	runner, state, failure := command.setup("recover")
	if failure != nil {
		return doctorRecoveryResult{}, failure
	}
	interaction := clikitcommand.FromCommand(inv.Command)
	if !inv.Recover.Yes {
		confirmArgs := []string{"kb-create", "doctor", "--platform-root", inv.PlatformRoot, "--recover"}
		if tenant := strings.TrimSpace(inv.Recover.Tenant); tenant != "" {
			confirmArgs = append(confirmArgs, "--tenant", tenant)
		}
		if selectOwner := strings.TrimSpace(inv.Recover.SelectOwner); selectOwner != "" {
			confirmArgs = append(confirmArgs, "--select-owner", selectOwner)
		}
		confirmArgs = append(confirmArgs, "--yes")
		_, confirmFailure := interaction.Confirm(fmt.Sprintf("This will run the platform's administrator recovery tool for %s. Continue? [y/N] ", inv.PlatformRoot), "rerun `"+contracts.ShellCommand(confirmArgs...)+"`")
		if confirmFailure != nil {
			return doctorRecoveryResult{}, confirmFailure
		}
	}
	release, err := state.AcquireOperation("recover")
	if err != nil {
		return doctorRecoveryResult{}, asDiag(err)
	}
	defer release()
	if runner.Spec.Recover == nil {
		return doctorRecoveryResult{}, contracts.NewDiag(contracts.CodeRecoveryUnavailable, "The installed platform does not ship a recovery tool.", "Update the platform with \"kb-create update\", then retry.", nil)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	truth, observeErr := supervisor.Observe(ctx, runner, state)
	if observeErr != nil {
		return doctorRecoveryResult{}, asDiag(observeErr)
	}
	if truth.Kind != supervisor.KindStopped {
		return doctorRecoveryResult{}, contracts.NewDiag(contracts.CodeRecoveryHostRunning, "Recovery needs the host to be stopped, but it is running.", "Run \"kb-create stop\", recover, then \"kb-create start\".", nil)
	}
	var toolOutput bytes.Buffer
	var toolStderr bytes.Buffer
	code, err := runner.RunTool(ctx, *runner.Spec.Recover, inv.Recover.args(), interaction.Input(), &toolOutput, &toolStderr)
	if sanitizedErr := sanitizeRecoveryToolOutput(toolStderr.String()); sanitizedErr != "" && interaction.ErrorWriter() != nil {
		_, _ = fmt.Fprintln(interaction.ErrorWriter(), sanitizedErr)
	}
	if err != nil {
		return doctorRecoveryResult{}, contracts.NewDiag(contracts.CodeRecoveryFailed, "The platform's recovery tool could not be run.", "Inspect the platform installation with \"kb-create doctor\".", err)
	}
	if code != 0 {
		failure := contracts.NewDiag(contracts.CodeRecoveryFailed, "The platform recovery tool reported failure.", "Inspect the platform installation with `kb-create doctor`.", nil)
		return doctorRecoveryResult{}, failure
	}
	return doctorRecoveryResult{
		OK:        true,
		Operation: "recover",
		Recovered: true,
		Output:    sanitizeRecoveryToolOutput(toolOutput.String()),
	}, nil
}
