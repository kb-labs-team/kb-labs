package marketplace

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestGatewayInstallClientUsesPlatformMarketplaceOperation(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost || request.URL.Path != installEndpoint {
			t.Fatalf("Marketplace request = %s %s", request.Method, request.URL.Path)
		}
		var body struct {
			Specs []string `json:"specs"`
			Scope string   `json:"scope"`
		}
		if err := json.NewDecoder(request.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if body.Scope != "platform" || len(body.Specs) != 1 || body.Specs[0] != "@kb-labs/commit" {
			t.Fatalf("Marketplace request body = %#v", body)
		}
		writer.Header().Set("Content-Type", "application/json")
		writer.WriteHeader(http.StatusCreated)
		_, _ = writer.Write([]byte(`{"installed":[{"spec":"@kb-labs/commit","id":"@kb-labs/commit","version":"2.1.0","primaryKind":"plugin","source":"registry","signatureStatus":"verified"}],"scope":"platform"}`))
	}))
	defer server.Close()

	installed, err := (GatewayInstallClient{HTTP: server.Client()}).Install(context.Background(), server.URL, []string{"@kb-labs/commit"})
	if err != nil {
		t.Fatal(err)
	}
	if len(installed) != 1 || installed[0].Spec != "@kb-labs/commit" || installed[0].ID != "@kb-labs/commit" || installed[0].Source != "registry" || installed[0].Version != "2.1.0" {
		t.Fatalf("Marketplace result = %#v", installed)
	}
}

// case: PC-001.2
func TestGatewayInstallClientWaitsForMarketplaceInstallPastFormerTimeout(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		time.Sleep(31 * time.Second)
		writer.Header().Set("Content-Type", "application/json")
		writer.WriteHeader(http.StatusCreated)
		_, _ = writer.Write([]byte(`{"installed":[{"spec":"@kb-labs/commit","id":"@kb-labs/commit","version":"2.1.0","primaryKind":"plugin","source":"registry","signatureStatus":"verified"}],"scope":"platform"}`))
	}))
	defer server.Close()

	installed, err := (GatewayInstallClient{}).Install(context.Background(), server.URL, []string{"@kb-labs/commit"})
	if err != nil {
		t.Fatalf("slow Marketplace install failed: %v", err)
	}
	if len(installed) != 1 || installed[0].Spec != "@kb-labs/commit" || installed[0].ID != "@kb-labs/commit" {
		t.Fatalf("slow Marketplace install result = %#v", installed)
	}
}

func TestGatewayInstallClientPreservesAttemptedMarketplaceSource(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		writer.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = writer.Write([]byte(`{"error":{"code":"KB_PLUGIN_NOT_FOUND","message":"Requested package spec was not published by the configured sources.","cause":"registry: not-found-unowned; npm: not-found-unowned","details":{"source":"configured Marketplace sources"}}}`))
	}))
	defer server.Close()

	_, err := (GatewayInstallClient{HTTP: server.Client()}).Install(context.Background(), server.URL, []string{"@kb-labs/commit"})
	failure, ok := err.(*InstallFailure)
	if !ok || failure.Spec != "@kb-labs/commit" || failure.Code != "KB_PLUGIN_NOT_FOUND" ||
		failure.Source != "configured Marketplace sources" || failure.Message != "Requested package spec was not published by the configured sources." ||
		failure.Cause == nil || failure.Cause.Error() != "registry: not-found-unowned; npm: not-found-unowned" {
		t.Fatalf("Marketplace failure = %#v", err)
	}
}

func TestGatewayInstallClientSelectsTheFailedSpecFromMarketplaceDetails(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		writer.WriteHeader(http.StatusNotFound)
		_, _ = writer.Write([]byte(`{"error":{"code":"KB_PLUGIN_NOT_FOUND","message":"Requested package spec was not published.","cause":"registry: not-found-unowned; npm: not-found-unowned","details":{"plugin":"@kb-labs/review"}}}`))
	}))
	defer server.Close()

	_, err := (GatewayInstallClient{HTTP: server.Client()}).Install(context.Background(), server.URL,
		[]string{"@kb-labs/commit", "@kb-labs/review"})
	failure, ok := err.(*InstallFailure)
	if !ok || failure.Spec != "@kb-labs/review" {
		t.Fatalf("Marketplace failure spec = %#v, want the one identified by error details", err)
	}
}

func TestGatewayInstallClientRejectsResultThatDoesNotEchoRequestedSpec(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		_, _ = writer.Write([]byte(`{"installed":[{"id":"@kb-labs/commit","version":"2.1.0","primaryKind":"plugin","source":"npm","signatureStatus":"unsigned"}],"scope":"platform"}`))
	}))
	defer server.Close()

	_, err := (GatewayInstallClient{HTTP: server.Client()}).Install(context.Background(), server.URL, []string{"@kb-labs/commit"})
	if err == nil || err.Error() != `Marketplace returned install spec "" at position 0, want "@kb-labs/commit"` {
		t.Fatalf("Marketplace missing-spec response error = %v", err)
	}
}

func TestGatewayInstallClientAuthenticatesSecuredInstallAndLogsOut(t *testing.T) {
	const (
		adminEmail    = "admin@example.test"
		adminPassword = "super-secret-bootstrap-password"
		accessToken   = "ephemeral-access-token"
	)
	var sequence []string
	var installAuth string
	var logoutAuth string
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		sequence = append(sequence, request.Method+" "+request.URL.Path)
		switch request.URL.Path {
		case loginCLIEndpoint:
			var body struct {
				Email    string `json:"email"`
				Password string `json:"password"`
			}
			if err := json.NewDecoder(request.Body).Decode(&body); err != nil {
				t.Fatal(err)
			}
			if body.Email != adminEmail || body.Password != adminPassword {
				t.Fatalf("unexpected login credentials")
			}
			writer.Header().Set("Content-Type", "application/json")
			_, _ = writer.Write([]byte(`{"accessToken":"` + accessToken + `","refreshToken":"refresh-unused","expiresIn":300,"tenantId":"default"}`))
		case installEndpoint:
			installAuth = request.Header.Get("Authorization")
			writer.Header().Set("Content-Type", "application/json")
			writer.WriteHeader(http.StatusCreated)
			_, _ = writer.Write([]byte(`{"installed":[{"spec":"@kb-labs/commit","id":"@kb-labs/commit","version":"2.1.0","primaryKind":"plugin","source":"registry","signatureStatus":"verified"}],"scope":"platform"}`))
		case logoutEndpoint:
			logoutAuth = request.Header.Get("Authorization")
			writer.WriteHeader(http.StatusUnauthorized)
		default:
			t.Fatalf("unexpected request = %s %s", request.Method, request.URL.Path)
		}
	}))
	defer server.Close()

	client := GatewayInstallClient{HTTP: server.Client(), AdminEmail: adminEmail, AdminPassword: adminPassword}
	installed, err := client.Install(context.Background(), server.URL, []string{"@kb-labs/commit"})
	if err != nil {
		t.Fatalf("secured install failed: %v", err)
	}
	if len(installed) != 1 || installed[0].ID != "@kb-labs/commit" {
		t.Fatalf("unexpected install result: %#v", installed)
	}
	wantSeq := []string{"POST " + loginCLIEndpoint, "POST " + installEndpoint, "POST " + logoutEndpoint}
	if strings.Join(sequence, ",") != strings.Join(wantSeq, ",") {
		t.Fatalf("request sequence = %v, want %v", sequence, wantSeq)
	}
	if installAuth != "Bearer "+accessToken || logoutAuth != "Bearer "+accessToken {
		t.Fatalf("Authorization headers = install:%q logout:%q", installAuth, logoutAuth)
	}
}

func TestGatewayInstallClientDoesNotLeakCredentialsOnLoginFailure(t *testing.T) {
	const (
		adminEmail    = "admin@example.test"
		adminPassword = "super-secret-bootstrap-password"
		badToken      = "should-not-leak-token"
	)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.WriteHeader(http.StatusUnauthorized)
		_, _ = writer.Write([]byte(`{"error":"invalid","echo":"` + adminPassword + `","token":"` + badToken + `"}`))
	}))
	defer server.Close()

	client := GatewayInstallClient{HTTP: server.Client(), AdminEmail: adminEmail, AdminPassword: adminPassword}
	_, err := client.Install(context.Background(), server.URL, []string{"@kb-labs/commit"})
	if err == nil {
		t.Fatal("expected login failure")
	}
	text := err.Error()
	if strings.Contains(text, adminPassword) || strings.Contains(text, badToken) || strings.Contains(text, adminEmail) {
		t.Fatalf("login error leaked credentials: %s", text)
	}
}

func TestGatewayInstallClientUnwrapsUXEnvelopeOnLogin(t *testing.T) {
	const (
		adminEmail    = "admin@example.test"
		adminPassword = "super-secret-bootstrap-password"
		accessToken   = "ux-wrapped-access-token"
	)
	var installAuth string
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case loginCLIEndpoint:
			writer.Header().Set("Content-Type", "application/json")
			_, _ = writer.Write([]byte(`{"ok":true,"data":{"accessToken":"` + accessToken + `","refreshToken":"refresh-unused","expiresIn":300,"tenantId":"default"}}`))
		case installEndpoint:
			installAuth = request.Header.Get("Authorization")
			writer.Header().Set("Content-Type", "application/json")
			writer.WriteHeader(http.StatusCreated)
			_, _ = writer.Write([]byte(`{"installed":[{"spec":"@kb-labs/commit","id":"@kb-labs/commit","version":"2.1.0","primaryKind":"plugin","source":"registry","signatureStatus":"verified"}],"scope":"platform"}`))
		case logoutEndpoint:
			writer.WriteHeader(http.StatusOK)
		default:
			t.Fatalf("unexpected request = %s %s", request.Method, request.URL.Path)
		}
	}))
	defer server.Close()

	client := GatewayInstallClient{HTTP: server.Client(), AdminEmail: adminEmail, AdminPassword: adminPassword}
	installed, err := client.Install(context.Background(), server.URL, []string{"@kb-labs/commit"})
	if err != nil {
		t.Fatalf("UX-wrapped login install failed: %v", err)
	}
	if len(installed) != 1 || installed[0].ID != "@kb-labs/commit" {
		t.Fatalf("unexpected install result: %#v", installed)
	}
	if installAuth != "Bearer "+accessToken {
		t.Fatalf("install Authorization header = %q, want %q", installAuth, "Bearer "+accessToken)
	}
}

func TestGatewayInstallClientRejectsFailedOrEmptyUXLoginEnvelope(t *testing.T) {
	for name, body := range map[string]string{
		"ok-false":      `{"ok":false,"data":{"accessToken":"should-not-use"}}`,
		"missing-data":  `{"ok":true}`,
		"missing-token": `{"ok":true,"data":{"refreshToken":"r"}}`,
	} {
		t.Run(name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
				if request.URL.Path != loginCLIEndpoint {
					t.Fatalf("unexpected request after rejected login: %s %s", request.Method, request.URL.Path)
				}
				writer.Header().Set("Content-Type", "application/json")
				_, _ = writer.Write([]byte(body))
			}))
			defer server.Close()

			client := GatewayInstallClient{HTTP: server.Client(), AdminEmail: "admin@example.test", AdminPassword: "secret"}
			_, err := client.Install(context.Background(), server.URL, []string{"@kb-labs/commit"})
			if err == nil || strings.Contains(err.Error(), "should-not-use") {
				t.Fatalf("expected clean login rejection for %s, got %v", name, err)
			}
		})
	}
}
