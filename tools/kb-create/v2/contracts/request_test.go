package contracts

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// case: S-348.1
func TestInstallRequestNormalizesOptionalComponents(t *testing.T) {
	cases := []struct {
		name  string
		input []string
		want  []string
	}{
		{name: "empty selection", input: []string{}, want: []string{}},
		{name: "workflow", input: []string{"workflow"}, want: []string{"workflow"}},
		{name: "mcp", input: []string{"mcp"}, want: []string{"mcp"}},
		{name: "studio", input: []string{"studio"}, want: []string{"studio"}},
		{name: "workflow and mcp", input: []string{"workflow", "mcp"}, want: []string{"mcp", "workflow"}},
		{name: "workflow and studio", input: []string{"workflow", "studio"}, want: []string{"studio", "workflow"}},
		{name: "mcp and studio", input: []string{"mcp", "studio"}, want: []string{"mcp", "studio"}},
		{name: "all selections normalized", input: []string{" studio ", "workflow", "mcp", "workflow"}, want: []string{"mcp", "studio", "workflow"}},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			input := append([]string{}, test.input...)
			request, err := (InstallRequest{PlatformRoot: t.TempDir(), Components: &input}).Normalize()
			if err != nil {
				t.Fatalf("Normalize() error = %v", err)
			}
			if request.Components == nil || !reflect.DeepEqual(*request.Components, test.want) {
				t.Fatalf("normalized components = %#v, want %#v", request.Components, test.want)
			}
		})
	}
}

// case: S-348.1
func TestInstallRequestComponentsJSONRoundTripPreservesOmissionAndEmptySelection(t *testing.T) {
	for _, test := range []struct {
		name string
		in   *([]string)
	}{
		{name: "omitted", in: nil},
		{name: "explicit empty", in: func() *[]string { values := []string{}; return &values }()},
	} {
		t.Run(test.name, func(t *testing.T) {
			encoded, err := json.Marshal(InstallRequest{Schema: RequestSchema, Components: test.in})
			if err != nil {
				t.Fatal(err)
			}
			var fields map[string]json.RawMessage
			if err := json.Unmarshal(encoded, &fields); err != nil {
				t.Fatal(err)
			}
			componentsJSON, included := fields["components"]
			if included != (test.in != nil) {
				t.Fatalf("components included = %t, input nil = %t; JSON = %s", included, test.in == nil, encoded)
			}
			if included && string(componentsJSON) != "[]" {
				t.Fatalf("components JSON = %s, want []", componentsJSON)
			}
			var decoded InstallRequest
			if err := json.Unmarshal(encoded, &decoded); err != nil {
				t.Fatal(err)
			}
			if (decoded.Components == nil) != (test.in == nil) {
				t.Fatalf("round-trip components nil = %t, input nil = %t", decoded.Components == nil, test.in == nil)
			}
			if decoded.Components != nil && len(*decoded.Components) != 0 {
				t.Fatalf("round-trip components = %#v, want explicit empty selection", *decoded.Components)
			}
		})
	}
}

// case: S-348.7
func TestInstallRequestNormalizesOmittedComponentsToEmptyExceptClientProfile(t *testing.T) {
	for _, test := range []struct {
		name    string
		profile string
		wantNil bool
	}{
		{name: "local default has no optional components"},
		{name: "remote client remains distinct", profile: "client", wantNil: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			request, err := (InstallRequest{PlatformRoot: t.TempDir(), ServiceProfile: test.profile}).Normalize()
			if err != nil {
				t.Fatalf("Normalize() error = %v", err)
			}
			if (request.Components == nil) != test.wantNil {
				t.Fatalf("normalized components nil = %t, want %t", request.Components == nil, test.wantNil)
			}
			if request.Components != nil && len(*request.Components) != 0 {
				t.Fatalf("normalized components = %#v, want explicit empty selection", *request.Components)
			}
			encoded, err := json.Marshal(request)
			if err != nil {
				t.Fatal(err)
			}
			var decoded InstallRequest
			if err := json.Unmarshal(encoded, &decoded); err != nil {
				t.Fatal(err)
			}
			if (decoded.Components == nil) != test.wantNil {
				t.Fatalf("normalized round-trip components nil = %t, want %t; JSON = %s", decoded.Components == nil, test.wantNil, encoded)
			}
		})
	}
}

// case: S-348.1
func TestInstallRequestRejectsUnknownOptionalComponent(t *testing.T) {
	input := []string{"workflow-daemon"}
	_, err := (InstallRequest{PlatformRoot: t.TempDir(), Components: &input}).Normalize()
	var validation *RequestValidationError
	if !errors.As(err, &validation) || validation.Field != "components" {
		t.Fatalf("Normalize() error = %T %v, want components RequestValidationError", err, err)
	}
}

// case: S-039.4
func TestInstallRequestNormalizeReportsFieldAndCorrection(t *testing.T) {
	_, err := (InstallRequest{PlatformRoot: ""}).Normalize()
	var validation *RequestValidationError
	if !errors.As(err, &validation) {
		t.Fatalf("Normalize() error = %T %v, want RequestValidationError", err, err)
	}
	if validation.Field != "platformRoot" || validation.Hint == "" || !strings.Contains(validation.Error(), "platformRoot") {
		t.Fatalf("validation error omitted field or correction: %#v", validation)
	}
}

func TestNormalizeMakesRelativeRootsAbsolute(t *testing.T) {
	projectRoot, err := os.MkdirTemp(".", ".relative-project-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(projectRoot)
	relativeProjectRoot, err := filepath.Rel(".", projectRoot)
	if err != nil {
		t.Fatal(err)
	}
	request, err := (InstallRequest{PlatformRoot: "./kb-platform", ProjectRoot: relativeProjectRoot}).Normalize()
	if err != nil {
		t.Fatal(err)
	}
	for _, root := range []string{request.PlatformRoot, request.ProjectRoot} {
		if !filepath.IsAbs(root) {
			t.Fatalf("root is not absolute: %q", root)
		}
	}
}

func TestNormalizeRejectsMarketplaceBaseURLQueries(t *testing.T) {
	for _, source := range []MarketplaceSources{
		{NpmURL: "https://npm.example.test/?token=secret"},
		{RegistryURL: "https://registry.example.test/api?auth=secret", SigningPublicKeyEnv: "REGISTRY_KEY"},
	} {
		_, err := (InstallRequest{PlatformRoot: filepath.Join(t.TempDir(), "platform"), MarketplaceSources: &source}).Normalize()
		if err == nil {
			t.Fatalf("accepted query parameters in Marketplace base URL: %#v", source)
		}
	}
}

func TestNormalizeRejectsGatewayTransportURLOverride(t *testing.T) {
	_, err := (InstallRequest{
		PlatformRoot:         filepath.Join(t.TempDir(), "platform"),
		ServiceTransportURLs: map[string]string{"gateway": "http://127.0.0.1:4999"},
	}).Normalize()
	if err == nil {
		t.Fatal("accepted a Gateway transport URL that can disagree with gatewayUrl topology")
	}
}

func TestInstallRequestNormalizeCanonicalizesRelativeAndSymlinkPlatformRoots(t *testing.T) {
	base, err := os.MkdirTemp(".", ".platform-roots-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(base)
	target := filepath.Join(base, "platform")
	if err := os.Mkdir(target, 0o700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(base, "platform-alias")
	absoluteTarget, err := filepath.Abs(target)
	if err != nil {
		t.Fatal(err)
	}
	absoluteAlias, err := filepath.Abs(alias)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(absoluteTarget, absoluteAlias); err != nil {
		t.Fatal(err)
	}
	canonical, err := filepath.EvalSymlinks(absoluteTarget)
	if err != nil {
		t.Fatal(err)
	}
	for name, root := range map[string]string{"relative": target, "symlink": absoluteAlias} {
		t.Run(name, func(t *testing.T) {
			rootInput := root
			if name == "relative" {
				rootInput, err = filepath.Rel(".", root)
				if err != nil {
					t.Fatal(err)
				}
			}
			request, err := (InstallRequest{PlatformRoot: rootInput}).Normalize()
			if err != nil {
				t.Fatalf("Normalize() error = %v", err)
			}
			if request.PlatformRoot != canonical {
				t.Fatalf("normalized platform root = %q, want canonical install root %q", request.PlatformRoot, canonical)
			}
		})
	}
}

func TestInstallRequestNormalizeDoesNotRequireSelectedProjectToExist(t *testing.T) {
	platformRoot := filepath.Join(t.TempDir(), "platform")
	missingProject := filepath.Join(t.TempDir(), "missing-project")
	request, err := (InstallRequest{PlatformRoot: platformRoot, ProjectRoot: missingProject}).Normalize()
	if err != nil {
		t.Fatalf("Normalize() rejected a canonical but missing project path: %v", err)
	}
	if request.ProjectRoot != missingProject {
		t.Fatalf("normalized project root = %q, want %q", request.ProjectRoot, missingProject)
	}
	if _, err := os.Stat(platformRoot); !os.IsNotExist(err) {
		t.Fatalf("request normalization created platform root: stat error = %v", err)
	}
}

func TestInstallRequestNormalizeAcceptsNpmOnlyMarketplaceMirror(t *testing.T) {
	request, err := (InstallRequest{
		PlatformRoot:       "/tmp/platform",
		MarketplaceSources: &MarketplaceSources{NpmURL: "http://verdaccio:4873"},
	}).Normalize()
	if err != nil {
		t.Fatalf("Normalize() rejected an npm-only Marketplace mirror: %v", err)
	}
	if request.MarketplaceSources == nil || request.MarketplaceSources.NpmURL != "http://verdaccio:4873" {
		t.Fatalf("MarketplaceSources = %#v, want npm mirror retained", request.MarketplaceSources)
	}
}

// case: S-468.4
func TestInstallRequestNormalizeHandlesInlineRegistryPublicKey(t *testing.T) {
	const pubKey = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAc6RfAt8enkIaGnnfnYmzI8NnhEVnFU4lIXnzrT5IpFM=\n-----END PUBLIC KEY-----\n"
	request, err := (InstallRequest{
		PlatformRoot: t.TempDir(),
		MarketplaceSources: &MarketplaceSources{
			RegistryURL:      "https://api.kblabs.ru/api/v1/registry",
			SigningPublicKey: pubKey,
		},
	}).Normalize()
	if err != nil {
		t.Fatalf("Normalize() error = %v", err)
	}
	if request.MarketplaceSources.SigningPublicKeyEnv != InternalMarketplaceRegistryPublicKeyEnv {
		t.Fatalf("SigningPublicKeyEnv = %q, want %q", request.MarketplaceSources.SigningPublicKeyEnv, InternalMarketplaceRegistryPublicKeyEnv)
	}
	if request.MarketplaceSources.SigningPublicKey != pubKey {
		t.Fatalf("SigningPublicKey did not preserve canonical LF+newline PEM: %q", request.MarketplaceSources.SigningPublicKey)
	}
	// Inline SigningPublicKey and user-selected SigningPublicKeyEnv are mutually exclusive.
	if _, err := (InstallRequest{
		PlatformRoot: t.TempDir(),
		MarketplaceSources: &MarketplaceSources{
			RegistryURL:         "https://api.kblabs.ru/api/v1/registry",
			SigningPublicKey:    pubKey,
			SigningPublicKeyEnv: "USER_KEY_ENV",
		},
	}).Normalize(); err == nil {
		t.Fatal("expected Normalize() to reject inline signingPublicKey + user signingPublicKeyEnv")
	}
	// Reserved internal env var cannot be selected by users directly or as token env.
	for _, src := range []MarketplaceSources{
		{RegistryURL: "https://api.kblabs.ru/api/v1/registry", SigningPublicKeyEnv: InternalMarketplaceRegistryPublicKeyEnv},
		{RegistryURL: "https://api.kblabs.ru/api/v1/registry", SigningPublicKeyEnv: "USER_KEY", RegistryTokenEnv: InternalMarketplaceRegistryPublicKeyEnv},
		{RegistryURL: "https://api.kblabs.ru/api/v1/registry", SigningPublicKeyEnv: "KB_HOME"},
		{RegistryURL: "https://api.kblabs.ru/api/v1/registry", SigningPublicKeyEnv: "USER_KEY", RegistryTokenEnv: "PATH"},
	} {
		if _, err := (InstallRequest{PlatformRoot: t.TempDir(), MarketplaceSources: &src}).Normalize(); err == nil {
			t.Fatalf("expected Normalize() to reject reserved env var in %#v", src)
		}
	}
	// Invalid inline keys (private key, arbitrary string, cert, non-PEM) must fail before planning.
	for _, bad := range []string{
		"-----BEGIN " + "PRIVATE KEY-----\nabc\n-----END " + "PRIVATE KEY-----\n",
		"not-a-pem",
		"-----BEGIN CERTIFICATE-----\nMCowBQYDK2VwAyEAc6RfAt8enkIaGnnfnYmzI8NnhEVnFU4lIXnzrT5IpFM=\n-----END CERTIFICATE-----\n",
		"-----BEGIN PUBLIC KEY-----\n\nMCowBQYDK2VwAyEAc6RfAt8enkIaGnnfnYmzI8NnhEVnFU4lIXnzrT5IpFM=\n-----END PUBLIC KEY-----\n",
		"-----BEGIN PUBLIC KEY-----\rMCowBQYDK2VwAyEAc6RfAt8enkIaGnnfnYmzI8NnhEVnFU4lIXnzrT5IpFM=\n-----END PUBLIC KEY-----\n",
		pubKey + pubKey,
	} {
		if _, err := (InstallRequest{
			PlatformRoot: t.TempDir(),
			MarketplaceSources: &MarketplaceSources{
				RegistryURL:      "https://api.kblabs.ru/api/v1/registry",
				SigningPublicKey: bad,
			},
		}).Normalize(); err == nil {
			t.Fatalf("expected Normalize() to reject invalid signingPublicKey %q", bad)
		}
	}
}

func TestEd25519PEMCanonicalizationAndHistoricalFingerprints(t *testing.T) {
	const goldenLF = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAc6RfAt8enkIaGnnfnYmzI8NnhEVnFU4lIXnzrT5IpFM=\n-----END PUBLIC KEY-----\n"
	const goldenFP = "sha256-218d6e5fdae4ff8ee9fb949cf7df7dcdf420f1c72d41e753953ac39d2296c33e"
	goldenCRLF := strings.ReplaceAll(goldenLF, "\n", "\r\n")
	goldenNoNL := strings.TrimSuffix(goldenLF, "\n")

	for name, input := range map[string]string{
		"canonical LF": goldenLF,
		"CRLF":         goldenCRLF,
		"no trailing":  goldenNoNL,
		"CRLF no NL":   strings.TrimSuffix(goldenCRLF, "\r\n"),
	} {
		t.Run(name, func(t *testing.T) {
			canonical, err := CanonicalizeEd25519PublicKeyPEM(input)
			if err != nil {
				t.Fatalf("CanonicalizeEd25519PublicKeyPEM(%s): %v", name, err)
			}
			if canonical != goldenLF || len(canonical) != 113 {
				t.Fatalf("canonical = %q (len=%d), want 113-byte golden LF", canonical, len(canonical))
			}
			if fp := Ed25519KeyFingerprint(canonical); fp != goldenFP {
				t.Fatalf("fingerprint = %q, want %q", fp, goldenFP)
			}
		})
	}
	historical := Ed25519HistoricalFingerprints(goldenLF)
	for i, fp := range historical {
		gotFP, matched, err := Ed25519FingerprintMatches(goldenCRLF, fp)
		if err != nil || !matched || gotFP != goldenFP {
			t.Fatalf("historical[%d] (%q) match failed: fp=%q matched=%t err=%v", i, fp, gotFP, matched, err)
		}
	}
	if _, matched, err := Ed25519FingerprintMatches(goldenLF, "sha256-"+strings.Repeat("0", 64)); err != nil || matched {
		t.Fatalf("wrong fingerprint matched: matched=%t err=%v", matched, err)
	}
	for _, bad := range []string{
		"",
		"hello\x00world",
		"non-ascii-\xc3\xa9",
		"-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAc6RfAt8enkIaGnnfnYmzI8NnhEVnFU4lIXnzrT5IpFM=\n\n-----END PUBLIC KEY-----\n",
		"-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAc6RfAt8enkIaGnnfnYmzI8NnhEVnFU4lIXnzrT5IpFN=\n-----END PUBLIC KEY-----\n",
	} {
		if _, err := CanonicalizeEd25519PublicKeyPEM(bad); err == nil {
			t.Fatalf("expected CanonicalizeEd25519PublicKeyPEM to reject %q", bad)
		}
	}
}

func TestCanonicalizeMarketplaceSourceURLAndRedaction(t *testing.T) {
	for _, bad := range []string{
		"https://api.kblabs.ru/registry%2fprivate",
		"https://api.kblabs.ru/registry%2Fprivate",
		"https://api.kblabs.ru/registry%5cprivate",
		"https://api.kblabs.ru/registry/%2e%2e/other",
		"https://user:pass@api.kblabs.ru/api",
		"https://api.kblabs.ru/api?token=secret",
		"https://api.kblabs.ru/api#frag",
		"https://api.kblabs.ru/a\\b",
	} {
		if _, err := CanonicalizeMarketplaceSourceURL(bad); err == nil {
			t.Fatalf("expected CanonicalizeMarketplaceSourceURL to reject %q", bad)
		}
	}
	a, err := CanonicalizeMarketplaceSourceURL("https://api.kblabs.ru/a%20b/")
	if err != nil {
		t.Fatal(err)
	}
	if a != "https://api.kblabs.ru:443/a%20b" {
		t.Fatalf("expected EscapedPath to stay percent-encoded, got %q", a)
	}
	privA, err := CanonicalizeMarketplaceSourceURL("https://api.kblabs.ru/registry/private")
	if err != nil {
		t.Fatal(err)
	}
	privB, err := CanonicalizeMarketplaceSourceURL("https://api.kblabs.ru/registry/private-other")
	if err != nil {
		t.Fatal(err)
	}
	if privA == privB {
		t.Fatalf("distinct base paths merged: %q == %q", privA, privB)
	}
	redacted := RedactSourceURLForDiagnostic("https://user:pass@api.kblabs.ru/api/kbrt_SUPERSECRET/token=abc123?auth=xyz#frag")
	for _, forbidden := range []string{"user", "pass", "SUPERSECRET", "abc123", "xyz", "frag"} {
		if strings.Contains(redacted, forbidden) {
			t.Fatalf("redacted URL %q leaked %q", redacted, forbidden)
		}
	}
}

// case: S-187.7
func TestValidateProjectSelectionRejectsMissingProjectBeforePlatformMutation(t *testing.T) {
	platformRoot := filepath.Join(t.TempDir(), "platform")
	missingProject := filepath.Join(t.TempDir(), "missing-project")
	_, err := ValidateProjectSelection(missingProject)
	var validation *RequestValidationError
	if !errors.As(err, &validation) {
		t.Fatalf("Normalize() error = %T %v, want RequestValidationError", err, err)
	}
	commands, parseErr := ParseShellCommands(strings.TrimSuffix(strings.TrimPrefix(validation.Hint, "Create it with `"), "` or pass an existing project directory, then retry."))
	want := []string{"mkdir", "-p", missingProject}
	if validation.Field != "projectRoot" || parseErr != nil || len(commands) != 1 || !reflect.DeepEqual(commands[0], want) {
		t.Fatalf("validation error = %#v, want actionable projectRoot input error", validation)
	}
	if _, err := os.Stat(platformRoot); !os.IsNotExist(err) {
		t.Fatalf("request validation created platform root: stat error = %v", err)
	}
}

// case: S-187.10
func TestValidateProjectSelectionPreservesAbsoluteLexicalSymlinkSpelling(t *testing.T) {
	target := t.TempDir()
	alias := filepath.Join(t.TempDir(), "project-alias")
	if err := os.Symlink(target, alias); err != nil {
		t.Fatal(err)
	}
	selected, err := ValidateProjectSelection(alias)
	if err != nil {
		t.Fatal(err)
	}
	if selected != filepath.Clean(alias) {
		t.Fatalf("selected path = %q, want lexical absolute spelling %q", selected, filepath.Clean(alias))
	}
}

func TestInstallRequestNormalizeDefaultsToSafeCIContract(t *testing.T) {
	request, err := (InstallRequest{PlatformRoot: t.TempDir()}).Normalize()
	if err != nil {
		t.Fatalf("Normalize() error = %v", err)
	}
	if request.Schema != RequestSchema || request.Platform.Channel != ChannelStable || request.Policy != PolicyStrict || request.Source != SourceRegistry {
		t.Fatalf("unexpected defaults: %#v", request)
	}
}

func TestInstallRequestRejectsAmbiguousOrDuplicatePins(t *testing.T) {
	_, err := (InstallRequest{
		PlatformRoot: t.TempDir(),
		Platform:     VersionSelector{Version: "2.1.0", Channel: ChannelCanary},
	}).Normalize()
	if err == nil {
		t.Fatal("expected platform version/channel conflict")
	}

	_, err = (InstallRequest{
		PlatformRoot: t.TempDir(),
		Plugins:      []ComponentRequest{{ID: "review"}, {ID: "review"}},
	}).Normalize()
	if err == nil {
		t.Fatal("expected duplicate plugin error")
	}
}

func TestInstallRequestRejectsRemovedUpgradeSafePolicy(t *testing.T) {
	_, err := (InstallRequest{PlatformRoot: t.TempDir(), Policy: CompatibilityPolicy("upgrade-safe")}).Normalize()
	if err == nil {
		t.Fatal("upgrade-safe must not be accepted as an alias")
	}
}

func TestInstallRequestNormalizesAndValidatesGatewayURL(t *testing.T) {
	request, err := (InstallRequest{PlatformRoot: t.TempDir(), GatewayURL: "http://127.0.0.1:4100/"}).Normalize()
	if err != nil {
		t.Fatal(err)
	}
	if request.GatewayURL != "http://127.0.0.1:4100" {
		t.Fatalf("GatewayURL = %q", request.GatewayURL)
	}
	for _, address := range []string{"https://127.0.0.1:4100", "http://example.com:4100", "http://127.0.0.1", "http://127.0.0.1:4100/path"} {
		if _, err := (InstallRequest{PlatformRoot: t.TempDir(), GatewayURL: address}).Normalize(); err == nil {
			t.Fatalf("Normalize accepted invalid GatewayURL %q", address)
		}
	}
}

func TestInstallRequestSortsComponentsAndRedactsSecretValues(t *testing.T) {
	request, err := (InstallRequest{
		PlatformRoot: t.TempDir(),
		Plugins:      []ComponentRequest{{ID: "workflow"}, {ID: "commit"}},
		SecretInputs: []string{"adapter.llm.apiKey", "adapter.llm.apiKey"},
		Values:       map[string]string{"adapter.llm.apiKey": "must-not-be-here"},
	}).Normalize()
	if err != nil {
		t.Fatalf("Normalize() error = %v", err)
	}
	if request.Plugins[0].ID != "commit" || len(request.SecretInputs) != 1 {
		t.Fatalf("request was not normalized: %#v", request)
	}
	if _, leaked := request.Values[request.SecretInputs[0]]; leaked {
		t.Fatal("secret input leaked into non-secret Values")
	}
}
