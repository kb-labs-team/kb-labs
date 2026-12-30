package audit

import (
	"fmt"
	"html"
	"strings"
)

// Render formats a Report in table, md, or html format.
func Render(report *Report, format string) (string, error) {
	switch format {
	case "", "table":
		return RenderTable(report), nil
	case "md":
		return RenderMarkdown(report), nil
	case "html":
		return RenderHTML(report), nil
	default:
		return "", fmt.Errorf("unsupported audit format %q (valid: table, md, html)", format)
	}
}

// RenderTable renders a human-readable tabular audit summary.
func RenderTable(report *Report) string {
	var b strings.Builder
	status := "OK"
	if !report.OK {
		status = "FAILED"
	}
	fmt.Fprintf(&b, "kb-devkit audit: %s (errors=%d warnings=%d info=%d baselined=%d stale=%d)\n",
		status,
		report.Summary.Errors,
		report.Summary.Warnings,
		report.Summary.Info,
		report.Summary.Baselined,
		report.Summary.StaleBaseline,
	)
	if report.BaselinePath != "" {
		fmt.Fprintf(&b, "baseline: %s\n", report.BaselinePath)
	}
	b.WriteString("\nDETECTOR            STATUS   ERRORS  WARNINGS  INFO  BASELINED\n")
	for _, det := range report.Detectors {
		fmt.Fprintf(&b, "%-19s %-8s %-7d %-9d %-5d %d\n",
			det.ID, det.Status, det.Errors, det.Warnings, det.Info, det.Baselined)
	}

	active := make([]Finding, 0)
	for _, f := range report.Findings {
		if !f.Baselined {
			active = append(active, f)
		}
	}
	if len(active) > 0 {
		b.WriteString("\nFINDINGS\n")
		for _, f := range active {
			loc := f.File
			if f.Line > 0 {
				loc = fmt.Sprintf("%s:%d", f.File, f.Line)
			}
			if loc == "" {
				loc = f.Target
			}
			fmt.Fprintf(&b, "  [%s] %s (%s) %s\n", strings.ToUpper(f.Severity), f.ID, loc, f.Message)
			if f.Fix != "" {
				fmt.Fprintf(&b, "    fix: %s\n", f.Fix)
			}
		}
	}

	if len(report.StaleBaselineEntries) > 0 {
		fmt.Fprintf(&b, "\nSTALE BASELINE ENTRIES (%d)\n", len(report.StaleBaselineEntries))
		for _, fp := range report.StaleBaselineEntries {
			fmt.Fprintf(&b, "  - %s\n", fp)
		}
	}
	return b.String()
}

// RenderMarkdown renders the audit report as GitHub-flavored Markdown.
func RenderMarkdown(report *Report) string {
	var b strings.Builder
	status := "OK"
	if !report.OK {
		status = "FAILED"
	}
	fmt.Fprintf(&b, "# kb-devkit audit: %s\n\n", status)
	fmt.Fprintf(&b, "- Active: %d (errors: %d, warnings: %d, info: %d)\n",
		report.Summary.Total, report.Summary.Errors, report.Summary.Warnings, report.Summary.Info)
	fmt.Fprintf(&b, "- Baselined: %d\n", report.Summary.Baselined)
	fmt.Fprintf(&b, "- Stale baseline entries: %d\n", report.Summary.StaleBaseline)
	if report.BaselinePath != "" {
		fmt.Fprintf(&b, "- Baseline: `%s`\n", report.BaselinePath)
	}
	b.WriteString("\n| Detector | Status | Errors | Warnings | Info | Baselined |\n")
	b.WriteString("| --- | --- | ---: | ---: | ---: | ---: |\n")
	for _, det := range report.Detectors {
		fmt.Fprintf(&b, "| `%s` | %s | %d | %d | %d | %d |\n",
			det.ID, det.Status, det.Errors, det.Warnings, det.Info, det.Baselined)
	}

	active := make([]Finding, 0)
	for _, f := range report.Findings {
		if !f.Baselined {
			active = append(active, f)
		}
	}
	if len(active) > 0 {
		b.WriteString("\n## Active findings\n\n")
		b.WriteString("| Severity | Rule | Detector | Location | Message |\n")
		b.WriteString("| --- | --- | --- | --- | --- |\n")
		for _, f := range active {
			loc := f.File
			if f.Line > 0 {
				loc = fmt.Sprintf("%s:%d", f.File, f.Line)
			}
			if loc == "" {
				loc = f.Target
			}
			msg := strings.ReplaceAll(f.Message, "|", "\\|")
			fmt.Fprintf(&b, "| %s | `%s` | `%s` | `%s` | %s |\n",
				f.Severity, f.ID, f.Detector, loc, msg)
		}
	}
	return b.String()
}

// RenderHTML renders a self-contained escaped HTML report.
func RenderHTML(report *Report) string {
	var b strings.Builder
	status := "OK"
	if !report.OK {
		status = "FAILED"
	}
	b.WriteString("<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n")
	b.WriteString("<title>kb-devkit audit</title>\n")
	b.WriteString("<style>body{font-family:system-ui,sans-serif;margin:2rem;color:#111}table{border-collapse:collapse;width:100%;margin:1rem 0}th,td{border:1px solid #d4d4d8;padding:.45rem .65rem;text-align:left;font-size:.9rem}th{background:#f4f4f5}.error{color:#b91c1c;font-weight:600}.warning{color:#b45309;font-weight:600}.clean,.info{color:#15803d}</style>\n")
	b.WriteString("</head>\n<body>\n")
	fmt.Fprintf(&b, "<h1>kb-devkit audit: %s</h1>\n", html.EscapeString(status))
	fmt.Fprintf(&b, "<p>Active: %d (errors: %d, warnings: %d, info: %d) | Baselined: %d | Stale baseline: %d</p>\n",
		report.Summary.Total, report.Summary.Errors, report.Summary.Warnings, report.Summary.Info,
		report.Summary.Baselined, report.Summary.StaleBaseline)
	b.WriteString("<table><thead><tr><th>Detector</th><th>Status</th><th>Errors</th><th>Warnings</th><th>Info</th><th>Baselined</th></tr></thead><tbody>\n")
	for _, det := range report.Detectors {
		fmt.Fprintf(&b, "<tr><td><code>%s</code></td><td class=\"%s\">%s</td><td>%d</td><td>%d</td><td>%d</td><td>%d</td></tr>\n",
			html.EscapeString(det.ID), html.EscapeString(det.Status), html.EscapeString(det.Status),
			det.Errors, det.Warnings, det.Info, det.Baselined)
	}
	b.WriteString("</tbody></table>\n")

	active := make([]Finding, 0)
	for _, f := range report.Findings {
		if !f.Baselined {
			active = append(active, f)
		}
	}
	if len(active) > 0 {
		b.WriteString("<h2>Active findings</h2>\n<table><thead><tr><th>Severity</th><th>Rule</th><th>Detector</th><th>Location</th><th>Message</th></tr></thead><tbody>\n")
		for _, f := range active {
			loc := f.File
			if f.Line > 0 {
				loc = fmt.Sprintf("%s:%d", f.File, f.Line)
			}
			if loc == "" {
				loc = f.Target
			}
			fmt.Fprintf(&b, "<tr><td class=\"%s\">%s</td><td><code>%s</code></td><td><code>%s</code></td><td><code>%s</code></td><td>%s</td></tr>\n",
				html.EscapeString(f.Severity), html.EscapeString(f.Severity),
				html.EscapeString(f.ID), html.EscapeString(f.Detector),
				html.EscapeString(loc), html.EscapeString(f.Message))
		}
		b.WriteString("</tbody></table>\n")
	}
	b.WriteString("</body>\n</html>\n")
	return b.String()
}
