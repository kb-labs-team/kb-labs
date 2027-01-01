package wizard

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"

	"github.com/charmbracelet/lipgloss"
	"github.com/charmbracelet/x/term"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/flow"
	"github.com/kb-labs/create/v2/scenario"
	"github.com/kb-labs/create/v2/secrets"
)

// ErrCancelled is returned when the operator quits or cancels the interactive
// product setup wizard without applying any changes.
var ErrCancelled = errors.New("operation cancelled by user")

// MenuOption represents one selectable entry in SelectMenu.
type MenuOption struct {
	ID          string
	Label       string
	Description string
	Badge       string
}

// ProductIO supplies terminal and environment dependencies for RequestProduct.
type ProductIO struct {
	In               io.Reader
	Out              io.Writer
	Cwd              string
	PlatformChannel  string
	ServiceProfile   string
	GatewayURL       string
	ProjectRoot      string
	PresetID         string
	CheckGatewayPort func(gatewayURL string) error
	LookupEnv        func(key string) (string, bool)
	ReadSecret       func() (string, error)
	PendingSecrets   map[string]secrets.PendingSecret
	SkipRequirements []string
}

// ProductResult contains the compiled InstallRequest and the chosen onboarding
// metadata for Studio's first-run experience.
type ProductResult struct {
	Request       contracts.InstallRequest
	Preset        scenario.Preset
	EnteredAPIKey bool
	APIKeySaved   bool
}

// InstalledStatus summarizes an existing installation for the bare `kb-create`
// dashboard menu.
type InstalledStatus struct {
	Version      string
	Channel      string
	PlatformRoot string
	StudioURL    string
	Running      bool
	Healthy      bool
}

type productStyles struct {
	title    lipgloss.Style
	subtitle lipgloss.Style
	active   lipgloss.Style
	item     lipgloss.Style
	muted    lipgloss.Style
	badge    lipgloss.Style
	ok       lipgloss.Style
	card     lipgloss.Style
	label    lipgloss.Style
}

func newProductStyles() productStyles {
	return productStyles{
		title:    lipgloss.NewStyle().Bold(true).Foreground(lipgloss.Color("39")),
		subtitle: lipgloss.NewStyle().Foreground(lipgloss.Color("245")),
		active:   lipgloss.NewStyle().Bold(true).Foreground(lipgloss.Color("39")),
		item:     lipgloss.NewStyle(),
		muted:    lipgloss.NewStyle().Foreground(lipgloss.Color("244")),
		badge:    lipgloss.NewStyle().Bold(true).Foreground(lipgloss.Color("34")),
		ok:       lipgloss.NewStyle().Bold(true).Foreground(lipgloss.Color("34")),
		card: lipgloss.NewStyle().
			Border(lipgloss.RoundedBorder()).
			BorderForeground(lipgloss.Color("240")).
			Padding(0, 2),
		label: lipgloss.NewStyle().Width(11).Foreground(lipgloss.Color("244")),
	}
}

// DetectGitRepoRoot walks upward from cwd looking for a .git file or directory.
// It ignores a bare home directory unless $HOME/.git explicitly exists.
func DetectGitRepoRoot(cwd string) (string, bool) {
	if strings.TrimSpace(cwd) == "" {
		return "", false
	}
	abs, err := filepath.Abs(cwd)
	if err != nil {
		return "", false
	}
	dir := abs
	for {
		gitPath := filepath.Join(dir, ".git")
		if _, statErr := os.Stat(gitPath); statErr == nil {
			if canonical, evalErr := filepath.EvalSymlinks(dir); evalErr == nil {
				return canonical, true
			}
			return dir, true
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", false
		}
		dir = parent
	}
}

// SelectMenu renders a styled choice menu. On a real terminal it switches into
// raw mode for arrow-key navigation (with safe restoration on exit and signals);
// otherwise it falls back to line-buffered numeric/ID selection.
func SelectMenu(in io.Reader, out io.Writer, title string, options []MenuOption, defaultIdx int) (string, error) {
	if len(options) == 0 {
		return "", fmt.Errorf("menu requires at least one option")
	}
	if defaultIdx < 0 || defaultIdx >= len(options) {
		defaultIdx = 0
	}
	if file, ok := in.(*os.File); ok && term.IsTerminal(file.Fd()) {
		if outFile, outOK := out.(*os.File); outOK && term.IsTerminal(outFile.Fd()) {
			return selectMenuRaw(file, out, title, options, defaultIdx)
		}
	}
	return selectMenuLine(bufio.NewReader(in), out, title, options, defaultIdx)
}

func renderMenuLines(styles productStyles, title string, options []MenuOption, selected int, hint string) string {
	var b strings.Builder
	if title != "" {
		b.WriteString(styles.title.Render(title))
		b.WriteByte('\n')
	}
	for i, opt := range options {
		isSelected := i == selected
		prefix := "    ○ "
		name := styles.item.Render(opt.Label)
		if isSelected {
			prefix = styles.active.Render("  ▸ ● ")
			name = styles.active.Render(opt.Label)
		}
		badge := ""
		if opt.Badge != "" {
			badge = " " + styles.badge.Render("("+opt.Badge+")")
		}
		b.WriteString(prefix + name + badge + "\n")
		if opt.Description != "" {
			b.WriteString("      " + styles.muted.Render(opt.Description) + "\n")
		}
	}
	if hint != "" {
		b.WriteString("\n" + styles.muted.Render("  "+hint) + "\n")
	}
	return b.String()
}

func countLines(s string) int {
	return strings.Count(s, "\n")
}

func selectMenuRaw(in *os.File, out io.Writer, title string, options []MenuOption, selected int) (string, error) {
	fd := in.Fd()
	oldState, err := term.MakeRaw(fd)
	if err != nil {
		return selectMenuLine(bufio.NewReader(in), out, title, options, selected)
	}
	restored := false
	restore := func() {
		if !restored {
			restored = true
			_ = term.Restore(fd, oldState)
		}
	}
	defer restore()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	styles := newProductStyles()
	const hint = "↑/↓ choose · 1-"
	fullHint := fmt.Sprintf("%s%d jump · Enter continue · q cancel", hint, len(options))
	if len(options) > 9 {
		fullHint = "↑/↓ choose · Enter continue · q cancel"
	}

	writeRaw := func(s string) error {
		// In raw mode LF does not imply CR, so emit CRLF explicitly.
		normalized := strings.ReplaceAll(s, "\r\n", "\n")
		normalized = strings.ReplaceAll(normalized, "\n", "\r\n")
		_, wErr := io.WriteString(out, normalized)
		return wErr
	}

	rendered := renderMenuLines(styles, title, options, selected, fullHint)
	if err := writeRaw(rendered); err != nil {
		return "", err
	}
	lines := countLines(rendered)

	redraw := func() error {
		var b strings.Builder
		if lines > 0 {
			fmt.Fprintf(&b, "\x1b[%dA\r\x1b[J", lines)
		}
		rendered = renderMenuLines(styles, title, options, selected, fullHint)
		b.WriteString(rendered)
		lines = countLines(rendered)
		return writeRaw(b.String())
	}

	buf := make([]byte, 8)
	for {
		select {
		case <-sigCh:
			restore()
			_, _ = io.WriteString(out, "\r\n")
			return "", ErrCancelled
		default:
		}
		n, readErr := in.Read(buf)
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				restore()
				_, _ = io.WriteString(out, "\r\n")
				return "", ErrCancelled
			}
			return "", readErr
		}
		if n == 0 {
			continue
		}
		data := buf[:n]
		switch {
		case data[0] == 3: // Ctrl-C
			restore()
			_, _ = io.WriteString(out, "\r\n")
			return "", ErrCancelled
		case data[0] == '\r' || data[0] == '\n':
			restore()
			_, _ = io.WriteString(out, "\r\n")
			return options[selected].ID, nil
		case data[0] == 'q' || data[0] == 'Q':
			restore()
			_, _ = io.WriteString(out, "\r\n")
			return "", ErrCancelled
		case data[0] == 'k' || data[0] == 'K':
			selected = (selected - 1 + len(options)) % len(options)
			if err := redraw(); err != nil {
				return "", err
			}
		case data[0] == 'j' || data[0] == 'J':
			selected = (selected + 1) % len(options)
			if err := redraw(); err != nil {
				return "", err
			}
		case data[0] >= '1' && data[0] <= '9':
			idx := int(data[0] - '1')
			if idx >= 0 && idx < len(options) {
				selected = idx
				if err := redraw(); err != nil {
					return "", err
				}
				restore()
				_, _ = io.WriteString(out, "\r\n")
				return options[selected].ID, nil
			}
		case len(data) >= 3 && data[0] == 0x1b && (data[1] == '[' || data[1] == 'O'):
			switch data[2] {
			case 'A': // Up
				selected = (selected - 1 + len(options)) % len(options)
				if err := redraw(); err != nil {
					return "", err
				}
			case 'B': // Down
				selected = (selected + 1) % len(options)
				if err := redraw(); err != nil {
					return "", err
				}
			}
		}
	}
}

func selectMenuLine(reader *bufio.Reader, out io.Writer, title string, options []MenuOption, defaultIdx int) (string, error) {
	styles := newProductStyles()
	if title != "" {
		if err := renderPrompt(out, "%s\n", styles.title.Render(title)); err != nil {
			return "", err
		}
	}
	for i, opt := range options {
		badge := ""
		if opt.Badge != "" {
			badge = " (" + opt.Badge + ")"
		}
		if err := renderPrompt(out, "  %d. %s%s\n", i+1, opt.Label, badge); err != nil {
			return "", err
		}
		if opt.Description != "" {
			if err := renderPrompt(out, "     %s\n", opt.Description); err != nil {
				return "", err
			}
		}
	}
	for attempt := 1; attempt <= maxPromptAttempts; attempt++ {
		if err := renderPrompt(out, "Choose [1-%d] (default %d, q to cancel): ", len(options), defaultIdx+1); err != nil {
			return "", err
		}
		line, eof, err := readInteractiveLine(reader)
		if err != nil {
			return "", err
		}
		trimmed := strings.TrimSpace(line)
		if eof && trimmed == "" {
			return options[defaultIdx].ID, nil
		}
		if trimmed == "" {
			return options[defaultIdx].ID, nil
		}
		if strings.EqualFold(trimmed, "q") || strings.EqualFold(trimmed, "quit") || strings.EqualFold(trimmed, "cancel") {
			return "", ErrCancelled
		}
		if idx, convErr := strconv.Atoi(trimmed); convErr == nil && idx >= 1 && idx <= len(options) {
			return options[idx-1].ID, nil
		}
		for _, opt := range options {
			if strings.EqualFold(trimmed, opt.ID) {
				return opt.ID, nil
			}
		}
		if err := writeInlineError(out, contracts.CodeWizardInputInvalid, fmt.Sprintf("choice %q is invalid; enter 1-%d or q to cancel", trimmed, len(options))); err != nil {
			return "", err
		}
	}
	return "", wizardInputDiag("too many invalid menu selections", fmt.Sprintf("Enter a number from 1 to %d.", len(options)), nil)
}

func defaultProductChannel(source catalog.Catalog, requested string) (string, error) {
	if strings.TrimSpace(requested) != "" {
		return requested, nil
	}
	if _, ok := source.Channels[contracts.ChannelStable]; ok {
		return string(contracts.ChannelStable), nil
	}
	channels := availableChannels(source)
	if len(channels) == 0 {
		return "", fmt.Errorf("release index declares no channels")
	}
	return channels[0], nil
}

// CompilePresetRequest deterministically maps a product preset and optional
// overrides into the standard V2 InstallRequest via scenario.CompilePreset.
func CompilePresetRequest(source catalog.Catalog, platformRoot string, preset scenario.Preset, opts ProductIO) (contracts.InstallRequest, error) {
	if err := catalog.Verify(source); err != nil {
		return contracts.InstallRequest{}, err
	}
	channel, err := defaultProductChannel(source, opts.PlatformChannel)
	if err != nil {
		return contracts.InstallRequest{}, err
	}
	profile := opts.ServiceProfile
	if profile == "" {
		profile = "default"
	}
	var projectRoot string
	if strings.TrimSpace(opts.ProjectRoot) != "" {
		canonical, pathErr := contracts.ValidateProjectSelection(opts.ProjectRoot)
		if pathErr != nil {
			return contracts.InstallRequest{}, pathErr
		}
		projectRoot = canonical
	}
	base := contracts.InstallRequest{
		Schema:         contracts.RequestSchema,
		PlatformRoot:   platformRoot,
		ProjectRoot:    projectRoot,
		Platform:       contracts.VersionSelector{Channel: contracts.Channel(channel)},
		ServiceProfile: profile,
		GatewayURL:     strings.TrimSpace(opts.GatewayURL),
		Policy:         contracts.PolicyCompatible,
		Source:         contracts.SourceRegistry,
	}
	return scenario.CompilePreset(preset, base, nil)
}

func openAISecretRequirementIDs(source catalog.Catalog, channel string) []string {
	version, ok := source.Channels[contracts.Channel(channel)]
	if !ok {
		return nil
	}
	bundle, ok := findPlatform(source.Platforms, version)
	if !ok {
		return nil
	}
	seen := map[string]struct{}{}
	var ids []string
	for _, req := range bundle.Config {
		if req.Secret && req.Env == "OPENAI_API_KEY" {
			if _, exists := seen[req.ID]; !exists {
				seen[req.ID] = struct{}{}
				ids = append(ids, req.ID)
			}
		}
	}
	for _, adapter := range source.Adapters {
		for _, req := range adapter.Config {
			if req.Secret && req.Env == "OPENAI_API_KEY" {
				if _, exists := seen[req.ID]; !exists {
					seen[req.ID] = struct{}{}
					ids = append(ids, req.ID)
				}
			}
		}
	}
	sort.Strings(ids)
	return ids
}

func renderProductSummaryCard(styles productStyles, preset scenario.Preset, platformRoot, projectRoot, gatewayURL string, components, plugins []string, accessMode string) string {
	compText := "CLI only (no optional services)"
	if len(components) > 0 {
		names := make([]string, 0, len(components))
		for _, c := range components {
			switch c {
			case "studio":
				names = append(names, "Studio")
			case "mcp":
				names = append(names, "MCP Hub")
			case "workflow":
				names = append(names, "Workflows")
			default:
				names = append(names, c)
			}
		}
		compText = strings.Join(names, " · ")
	}
	pluginText := "none"
	if len(plugins) > 0 {
		pluginText = strings.Join(plugins, ", ")
	}
	accessText := "Local only (this computer, no login)"
	if accessMode == "secured" {
		accessText = "Secured (login, scoped tokens, audit trail)"
	}
	var lines []string
	lines = append(lines, styles.title.Render("Ready to install KB Labs"), "")
	lines = append(lines, styles.label.Render("Preset")+preset.Title)
	lines = append(lines, styles.label.Render("Includes")+compText)
	lines = append(lines, styles.label.Render("Plugins")+pluginText)
	lines = append(lines, styles.label.Render("Access")+accessText)
	if projectRoot != "" {
		lines = append(lines, styles.label.Render("Project")+projectRoot+" (zero .kb/ files written)")
	}
	if gatewayURL != "" {
		lines = append(lines, styles.label.Render("Gateway")+gatewayURL)
	}
	lines = append(lines, styles.label.Render("Location")+platformRoot)
	return styles.card.Render(strings.Join(lines, "\n"))
}

// RequestProduct runs the human-first onboarding TUI and compiles choices into
// the standard InstallRequest contract.
func RequestProduct(source catalog.Catalog, platformRoot string, opts ProductIO) (ProductResult, error) {
	if err := catalog.Verify(source); err != nil {
		return ProductResult{}, err
	}
	if strings.TrimSpace(platformRoot) == "" {
		return ProductResult{}, fmt.Errorf("platform root is required")
	}
	if opts.In == nil || opts.Out == nil {
		return ProductResult{}, fmt.Errorf("wizard input and output are required")
	}
	lookupEnv := opts.LookupEnv
	if lookupEnv == nil {
		lookupEnv = os.LookupEnv
	}
	styles := newProductStyles()
	reader := bufio.NewReader(opts.In)

	if err := renderPrompt(opts.Out, "\n%s\n%s\n\n",
		styles.title.Render("  KB Labs — Self-Hosted Agentic Infrastructure"),
		styles.subtitle.Render("  Local-first Studio, MCP plugin hub, and unified Gateway."),
	); err != nil {
		return ProductResult{}, err
	}

	// Screen 1 — Pick a product preset.
	var preset scenario.Preset
	if strings.TrimSpace(opts.PresetID) != "" {
		found, ok := scenario.LookupPreset(opts.PresetID)
		if !ok {
			return ProductResult{}, contracts.NewDiag(
				contracts.CodeWizardInputInvalid,
				fmt.Sprintf("preset %q is not available", opts.PresetID),
				"Choose one of: "+strings.Join(scenario.PresetIDs(), ", ")+".",
				nil,
			)
		}
		preset = found
	} else {
		presets := scenario.ProductPresets()
		menu := make([]MenuOption, 0, len(presets))
		for _, p := range presets {
			menu = append(menu, MenuOption{
				ID:          p.ID,
				Label:       p.Title,
				Description: p.Summary,
				Badge:       p.Badge,
			})
		}
		chosenID, err := SelectMenu(opts.In, opts.Out, "How do you want to start?", menu, 0)
		if err != nil {
			return ProductResult{}, err
		}
		preset, _ = scenario.LookupPreset(chosenID)
	}

	components := scenario.SortedComponents(preset.Components)
	pluginIDs := append([]string(nil), preset.OfficialPlugins...)
	accessMode := preset.AccessMode
	gatewayURL := strings.TrimSpace(opts.GatewayURL)
	projectRoot := strings.TrimSpace(opts.ProjectRoot)
	channel, err := defaultProductChannel(source, opts.PlatformChannel)
	if err != nil {
		return ProductResult{}, err
	}

	// Quick fork for Minimal (CLI only) / Custom…
	if preset.ID == "minimal" && strings.TrimSpace(opts.PresetID) == "" {
		mode, menuErr := SelectMenu(opts.In, opts.Out, "Minimal or Custom setup?", []MenuOption{
			{ID: "cli-only", Label: "Minimal (CLI only)", Description: "Lightweight kb CLI and baseline local host (no Studio/Workflow/MCP)"},
			{ID: "custom", Label: "Customize setup", Description: "Pick components, plugins, access mode, location, and port"},
		}, 0)
		if menuErr != nil {
			return ProductResult{}, menuErr
		}
		if mode == "custom" {
			preset.CustomizeByDefault = true
		}
	}

	// Screen 2 — Smart context (only when relevant).
	if projectRoot == "" {
		cwd := opts.Cwd
		if cwd == "" {
			cwd, _ = os.Getwd()
		}
		if repoRoot, ok := DetectGitRepoRoot(cwd); ok {
			repoName := filepath.Base(repoRoot)
			if err := renderPrompt(opts.Out, "Connect current repo (%s)? Zero .kb/ files are written to it. [Y/n] ", repoName); err != nil {
				return ProductResult{}, err
			}
			line, _, readErr := readInteractiveLine(reader)
			if readErr != nil {
				return ProductResult{}, readErr
			}
			ans := strings.ToLower(strings.TrimSpace(line))
			if ans == "" || ans == "y" || ans == "yes" {
				projectRoot = repoRoot
			}
		}
	} else {
		canonical, pathErr := contracts.ValidateProjectSelection(projectRoot)
		if pathErr != nil {
			return ProductResult{}, pathErr
		}
		projectRoot = canonical
	}

	enteredAPIKey := false
	apiKeySaved := false
	if preset.UsesAI {
		if val, ok := lookupEnv("OPENAI_API_KEY"); ok && strings.TrimSpace(val) != "" {
			if err := renderPrompt(opts.Out, "%s\n\n", styles.ok.Render("✓ Using OPENAI_API_KEY from environment")); err != nil {
				return ProductResult{}, err
			}
		} else {
			if err := renderPrompt(opts.Out, "\n%s\n%s\n",
				styles.item.Render("OpenAI API key (optional — press Enter to skip)"),
				styles.muted.Render("Not needed to boot Studio or connect Claude Code / Cursor / Codex via MCP."),
			); err != nil {
				return ProductResult{}, err
			}
			if err := renderPrompt(opts.Out, "OPENAI_API_KEY: "); err != nil {
				return ProductResult{}, err
			}
			secretVal, _, readErr := readSecretEOF(reader, IO{In: opts.In, Out: opts.Out, ReadSecret: opts.ReadSecret})
			if readErr != nil {
				return ProductResult{}, readErr
			}
			secretVal = strings.TrimSpace(secretVal)
			if secretVal != "" {
				enteredAPIKey = true
				reqIDs := openAISecretRequirementIDs(source, channel)
				if len(reqIDs) > 0 && opts.PendingSecrets != nil {
					for _, reqID := range reqIDs {
						opts.PendingSecrets[reqID] = secrets.PendingSecret{Value: secretVal}
					}
					apiKeySaved = true
					if err := renderPrompt(opts.Out, "%s\n\n", styles.ok.Render("✓ API key captured securely (hidden)")); err != nil {
						return ProductResult{}, err
					}
				} else {
					if err := renderPrompt(opts.Out, "%s\n\n", styles.muted.Render("Note: this release index has no secret slot for OPENAI_API_KEY; export it or configure your provider in Studio Settings.")); err != nil {
						return ProductResult{}, err
					}
				}
			} else {
				if err := renderPrompt(opts.Out, "%s\n\n", styles.muted.Render("Skipped — you can add an API key or swap providers in Studio anytime.")); err != nil {
					return ProductResult{}, err
				}
			}
		}
	}

	customizeLoop := func() error {
		for {
			choice, menuErr := SelectMenu(opts.In, opts.Out, "Customize installation", []MenuOption{
				{ID: "location", Label: "Location", Description: platformRoot},
				{ID: "components", Label: "Components", Description: emptyFallback(strings.Join(components, ", "), "none (CLI only)")},
				{ID: "plugins", Label: "Official plugins", Description: emptyFallback(strings.Join(pluginIDs, ", "), "none")},
				{ID: "access", Label: "Access mode", Description: accessMode},
				{ID: "gateway", Label: "Gateway URL", Description: emptyFallback(gatewayURL, "automatic loopback port")},
				{ID: "done", Label: "Done customizing", Description: "Return to install summary"},
			}, 5)
			if menuErr != nil {
				return menuErr
			}
			switch choice {
			case "location":
				if err := renderPrompt(opts.Out, "Install directory (current %s): ", platformRoot); err != nil {
					return err
				}
				line, _, readErr := readInteractiveLine(reader)
				if readErr != nil {
					return readErr
				}
				if trimmed := strings.TrimSpace(line); trimmed != "" {
					abs, absErr := filepath.Abs(trimmed)
					if absErr != nil {
						return absErr
					}
					platformRoot = abs
				}
			case "components":
				updated, compErr := readOptionalComponents(reader, opts.Out, nil, true)
				if compErr != nil {
					return compErr
				}
				components = scenario.SortedComponents(*updated)
			case "plugins":
				if err := renderPrompt(opts.Out, "Official plugins [%s] (comma-separated; blank for none): ", strings.Join(scenario.OfficialPluginIDs(), ", ")); err != nil {
					return err
				}
				line, _, readErr := readInteractiveLine(reader)
				if readErr != nil {
					return readErr
				}
				trimmed := strings.TrimSpace(line)
				if trimmed == "" {
					pluginIDs = nil
				} else {
					parts := strings.Split(trimmed, ",")
					if _, resolveErr := scenario.ResolveOfficialPlugins(parts); resolveErr != nil {
						if err := writeInlineError(opts.Out, contracts.CodeWizardInputInvalid, resolveErr.Error()); err != nil {
							return err
						}
						continue
					}
					cleaned := make([]string, 0, len(parts))
					for _, p := range parts {
						if item := strings.TrimSpace(p); item != "" {
							cleaned = append(cleaned, item)
						}
					}
					pluginIDs = cleaned
				}
			case "access":
				nextAccess, accErr := SelectMenu(opts.In, opts.Out, "Access mode", []MenuOption{
					{ID: "local", Label: "Local only", Description: "No login, accepts connections from this computer only"},
					{ID: "secured", Label: "Secured", Description: "First administrator login, scoped tokens, and audit trail"},
				}, boolIdx(accessMode == "secured"))
				if accErr != nil {
					return accErr
				}
				accessMode = nextAccess
			case "gateway":
				nextURL, urlErr := readGatewayURL(reader, IO{
					In: opts.In, Out: opts.Out, PromptGatewayURL: true,
					CheckGatewayPort: opts.CheckGatewayPort,
				}, true)
				if urlErr != nil {
					return urlErr
				}
				gatewayURL = nextURL
			case "done":
				return nil
			}
		}
	}

	if preset.CustomizeByDefault {
		if err := customizeLoop(); err != nil {
			return ProductResult{}, err
		}
	}

	// Screen 3 — Compact summary card + [Enter] Install & Launch · [c] Customize · [q] Cancel.
	for {
		card := renderProductSummaryCard(styles, preset, platformRoot, projectRoot, gatewayURL, components, pluginIDs, accessMode)
		if err := renderPrompt(opts.Out, "\n%s\n\n", card); err != nil {
			return ProductResult{}, err
		}
		if err := renderPrompt(opts.Out, "[Enter] Install & Launch   [c] Customize   [q] Cancel: "); err != nil {
			return ProductResult{}, err
		}
		line, eof, readErr := readInteractiveLine(reader)
		if readErr != nil {
			return ProductResult{}, readErr
		}
		ans := strings.ToLower(strings.TrimSpace(line))
		if eof && ans == "" {
			break
		}
		switch ans {
		case "", "y", "yes":
			goto proceed
		case "c", "customize":
			if err := customizeLoop(); err != nil {
				return ProductResult{}, err
			}
		case "q", "n", "no", "cancel", "quit":
			return ProductResult{}, ErrCancelled
		default:
			if err := renderPrompt(opts.Out, "Press Enter to install, c to customize, or q to cancel.\n"); err != nil {
				return ProductResult{}, err
			}
		}
	}

proceed:
	preset.Components = scenario.SortedComponents(components)
	preset.OfficialPlugins = pluginIDs
	preset.AccessMode = accessMode
	if accessMode == "secured" {
		preset.ScenarioID = "custom"
	} else {
		preset.ScenarioID = "explore"
	}

	// Secured installs reuse the existing scenario flow for admin email/tenant/password/jwt secret.
	var request contracts.InstallRequest
	if accessMode == "secured" {
		specs, specErr := scenario.ResolveOfficialPlugins(pluginIDs)
		if specErr != nil {
			return ProductResult{}, specErr
		}
		specs = scenario.OfficialMarketplaceSpecsForChannel(specs, contracts.Channel(channel))
		def, defErr := scenario.Load("custom")
		if defErr != nil {
			return ProductResult{}, defErr
		}
		if len(opts.SkipRequirements) > 0 {
			def = withoutRequirements(def, opts.SkipRequirements)
		}
		session, sesErr := flow.New(def, nil, nil)
		if sesErr != nil {
			return ProductResult{}, sesErr
		}
		rawSecured, _ := json.Marshal("secured")
		if err := session.Apply("access.mode", rawSecured, flow.SourceHuman); err != nil {
			return ProductResult{}, err
		}
		if err := session.Next(); err != nil {
			return ProductResult{}, err
		}
		store := secrets.Store{PlatformRoot: platformRoot}
		pending := map[string]string{}
		generatedValues := map[string]bool{}
		termIO := IO{In: opts.In, Out: opts.Out, ReadSecret: opts.ReadSecret, PendingSecrets: opts.PendingSecrets}
		for !session.State.Done {
			for _, fieldReq := range session.Inspect() {
				field := fieldReq.Field
				label := field.Label
				if label == "" {
					label = field.ID
				}
				if field.Secret {
					if val, present, readErr := store.Get(field.Requirement); readErr != nil {
						return ProductResult{}, readErr
					} else if present {
						raw, _ := json.Marshal(val)
						if err := session.Apply(field.ID, raw, flow.SourceDefault); err != nil {
							return ProductResult{}, err
						}
						continue
					}
					if field.Description != "" {
						_ = renderPrompt(opts.Out, "%s: %s\n", label, field.Description)
					}
					val, skipped, generated, secretErr := askSecret(reader, termIO, &session, field, label)
					if secretErr != nil {
						return ProductResult{}, secretErr
					}
					if !skipped {
						pending[field.Requirement] = val
						if generated {
							generatedValues[field.Requirement] = true
						}
					}
					continue
				}
				if field.ProviderFor != "" {
					if len(field.Default) > 0 {
						if err := session.Apply(field.ID, field.Default, flow.SourceDefault); err != nil {
							return ProductResult{}, err
						}
					}
					continue
				}
				if field.Description != "" {
					_ = renderPrompt(opts.Out, "%s: %s\n", label, field.Description)
				}
				if err := promptTextField(reader, opts.Out, &session, field, label); err != nil {
					return ProductResult{}, err
				}
			}
			if err := session.Next(); err != nil {
				return ProductResult{}, err
			}
		}
		profile := opts.ServiceProfile
		if profile == "" {
			profile = "default"
		}
		compCopy := scenario.SortedComponents(components)
		base := contracts.InstallRequest{
			PlatformRoot:            platformRoot,
			ProjectRoot:             projectRoot,
			Platform:                contracts.VersionSelector{Channel: contracts.Channel(channel)},
			ServiceProfile:          profile,
			GatewayURL:              gatewayURL,
			Components:              &compCopy,
			MarketplaceInstallSpecs: specs,
			Policy:                  contracts.PolicyCompatible,
			Source:                  contracts.SourceRegistry,
		}
		request, err = scenario.Compile(def, session.State, base)
		if err != nil {
			return ProductResult{}, err
		}
		for _, id := range request.SecretInputs {
			val, ok := pending[id]
			if !ok {
				continue
			}
			origin := secrets.BootstrapPasswordOrigin("")
			if id == secrets.BootstrapPassword {
				origin = secrets.BootstrapOriginSupplied
				if generatedValues[id] {
					origin = secrets.BootstrapOriginGenerated
				}
			}
			if opts.PendingSecrets != nil {
				opts.PendingSecrets[id] = secrets.PendingSecret{Value: val, Origin: origin}
			}
		}
	} else {
		opts.PlatformChannel = channel
		opts.GatewayURL = gatewayURL
		opts.ProjectRoot = projectRoot
		request, err = CompilePresetRequest(source, platformRoot, preset, opts)
		if err != nil {
			return ProductResult{}, err
		}
	}

	if apiKeySaved {
		for _, reqID := range openAISecretRequirementIDs(source, channel) {
			request.SecretInputs = appendUniqueString(request.SecretInputs, reqID)
		}
		request, err = request.Normalize()
		if err != nil {
			return ProductResult{}, err
		}
	}

	return ProductResult{
		Request:       request,
		Preset:        preset,
		EnteredAPIKey: enteredAPIKey,
		APIKeySaved:   apiKeySaved,
	}, nil
}

// RunInstalledDashboard renders a compact status card and quick-action menu
// for an existing installation when the user runs bare `kb-create`.
func RunInstalledDashboard(in io.Reader, out io.Writer, status InstalledStatus) (string, error) {
	styles := newProductStyles()
	stateText := "Stopped"
	if status.Running && status.Healthy {
		stateText = styles.ok.Render("Running & healthy")
	} else if status.Running {
		stateText = "Running (unhealthy)"
	}
	var lines []string
	lines = append(lines, styles.title.Render("KB Labs"), "")
	if status.Version != "" {
		ver := status.Version
		if status.Channel != "" {
			ver += " (" + status.Channel + ")"
		}
		lines = append(lines, styles.label.Render("Version")+ver)
	}
	lines = append(lines, styles.label.Render("Status")+stateText)
	if status.StudioURL != "" {
		lines = append(lines, styles.label.Render("Studio")+status.StudioURL)
	}
	if status.PlatformRoot != "" {
		lines = append(lines, styles.label.Render("Location")+status.PlatformRoot)
	}
	if err := renderPrompt(out, "\n%s\n\n", styles.card.Render(strings.Join(lines, "\n"))); err != nil {
		return "", err
	}
	options := make([]MenuOption, 0, 7)
	if status.StudioURL != "" && status.Running {
		options = append(options, MenuOption{ID: "open-studio", Label: "Open Studio", Description: status.StudioURL})
	}
	if status.Running {
		options = append(options, MenuOption{ID: "restart", Label: "Restart host", Description: "Restart local KB Labs services"})
	} else {
		options = append(options, MenuOption{ID: "start", Label: "Start host", Description: "Start local KB Labs services"})
	}
	options = append(options,
		MenuOption{ID: "doctor", Label: "Check health", Description: "Run diagnostics (kb-create doctor)"},
		MenuOption{ID: "update", Label: "Update platform", Description: "Install the latest compatible release"},
		MenuOption{ID: "reinstall", Label: "Change setup / preset", Description: "Run guided setup again"},
		MenuOption{ID: "uninstall", Label: "Uninstall platform", Description: "Remove this installation cleanly"},
		MenuOption{ID: "quit", Label: "Quit"},
	)
	return SelectMenu(in, out, "What would you like to do?", options, 0)
}

func emptyFallback(value, fallback string) string {
	if strings.TrimSpace(value) == "" {
		return fallback
	}
	return value
}

func boolIdx(v bool) int {
	if v {
		return 1
	}
	return 0
}

func appendUniqueString(slice []string, item string) []string {
	for _, existing := range slice {
		if existing == item {
			return slice
		}
	}
	return append(slice, item)
}
