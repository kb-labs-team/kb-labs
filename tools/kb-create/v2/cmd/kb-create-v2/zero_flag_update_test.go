package v2cli

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/clikit/toolchain"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/marketplace"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/render"
	"github.com/kb-labs/create/v2/versionroot"
)

const testPublicKeyPEM = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAc6RfAt8enkIaGnnfnYmzI8NnhEVnFU4lIXnzrT5IpFM=\n-----END PUBLIC KEY-----\n"

func buildDualChannelCatalog(t *testing.T, stableNpmURL, canaryNpmURL string) (catalog.Catalog, []byte) {
	t.Helper()
	makeBundle := func(version, npmURL string) catalog.PlatformBundle {
		sources, err := json.Marshal([]map[string]any{
			{
				"kind":             "registry",
				"url":              "https://api.kblabs.ru/api/v1/registry",
				"signingPublicKey": testPublicKeyPEM,
			},
			{
				"kind": "npm",
				"url":  npmURL,
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		return catalog.PlatformBundle{
			ID:      "platform",
			Version: version,
			Package: "@kb-labs/core-runtime",
			Tarball: npmURL + "/@kb-labs/core-runtime/-/core-runtime-" + version + ".tgz",
			SHA256:  strings.Repeat("a", 64),
			Host:    &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4100/health"},
			Profiles: map[string]contracts.ServiceGraph{
				"default": {
					PlatformVersion: version,
					Profile:         "default",
					Services: []contracts.Service{
						{ID: "gateway", Command: "gateway", Port: 4100, Required: true},
						{ID: "workflow", Command: "workflow", Required: true},
						{ID: "mcp-daemon", Command: "mcp-daemon", Required: true},
						{ID: "studio", Command: "studio", Required: true},
					},
				},
			},
			ServiceSelection: &catalog.ServiceSelectionMetadata{
				BaselineServices: []string{"gateway"},
				OptionalComponents: map[string][]string{
					"workflow": {"workflow"},
					"mcp":      {"mcp-daemon"},
					"studio":   {"studio"},
				},
			},
			Config: []catalog.ConfigRequirement{
				{
					ID:      "platform.adapterOptions",
					Path:    "/platform/adapterOptions",
					Default: `{"serviceTransport":{"services":{"gateway":{"url":"http://127.0.0.1:4100"}}}}`,
				},
				{
					ID:      "marketplace.sources",
					Path:    "/marketplace/sources",
					Default: string(sources),
				},
			},
		}
	}
	source := catalog.Catalog{
		Schema: catalog.Schema,
		Channels: map[contracts.Channel]string{
			contracts.ChannelStable: "2.0.0",
			contracts.ChannelCanary: "2.1.0-canary.1",
		},
		Platforms: []catalog.PlatformBundle{
			makeBundle("2.0.0", stableNpmURL),
			makeBundle("2.1.0-canary.1", canaryNpmURL),
		},
		SDKs: []catalog.Component{
			{ID: "sdk", Package: "@kb-labs/sdk", Version: "2.0.0", Tarball: stableNpmURL + "/@kb-labs/sdk/-/sdk-2.0.0.tgz", SHA256: strings.Repeat("d", 64)},
			{ID: "sdk", Package: "@kb-labs/sdk", Version: "2.1.0-canary.1", Tarball: canaryNpmURL + "/@kb-labs/sdk/-/sdk-2.1.0-canary.1.tgz", SHA256: strings.Repeat("e", 64)},
		},
		Compatibility: &catalog.CompatibilityMatrix{
			Schema: catalog.CompatibilitySchema,
			Labels: []catalog.CompatibilityLabel{
				{ID: "platform@2.0.0", Kind: "platform", ArtifactID: "platform", Version: "2.0.0", Requires: []catalog.CompatibilityRelation{{Label: "sdk@2.0.0", Constraint: "2.0.0"}}, Status: "prepared", ValidatedBy: []string{"test"}},
				{ID: "sdk@2.0.0", Kind: "sdk", ArtifactID: "sdk", Version: "2.0.0", Status: "prepared", ValidatedBy: []string{"test"}},
				{ID: "platform@2.1.0-canary.1", Kind: "platform", ArtifactID: "platform", Version: "2.1.0-canary.1", Requires: []catalog.CompatibilityRelation{{Label: "sdk@2.1.0-canary.1", Constraint: "2.1.0-canary.1"}}, Status: "prepared", ValidatedBy: []string{"test"}},
				{ID: "sdk@2.1.0-canary.1", Kind: "sdk", ArtifactID: "sdk", Version: "2.1.0-canary.1", Status: "prepared", ValidatedBy: []string{"test"}},
			},
		},
		Provenance: []catalog.ArtifactProvenance{
			{Package: "@kb-labs/core-runtime", Version: "2.0.0", ArtifactProvenance: contracts.ArtifactProvenance{SourceRevision: "rev1", Integrity: "sha512-x", DistSHA256: strings.Repeat("b", 64), ContentScope: contracts.ProvenanceScopeDist}},
			{Package: "@kb-labs/core-runtime", Version: "2.1.0-canary.1", ArtifactProvenance: contracts.ArtifactProvenance{SourceRevision: "rev2", Integrity: "sha512-y", DistSHA256: strings.Repeat("c", 64), ContentScope: contracts.ProvenanceScopeDist}},
			{Package: "@kb-labs/sdk", Version: "2.0.0", ArtifactProvenance: contracts.ArtifactProvenance{SourceRevision: "rev1", Integrity: "sha512-s1", DistSHA256: strings.Repeat("1", 64), ContentScope: contracts.ProvenanceScopeDist}},
			{Package: "@kb-labs/sdk", Version: "2.1.0-canary.1", ArtifactProvenance: contracts.ArtifactProvenance{SourceRevision: "rev2", Integrity: "sha512-s2", DistSHA256: strings.Repeat("2", 64), ContentScope: contracts.ProvenanceScopeDist}},
		},
	}
	sealed, err := catalog.Seal(source)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(sealed)
	if err != nil {
		t.Fatal(err)
	}
	return sealed, encoded
}

// case: S-468.1
func TestZeroFlagUpdateIgnoresAmbientNpmRegistryAndHonorsKBCreateRegistry(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, "xdg"))
	_, indexBytes := buildDualChannelCatalog(t, DefaultPackageRegistry, CanaryPackageRegistry)
	indexPath := filepath.Join(home, "release-index.json")
	writeSignedTestIndex(t, indexPath, indexBytes)

	root := filepath.Join(home, "platform")
	writeVersionedReceipt(t, root, contracts.InstallReceipt{
		ID: "stable-install",
		Plan: contracts.ResolvedInstallPlan{
			Schema:          contracts.ResolvedPlanSchema,
			PlatformChannel: string(contracts.ChannelStable),
			Registry:        DefaultPackageRegistry,
			Request: contracts.InstallRequest{
				Schema:         contracts.RequestSchema,
				PlatformRoot:   root,
				Platform:       contracts.VersionSelector{Channel: contracts.ChannelStable},
				ServiceProfile: "default",
			},
		},
	})

	// Ambient npm_config_registry and NPM_CONFIG_REGISTRY must NOT hijack kb-create update.
	t.Setenv("npm_config_registry", "https://ambient-lower.invalid")
	t.Setenv("NPM_CONFIG_REGISTRY", "https://ambient-upper.invalid")
	t.Setenv(CreateRegistryEnv, "")

	resolved, failure := resolvePlan(planInput{
		Operation: "update",
		Index:     indexPath,
		Direct:    directRequest{PlatformRoot: root, PlatformChannel: string(contracts.ChannelCanary)},
	})
	if failure != nil {
		t.Fatalf("resolve update to canary: %+v (%v)", failure, failure.Cause)
	}
	if resolved.Plan.Registry != CanaryPackageRegistry {
		t.Fatalf("Registry = %q, want canary bundle default %q (ambient env must be ignored)", resolved.Plan.Registry, CanaryPackageRegistry)
	}
	if resolved.Plan.RegistryIsExplicit || resolved.Plan.RegistryOverride != "" {
		t.Fatalf("derived channel registry marked explicit: override=%q explicit=%t", resolved.Plan.RegistryOverride, resolved.Plan.RegistryIsExplicit)
	}

	// Explicit KB_CREATE_REGISTRY must win over bundle default and ambient npm_config_registry.
	const explicitEnvRegistry = "https://mirror.corp.example.test"
	t.Setenv(CreateRegistryEnv, explicitEnvRegistry)
	resolved, failure = resolvePlan(planInput{
		Operation: "update",
		Index:     indexPath,
		Direct:    directRequest{PlatformRoot: root, PlatformChannel: string(contracts.ChannelCanary)},
	})
	if failure != nil {
		t.Fatalf("resolve update with KB_CREATE_REGISTRY: %+v (%v)", failure, failure.Cause)
	}
	if resolved.Plan.Registry != explicitEnvRegistry || resolved.Plan.RegistryOverride != explicitEnvRegistry || !resolved.Plan.RegistryIsExplicit {
		t.Fatalf("KB_CREATE_REGISTRY plan = registry:%q override:%q explicit:%t", resolved.Plan.Registry, resolved.Plan.RegistryOverride, resolved.Plan.RegistryIsExplicit)
	}

	// Explicit --registry flag must win over KB_CREATE_REGISTRY.
	const flagRegistry = "https://flag-override.example.test"
	resolved, failure = resolvePlan(planInput{
		Operation: "update",
		Index:     indexPath,
		Direct:    directRequest{PlatformRoot: root, PlatformChannel: string(contracts.ChannelCanary), Registry: flagRegistry},
	})
	if failure != nil {
		t.Fatalf("resolve update with --registry: %+v (%v)", failure, failure.Cause)
	}
	if resolved.Plan.Registry != flagRegistry || resolved.Plan.RegistryOverride != flagRegistry || !resolved.Plan.RegistryIsExplicit {
		t.Fatalf("--registry plan = registry:%q override:%q explicit:%t", resolved.Plan.Registry, resolved.Plan.RegistryOverride, resolved.Plan.RegistryIsExplicit)
	}
}

// case: S-468.3
func TestZeroFlagUpdateSwitchesRegistryAcrossStableCanaryStableAndPreservesCustomMirror(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, "xdg"))
	t.Setenv("npm_config_registry", "")
	t.Setenv("NPM_CONFIG_REGISTRY", "")
	t.Setenv(CreateRegistryEnv, "")

	_, indexBytes := buildDualChannelCatalog(t, DefaultPackageRegistry, CanaryPackageRegistry)
	indexPath := filepath.Join(home, "release-index.json")
	writeSignedTestIndex(t, indexPath, indexBytes)

	// Legacy stable receipt (no RegistryOverride / RegistryIsExplicit) switches stable -> canary -> stable.
	root := filepath.Join(home, "channel-platform")
	writeVersionedReceipt(t, root, contracts.InstallReceipt{
		ID: "legacy-stable",
		Plan: contracts.ResolvedInstallPlan{
			Schema:            contracts.ResolvedPlanSchema,
			PlatformChannel:   string(contracts.ChannelStable),
			Registry:          DefaultPackageRegistry,
			MarketplaceNpmURL: DefaultPackageRegistry,
			Request: contracts.InstallRequest{
				Schema:         contracts.RequestSchema,
				PlatformRoot:   root,
				Platform:       contracts.VersionSelector{Channel: contracts.ChannelStable},
				ServiceProfile: "default",
			},
		},
	})
	// Simulate user-layer state/kb.config.jsonc with channel-managed npm default.
	if err := os.MkdirAll(filepath.Join(root, "state"), 0o700); err != nil {
		t.Fatal(err)
	}
	stateConfig := `{
  // User registry config with comment
  "marketplace": {
    "sources": [
      {
        "kind": "registry",
        "url": "https://api.kblabs.ru/api/v1/registry",
        "signingPublicKey": ` + string(mustJSON(t, testPublicKeyPEM)) + `,
      },
      { "kind": "npm", "url": "https://registry.npmjs.org" },
    ],
  },
}
`
	if err := os.WriteFile(filepath.Join(root, "state", "kb.config.jsonc"), []byte(stateConfig), 0o600); err != nil {
		t.Fatal(err)
	}

	toCanary, failure := resolvePlan(planInput{
		Operation: "update",
		Index:     indexPath,
		Direct:    directRequest{PlatformRoot: root, PlatformChannel: string(contracts.ChannelCanary)},
	})
	if failure != nil {
		t.Fatalf("stable -> canary: %+v (%v)", failure, failure.Cause)
	}
	if toCanary.Plan.Registry != CanaryPackageRegistry || toCanary.Plan.MarketplaceNpmURL != CanaryPackageRegistry {
		t.Fatalf("stable -> canary registry=%q marketplaceNpm=%q, want %q", toCanary.Plan.Registry, toCanary.Plan.MarketplaceNpmURL, CanaryPackageRegistry)
	}
	if toCanary.Plan.RegistryIsExplicit || toCanary.Plan.RegistryOverride != "" {
		t.Fatalf("canary derived registry must not be marked explicit: %+v", toCanary.Plan)
	}

	// Persist canary receipt and switch back canary -> stable with zero registry flags.
	activeRoot, err := activePlatformRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	existing, err := receipt.Read(activeRoot)
	if err != nil {
		t.Fatal(err)
	}
	existing.ID = "canary-active"
	existing.Plan = toCanary.Plan
	if err := receipt.Write(activeRoot, existing); err != nil {
		t.Fatal(err)
	}
	toStable, failure := resolvePlan(planInput{
		Operation: "update",
		Index:     indexPath,
		Direct:    directRequest{PlatformRoot: root, PlatformChannel: string(contracts.ChannelStable)},
	})
	if failure != nil {
		t.Fatalf("canary -> stable: %+v (%v)", failure, failure.Cause)
	}
	if toStable.Plan.Registry != DefaultPackageRegistry || toStable.Plan.MarketplaceNpmURL != DefaultPackageRegistry {
		t.Fatalf("canary -> stable registry=%q marketplaceNpm=%q, want %q", toStable.Plan.Registry, toStable.Plan.MarketplaceNpmURL, DefaultPackageRegistry)
	}

	// Legacy enterprise mirror receipt MUST be treated as a preserved override.
	const enterpriseMirror = "https://npm.enterprise.internal"
	enterpriseRoot := filepath.Join(home, "enterprise-platform")
	writeVersionedReceipt(t, enterpriseRoot, contracts.InstallReceipt{
		ID: "legacy-enterprise",
		Plan: contracts.ResolvedInstallPlan{
			Schema:          contracts.ResolvedPlanSchema,
			PlatformChannel: string(contracts.ChannelStable),
			Registry:        enterpriseMirror,
			Request: contracts.InstallRequest{
				Schema:         contracts.RequestSchema,
				PlatformRoot:   enterpriseRoot,
				Platform:       contracts.VersionSelector{Channel: contracts.ChannelStable},
				ServiceProfile: "default",
			},
		},
	})
	preserved, failure := resolvePlan(planInput{
		Operation: "update",
		Index:     indexPath,
		Direct:    directRequest{PlatformRoot: enterpriseRoot, PlatformChannel: string(contracts.ChannelCanary)},
	})
	if failure != nil {
		t.Fatalf("legacy enterprise mirror update: %+v (%v)", failure, failure.Cause)
	}
	if preserved.Plan.Registry != enterpriseMirror || preserved.Plan.RegistryOverride != enterpriseMirror || !preserved.Plan.RegistryIsExplicit {
		t.Fatalf("enterprise mirror not preserved: registry=%q override=%q explicit=%t", preserved.Plan.Registry, preserved.Plan.RegistryOverride, preserved.Plan.RegistryIsExplicit)
	}
}

// case: S-468.4
func TestZeroFlagUpdatePreservesStateConfigRegistryAndPublicKeyWithoutLeakingAuthToken(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, "xdg"))
	t.Setenv("npm_config_registry", "")
	t.Setenv("NPM_CONFIG_REGISTRY", "")
	t.Setenv(CreateRegistryEnv, "")

	_, indexBytes := buildDualChannelCatalog(t, DefaultPackageRegistry, CanaryPackageRegistry)
	indexPath := filepath.Join(home, "release-index.json")
	writeSignedTestIndex(t, indexPath, indexBytes)

	root := filepath.Join(home, "platform")
	writeVersionedReceipt(t, root, contracts.InstallReceipt{
		ID: "active-stable",
		Plan: contracts.ResolvedInstallPlan{
			Schema:          contracts.ResolvedPlanSchema,
			PlatformChannel: string(contracts.ChannelStable),
			Registry:        DefaultPackageRegistry,
			Request: contracts.InstallRequest{
				Schema:         contracts.RequestSchema,
				PlatformRoot:   root,
				Platform:       contracts.VersionSelector{Channel: contracts.ChannelStable},
				ServiceProfile: "default",
			},
		},
	})
	// Place a decoy generated layer that must NEVER be read as user config.
	if err := os.MkdirAll(filepath.Join(root, "generated"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "generated", "kb.config.jsonc"), []byte(`{"marketplace":{"sources":[{"kind":"registry","url":"https://shadow.invalid"}]}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	secretToken := "kb_tok_" + "MUST_NEVER_LEAK_12345"
	if err := os.MkdirAll(filepath.Join(root, "state"), 0o700); err != nil {
		t.Fatal(err)
	}
	stateConfig := `{
  /* block comment */
  "marketplace": {
    "sources": [
      {
        "kind": "registry",
        "url": "https://api.kblabs.ru/api/v1/registry",
        "signingPublicKey": ` + string(mustJSON(t, testPublicKeyPEM)) + `,
        "authToken": "` + secretToken + `"
      }
    ]
  }
}
`
	if err := os.WriteFile(filepath.Join(root, "state", "kb.config.jsonc"), []byte(stateConfig), 0o600); err != nil {
		t.Fatal(err)
	}

	resolved, failure := resolvePlan(planInput{
		Operation: "update",
		Index:     indexPath,
		Direct:    directRequest{PlatformRoot: root, PlatformChannel: string(contracts.ChannelCanary)},
	})
	if failure != nil {
		t.Fatalf("resolve update: %+v (%v)", failure, failure.Cause)
	}
	sources := resolved.Plan.Request.MarketplaceSources
	if sources == nil {
		t.Fatal("expected state/kb.config.jsonc Registry source to be preserved")
	}
	if sources.RegistryURL != "https://api.kblabs.ru/api/v1/registry" {
		t.Fatalf("RegistryURL = %q", sources.RegistryURL)
	}
	if sources.SigningPublicKey != testPublicKeyPEM {
		t.Fatalf("SigningPublicKey mismatch (trailing newline check): %q", sources.SigningPublicKey)
	}
	if sources.SigningPublicKeyEnv != contracts.InternalMarketplaceRegistryPublicKeyEnv {
		t.Fatalf("SigningPublicKeyEnv = %q, want %q", sources.SigningPublicKeyEnv, contracts.InternalMarketplaceRegistryPublicKeyEnv)
	}
	if sources.RegistryTokenEnv != "" {
		t.Fatalf("RegistryTokenEnv must be empty, got %q", sources.RegistryTokenEnv)
	}
	planJSON, err := json.Marshal(resolved.Plan)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(planJSON), secretToken) {
		t.Fatal("authToken leaked into resolved plan JSON")
	}

	// Verify MachineBootstrapper forwards the inline public key into Invocation.Env.
	layout, err := versionroot.New(root)
	if err != nil {
		t.Fatal(err)
	}
	stage, err := layout.Stage()
	if err != nil {
		t.Fatal(err)
	}
	entrypoint := filepath.Join(stage, "node_modules", "@kb-labs", "marketplace-app", "dist", "bin.js")
	if err := os.MkdirAll(filepath.Dir(entrypoint), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(entrypoint, []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}
	fakeNode := filepath.Join(home, "node")
	fakePnpm := filepath.Join(home, "pnpm.cjs")
	for _, p := range []string{fakeNode, fakePnpm} {
		if err := os.WriteFile(p, []byte(""), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	var capturedEnv []string
	_, _ = (marketplace.MachineBootstrapper{
		NodePath:           fakeNode,
		PnpmScript:         fakePnpm,
		MutationLock:       marketplace.MutationLockToken{Path: filepath.Join(root, "lock"), Token: "tok"},
		MarketplaceSources: sources,
		Runner: func(_ context.Context, inv toolchain.Invocation) (toolchain.Result, error) {
			capturedEnv = append([]string(nil), inv.Env...)
			return toolchain.Result{Stdout: `{"ok":false,"error":{"code":"STOP","message":"captured"}}`}, nil
		},
	}).Bootstrap(context.Background(), stage, []contracts.MarketplacePackagePin{{ID: "a", Package: "@kb-labs/a", Version: "1.0.0", SHA256: strings.Repeat("a", 64)}}, nil, nil, nil)

	wantEnv := contracts.InternalMarketplaceRegistryPublicKeyEnv + "=" + testPublicKeyPEM
	foundKey := false
	for _, entry := range capturedEnv {
		if strings.Contains(entry, secretToken) {
			t.Fatal("authToken leaked into Marketplace bootstrap environment")
		}
		if entry == wantEnv {
			foundKey = true
		}
	}
	if !foundKey {
		t.Fatalf("expected %s in Marketplace bootstrap env, got %v", contracts.InternalMarketplaceRegistryPublicKeyEnv, capturedEnv)
	}
}

// case: S-468.5
func TestMarketplaceRegistryIdentityUsesPathSegmentBoundaries(t *testing.T) {
	if !sameMarketplaceRegistryIdentity("https://api.kblabs.ru/registry/private", "https://API.KBLABS.RU:443/registry/private/") {
		t.Fatal("expected canonical scheme/host/port/basePath match")
	}
	for _, pair := range [][2]string{
		{"https://api.kblabs.ru/registry/private", "https://api.kblabs.ru/registry/private-other"},
		{"https://api.kblabs.ru/registry/private", "https://api.kblabs.ru/registry/private/sub"},
		{"https://api.kblabs.ru:443/api", "https://api.kblabs.ru:444/api"},
		{"http://api.kblabs.ru/api", "https://api.kblabs.ru/api"},
	} {
		if sameMarketplaceRegistryIdentity(pair[0], pair[1]) {
			t.Fatalf("expected mismatch for %q vs %q", pair[0], pair[1])
		}
	}

	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, "xdg"))
	_, indexBytes := buildDualChannelCatalog(t, DefaultPackageRegistry, CanaryPackageRegistry)
	indexPath := filepath.Join(home, "release-index.json")
	writeSignedTestIndex(t, indexPath, indexBytes)

	root := filepath.Join(home, "platform")
	writeVersionedReceipt(t, root, contracts.InstallReceipt{
		ID: "private-registry",
		Plan: contracts.ResolvedInstallPlan{
			Schema:          contracts.ResolvedPlanSchema,
			PlatformChannel: string(contracts.ChannelStable),
			Registry:        DefaultPackageRegistry,
			Request: contracts.InstallRequest{
				Schema:         contracts.RequestSchema,
				PlatformRoot:   root,
				Platform:       contracts.VersionSelector{Channel: contracts.ChannelStable},
				ServiceProfile: "default",
				MarketplaceSources: &contracts.MarketplaceSources{
					RegistryURL:         "https://api.kblabs.ru/registry/private",
					SigningPublicKeyEnv: "PRIVATE_KEY_ENV",
					RegistryTokenEnv:    "PRIVATE_TOKEN_ENV",
				},
			},
		},
	})

	// Cross-path override MUST NOT inherit credentials or signing key and must fail closed without a new key.
	_, failure := resolvePlan(planInput{
		Operation: "update",
		Index:     indexPath,
		Direct: directRequest{
			PlatformRoot:           root,
			PlatformChannel:        string(contracts.ChannelCanary),
			MarketplaceRegistryURL: "https://api.kblabs.ru/registry/private-other",
		},
	})
	if failure == nil {
		t.Fatal("expected cross-path --marketplace-registry-url override to refuse inheriting previous signing key")
	}

	// Passing a new key env for the new basePath must NOT inherit the old RegistryTokenEnv.
	resolved, failure := resolvePlan(planInput{
		Operation: "update",
		Index:     indexPath,
		Direct: directRequest{
			PlatformRoot:             root,
			PlatformChannel:          string(contracts.ChannelCanary),
			MarketplaceRegistryURL:   "https://api.kblabs.ru/registry/private-other",
			MarketplaceSigningKeyEnv: "OTHER_KEY_ENV",
		},
	})
	if failure != nil {
		t.Fatalf("cross-path override with explicit new key failed: %+v (%v)", failure, failure.Cause)
	}
	if resolved.Plan.Request.MarketplaceSources.RegistryTokenEnv != "" {
		t.Fatalf("token env crossed path boundary: %q", resolved.Plan.Request.MarketplaceSources.RegistryTokenEnv)
	}
	if resolved.Plan.Request.MarketplaceSources.SigningPublicKeyEnv != "OTHER_KEY_ENV" {
		t.Fatalf("SigningPublicKeyEnv = %q, want OTHER_KEY_ENV", resolved.Plan.Request.MarketplaceSources.SigningPublicKeyEnv)
	}
}

// case: S-468.6
func TestZeroFlagUpdateFailsClosedOnMalformedOrAmbiguousStateConfig(t *testing.T) {
	cases := []struct {
		name    string
		content string
	}{
		{"malformed jsonc", `{"marketplace": {`},
		{"unterminated block comment", `/* open {"marketplace":{}}`},
		{"duplicate registry identity", `{"marketplace":{"sources":[{"kind":"registry","url":"https://api.kblabs.ru/api"},{"kind":"registry","url":"https://API.KBLABS.RU:443/api/"}]}}`},
		{"multiple npm sources", `{"marketplace":{"sources":[{"kind":"npm","url":"https://a.example.test"},{"kind":"npm","url":"https://b.example.test"}]}}`},
		{"empty sources array", `{"marketplace":{"sources":[]}}`},
		{"url with query secret", `{"marketplace":{"sources":[{"kind":"npm","url":"https://a.example.test/?token=x"}]}}`},
		{"private key rejected", `{"marketplace":{"sources":[{"kind":"registry","url":"https://api.kblabs.ru/api","signingPublicKey":"-----BEGIN ` + `PRIVATE KEY-----\nsecret"}]}}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			if err := os.MkdirAll(filepath.Join(root, "state"), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(root, "state", "kb.config.jsonc"), []byte(tc.content), 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := readUserStateMarketplaceSources(root); err == nil {
				t.Fatalf("expected error for %s, got nil", tc.name)
			}
		})
	}

	// Ambiguous target bundle marketplace.sources with multiple npm entries must fail closed.
	ambiguous := catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelCanary: "2.1.0-canary.1"},
		Platforms: []catalog.PlatformBundle{{
			Version: "2.1.0-canary.1",
			Config: []catalog.ConfigRequirement{{
				ID:      "marketplace.sources",
				Path:    "/marketplace/sources",
				Default: `[{"kind":"npm","url":"https://npm-a.example.test"},{"kind":"npm","url":"https://npm-b.example.test"}]`,
			}},
		}},
	}
	if _, _, err := targetBundleNpmMarketplaceSourceURL(ambiguous, contracts.VersionSelector{Channel: contracts.ChannelCanary}); err == nil {
		t.Fatal("expected targetBundleNpmMarketplaceSourceURL to fail closed on ambiguous npm entries")
	}
}

func makeEd25519KeyPEM(t *testing.T) string {
	t.Helper()
	pub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
}

// Regressions for P1-3, P1-4, P1-5, P1-6, P1-7, P1-9, P1-10, P1-11.
func TestZeroFlagUpdateAstraRegressions(t *testing.T) {
	t.Run("same Registry URL with changed signing key does not inherit RegistryTokenEnv", func(t *testing.T) {
		keyA := makeEd25519KeyPEM(t)
		keyB := makeEd25519KeyPEM(t)
		base := contracts.InstallRequest{
			PlatformRoot: t.TempDir(),
			MarketplaceSources: &contracts.MarketplaceSources{
				RegistryURL:      "https://api.kblabs.ru/api/v1/registry",
				SigningPublicKey: keyB,
			},
		}
		active := contracts.ResolvedInstallPlan{
			Request: contracts.InstallRequest{
				MarketplaceSources: &contracts.MarketplaceSources{
					RegistryURL:      "https://api.kblabs.ru/api/v1/registry",
					SigningPublicKey: keyA,
					RegistryTokenEnv: "MY_REG_TOKEN",
				},
			},
		}
		merged := mergeUpdateRequestDefaults(base, active)
		if merged.MarketplaceSources == nil || merged.MarketplaceSources.RegistryTokenEnv != "" {
			t.Fatalf("RegistryTokenEnv leaked across signing key change: %#v", merged.MarketplaceSources)
		}
		// Same key MUST inherit RegistryTokenEnv.
		same := base
		same.MarketplaceSources = &contracts.MarketplaceSources{
			RegistryURL:      "https://api.kblabs.ru/api/v1/registry",
			SigningPublicKey: strings.ReplaceAll(keyA, "\n", "\r\n"),
		}
		mergedSame := mergeUpdateRequestDefaults(same, active)
		if mergedSame.MarketplaceSources.RegistryTokenEnv != "MY_REG_TOKEN" {
			t.Fatalf("same key did not inherit RegistryTokenEnv: %#v", mergedSame.MarketplaceSources)
		}
	})

	t.Run("derived custom bundle registry sets ResolvedRegistry and is not promoted to RegistryOverride", func(t *testing.T) {
		home := t.TempDir()
		t.Setenv("HOME", home)
		t.Setenv("XDG_DATA_HOME", filepath.Join(home, "xdg"))
		t.Setenv("npm_config_registry", "")
		t.Setenv("NPM_CONFIG_REGISTRY", "")
		t.Setenv(CreateRegistryEnv, "")

		const customStable = "https://stable-bundle.example.test"
		const customCanary = "https://canary-bundle.example.test"
		_, indexBytes := buildDualChannelCatalog(t, customStable, customCanary)
		indexPath := filepath.Join(home, "release-index.json")
		writeSignedTestIndex(t, indexPath, indexBytes)

		root := filepath.Join(home, "platform")
		writeVersionedReceipt(t, root, contracts.InstallReceipt{
			ID: "derived-custom-stable",
			Plan: contracts.ResolvedInstallPlan{
				Schema:           contracts.ResolvedPlanSchema,
				PlatformChannel:  string(contracts.ChannelStable),
				Registry:         customStable,
				ResolvedRegistry: customStable,
				Request: contracts.InstallRequest{
					Schema:         contracts.RequestSchema,
					PlatformRoot:   root,
					Platform:       contracts.VersionSelector{Channel: contracts.ChannelStable},
					ServiceProfile: "default",
				},
			},
		})
		resolved, failure := resolvePlan(planInput{
			Operation: "update",
			Index:     indexPath,
			Direct:    directRequest{PlatformRoot: root, PlatformChannel: string(contracts.ChannelCanary)},
		})
		if failure != nil {
			t.Fatalf("resolve update: %+v (%v)", failure, failure.Cause)
		}
		if resolved.Plan.ResolvedRegistry != customCanary || resolved.Plan.Registry != customCanary {
			t.Fatalf("got registry=%q resolvedRegistry=%q, want %q", resolved.Plan.Registry, resolved.Plan.ResolvedRegistry, customCanary)
		}
		if resolved.Plan.RegistryIsExplicit || resolved.Plan.RegistryOverride != "" {
			t.Fatalf("derived custom bundle registry promoted into override: %+v", resolved.Plan)
		}
	})

	t.Run("intentional persisted loopback RegistryOverride is preserved across stable switch", func(t *testing.T) {
		home := t.TempDir()
		t.Setenv("HOME", home)
		t.Setenv("XDG_DATA_HOME", filepath.Join(home, "xdg"))
		t.Setenv("npm_config_registry", "")
		t.Setenv("NPM_CONFIG_REGISTRY", "")
		t.Setenv(CreateRegistryEnv, "")

		_, indexBytes := buildDualChannelCatalog(t, DefaultPackageRegistry, CanaryPackageRegistry)
		indexPath := filepath.Join(home, "release-index.json")
		writeSignedTestIndex(t, indexPath, indexBytes)

		const loopbackMirror = "http://127.0.0.1:4873"
		root := filepath.Join(home, "loopback-override")
		writeVersionedReceipt(t, root, contracts.InstallReceipt{
			ID: "explicit-loopback-canary",
			Plan: contracts.ResolvedInstallPlan{
				Schema:             contracts.ResolvedPlanSchema,
				PlatformChannel:    string(contracts.ChannelCanary),
				Registry:           loopbackMirror,
				ResolvedRegistry:   loopbackMirror,
				RegistryOverride:   loopbackMirror,
				RegistryIsExplicit: true,
				MarketplaceNpmURL:  loopbackMirror,
				Request: contracts.InstallRequest{
					Schema:         contracts.RequestSchema,
					PlatformRoot:   root,
					Platform:       contracts.VersionSelector{Channel: contracts.ChannelCanary},
					ServiceProfile: "default",
				},
			},
		})
		resolved, failure := resolvePlan(planInput{
			Operation: "update",
			Index:     indexPath,
			Direct:    directRequest{PlatformRoot: root, PlatformChannel: string(contracts.ChannelStable)},
		})
		if failure != nil {
			t.Fatalf("resolve update: %+v (%v)", failure, failure.Cause)
		}
		if resolved.Plan.Registry != loopbackMirror || resolved.Plan.RegistryOverride != loopbackMirror || !resolved.Plan.RegistryIsExplicit || resolved.Plan.MarketplaceNpmURL != loopbackMirror {
			t.Fatalf("intentional loopback RegistryOverride was dropped: registry=%q override=%q explicit=%t marketplaceNpm=%q",
				resolved.Plan.Registry, resolved.Plan.RegistryOverride, resolved.Plan.RegistryIsExplicit, resolved.Plan.MarketplaceNpmURL)
		}
	})

	t.Run("live Registry-only state config keeps bundle npm source in resolve and render", func(t *testing.T) {
		home := t.TempDir()
		t.Setenv("HOME", home)
		t.Setenv("XDG_DATA_HOME", filepath.Join(home, "xdg"))
		t.Setenv("npm_config_registry", "")
		t.Setenv("NPM_CONFIG_REGISTRY", "")
		t.Setenv(CreateRegistryEnv, "")

		_, indexBytes := buildDualChannelCatalog(t, DefaultPackageRegistry, CanaryPackageRegistry)
		indexPath := filepath.Join(home, "release-index.json")
		writeSignedTestIndex(t, indexPath, indexBytes)

		root := filepath.Join(home, "reg-only")
		writeVersionedReceipt(t, root, contracts.InstallReceipt{
			ID: "active-stable",
			Plan: contracts.ResolvedInstallPlan{
				Schema:           contracts.ResolvedPlanSchema,
				PlatformChannel:  string(contracts.ChannelStable),
				Registry:         DefaultPackageRegistry,
				ResolvedRegistry: DefaultPackageRegistry,
				Request: contracts.InstallRequest{
					Schema:         contracts.RequestSchema,
					PlatformRoot:   root,
					Platform:       contracts.VersionSelector{Channel: contracts.ChannelStable},
					ServiceProfile: "default",
				},
			},
		})
		if err := os.MkdirAll(filepath.Join(root, "state"), 0o700); err != nil {
			t.Fatal(err)
		}
		cfg := `{"marketplace":{"sources":[{"kind":"registry","url":"https://api.kblabs.ru/api/v1/registry","signingPublicKey":` + string(mustJSON(t, testPublicKeyPEM)) + `,"authToken":"${MY_REG_TOKEN}"}]}}`
		if err := os.WriteFile(filepath.Join(root, "state", "kb.config.jsonc"), []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}
		resolved, failure := resolvePlan(planInput{
			Operation: "update",
			Index:     indexPath,
			Direct:    directRequest{PlatformRoot: root, PlatformChannel: string(contracts.ChannelCanary)},
		})
		if failure != nil {
			t.Fatalf("resolve update: %+v (%v)", failure, failure.Cause)
		}
		if resolved.Plan.MarketplaceNpmURL != CanaryPackageRegistry {
			t.Fatalf("MarketplaceNpmURL = %q, want canary bundle default %q", resolved.Plan.MarketplaceNpmURL, CanaryPackageRegistry)
		}
		if resolved.Plan.Request.MarketplaceSources.RegistryTokenEnv != "MY_REG_TOKEN" {
			t.Fatalf("safe authToken env ref not preserved: %#v", resolved.Plan.Request.MarketplaceSources)
		}
		out, err := render.Build(resolved.Plan)
		if err != nil {
			t.Fatal(err)
		}
		var rendered struct {
			Marketplace struct {
				Sources []map[string]string `json:"sources"`
			} `json:"marketplace"`
		}
		if err := json.Unmarshal(out.Config, &rendered); err != nil {
			t.Fatal(err)
		}
		if len(rendered.Marketplace.Sources) != 2 || rendered.Marketplace.Sources[0]["kind"] != "registry" || rendered.Marketplace.Sources[0]["authToken"] != "${MY_REG_TOKEN}" || rendered.Marketplace.Sources[1]["kind"] != "npm" || rendered.Marketplace.Sources[1]["url"] != CanaryPackageRegistry {
			t.Fatalf("rendered sources = %#v", rendered.Marketplace.Sources)
		}

		// Removing authToken from live state/kb.config.jsonc MUST clear stale receipt RegistryTokenEnv.
		activeRoot, err := activePlatformRoot(root)
		if err != nil {
			t.Fatal(err)
		}
		rec, err := receipt.Read(activeRoot)
		if err != nil {
			t.Fatal(err)
		}
		rec.Plan = resolved.Plan
		if err := receipt.Write(activeRoot, rec); err != nil {
			t.Fatal(err)
		}
		cfgNoAuth := `{"marketplace":{"sources":[{"kind":"registry","url":"https://api.kblabs.ru/api/v1/registry","signingPublicKey":` + string(mustJSON(t, testPublicKeyPEM)) + `}]}}`
		if err := os.WriteFile(filepath.Join(root, "state", "kb.config.jsonc"), []byte(cfgNoAuth), 0o600); err != nil {
			t.Fatal(err)
		}
		afterRemoval, failure := resolvePlan(planInput{
			Operation: "update",
			Index:     indexPath,
			Direct:    directRequest{PlatformRoot: root, PlatformChannel: string(contracts.ChannelCanary)},
		})
		if failure != nil {
			t.Fatalf("resolve after authToken removal: %+v (%v)", failure, failure.Cause)
		}
		if afterRemoval.Plan.Request.MarketplaceSources.RegistryTokenEnv != "" {
			t.Fatalf("stale receipt RegistryTokenEnv leaked after live authToken removal: %#v", afterRemoval.Plan.Request.MarketplaceSources)
		}
	})

	t.Run("multiple distinct Registry identities accepted while duplicates emit REGISTRY_SOURCE_AMBIGUOUS", func(t *testing.T) {
		keyA := makeEd25519KeyPEM(t)
		keyB := makeEd25519KeyPEM(t)
		root := t.TempDir()
		if err := os.MkdirAll(filepath.Join(root, "state"), 0o700); err != nil {
			t.Fatal(err)
		}
		distinct := `{"marketplace":{"sources":[` +
			`{"kind":"registry","url":"https://api.kblabs.ru/api/v1/registry","signingPublicKey":` + string(mustJSON(t, keyA)) + `},` +
			`{"kind":"registry","url":"https://api.kblabs.ru/api/v1/registry","signingPublicKey":` + string(mustJSON(t, keyB)) + `}` +
			`]}}`
		if err := os.WriteFile(filepath.Join(root, "state", "kb.config.jsonc"), []byte(distinct), 0o600); err != nil {
			t.Fatal(err)
		}
		parsed, err := readUserStateMarketplaceSources(root)
		if err != nil {
			t.Fatalf("expected distinct keys at same URL to be accepted, got: %v", err)
		}
		if len(parsed.RegistryEntries) != 2 {
			t.Fatalf("RegistryEntries len = %d, want 2", len(parsed.RegistryEntries))
		}

		// True duplicate emits REGISTRY_SOURCE_AMBIGUOUS with redacted URL and valid JSON diagnostic.
		dupHome := t.TempDir()
		t.Setenv("HOME", dupHome)
		t.Setenv("XDG_DATA_HOME", filepath.Join(dupHome, "xdg"))
		_, indexBytes := buildDualChannelCatalog(t, DefaultPackageRegistry, CanaryPackageRegistry)
		indexPath := filepath.Join(dupHome, "release-index.json")
		writeSignedTestIndex(t, indexPath, indexBytes)
		dupRoot := filepath.Join(dupHome, "dup-platform")
		writeVersionedReceipt(t, dupRoot, contracts.InstallReceipt{
			ID: "dup-test",
			Plan: contracts.ResolvedInstallPlan{
				Schema:           contracts.ResolvedPlanSchema,
				PlatformChannel:  string(contracts.ChannelStable),
				Registry:         DefaultPackageRegistry,
				ResolvedRegistry: DefaultPackageRegistry,
				Request: contracts.InstallRequest{
					Schema:         contracts.RequestSchema,
					PlatformRoot:   dupRoot,
					Platform:       contracts.VersionSelector{Channel: contracts.ChannelStable},
					ServiceProfile: "default",
				},
			},
		})
		if err := os.MkdirAll(filepath.Join(dupRoot, "state"), 0o700); err != nil {
			t.Fatal(err)
		}
		dupCfg := `{"marketplace":{"sources":[` +
			`{"kind":"registry","url":"https://api.kblabs.ru/kbrt_SECRET/token=abc","signingPublicKey":` + string(mustJSON(t, keyA)) + `},` +
			`{"kind":"registry","url":"https://API.KBLABS.RU:443/kbrt_SECRET/token=abc/","signingPublicKey":` + string(mustJSON(t, keyA)) + `}` +
			`]}}`
		if err := os.WriteFile(filepath.Join(dupRoot, "state", "kb.config.jsonc"), []byte(dupCfg), 0o600); err != nil {
			t.Fatal(err)
		}
		_, failure := resolvePlan(planInput{
			Operation: "update",
			Index:     indexPath,
			Direct:    directRequest{PlatformRoot: dupRoot, PlatformChannel: string(contracts.ChannelCanary)},
		})
		if failure == nil {
			t.Fatal("expected duplicate Registry source to fail closed")
		}
		if failure.Meta["reason"] != "REGISTRY_SOURCE_AMBIGUOUS" {
			t.Fatalf("failure.Meta[reason] = %#v, want REGISTRY_SOURCE_AMBIGUOUS", failure.Meta["reason"])
		}
		encoded, marshalErr := json.Marshal(failure)
		if marshalErr != nil {
			t.Fatalf("diagnostic JSON marshal failed: %v", marshalErr)
		}
		if strings.Contains(string(encoded), "kbrt_SECRET") || strings.Contains(string(encoded), "token=abc") {
			t.Fatalf("duplicate-source diagnostic leaked path secret: %s", encoded)
		}
	})
}
