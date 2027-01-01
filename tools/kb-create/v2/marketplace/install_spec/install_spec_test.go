package install_spec

import "testing"

func TestValidateMarketplaceInstallSpec(t *testing.T) {
	for _, value := range []string{"@kb-labs/commit", "journey-npm-only-fixture", "author/plugin"} {
		if err := Validate(value); err != nil {
			t.Errorf("Validate Marketplace install spec %q = %v", value, err)
		}
	}
	for _, value := range []string{"", "@kb-labs/commit/entry", "@/commit", "@kb-labs/", "../commit", "@KB-Labs/commit", "@kb labs/commit"} {
		if err := Validate(value); err == nil {
			t.Errorf("Validate(%q) accepted malformed Marketplace install spec", value)
		}
	}
}

func TestValidateExactVersionedSpec(t *testing.T) {
	if err := Validate("@kb-labs/commit@2.121.0-canary.49da88bfe"); err != nil {
		t.Fatal(err)
	}
	if err := Validate("@kb-labs/commit@latest"); err == nil {
		t.Fatal("dist-tag accepted")
	}
}

// case: S-409.8
func TestCanaryMarketplaceSpec(t *testing.T) {
	if err := Validate("@kb-labs/agents@canary"); err != nil {
		t.Fatal(err)
	}
}
