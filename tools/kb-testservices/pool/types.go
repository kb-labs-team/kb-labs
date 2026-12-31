package pool

import (
	"context"
	"net/http"
)

// SchemaV1 is the canonical wire schema identifier for kb-testservices.
const SchemaV1 = "kb.test-services/v1"

// ServiceKind identifies a protocol service supported by the pool.
type ServiceKind string

const (
	KindLLM      ServiceKind = "llm"
	KindGitHub   ServiceKind = "github"
	KindS3       ServiceKind = "s3"
	KindTelegram ServiceKind = "telegram"
	KindNetProxy ServiceKind = "netproxy"
	KindReleases ServiceKind = "releases"
)

// FaultRule configures deterministic fault injection for matching requests.
type FaultRule struct {
	Name         string            `json:"name,omitempty"`
	Method       string            `json:"method,omitempty"`
	PathExact    string            `json:"pathExact,omitempty"`
	PathPrefix   string            `json:"pathPrefix,omitempty"`
	Status       int               `json:"status,omitempty"`
	RetryAfterMs int               `json:"retryAfterMs,omitempty"`
	Headers      map[string]string `json:"headers,omitempty"`
	Body         string            `json:"body,omitempty"`
	DelayMs      int               `json:"delayMs,omitempty"`
	Drop         bool              `json:"drop,omitempty"`
	Once         bool              `json:"once,omitempty"`
	Count        int               `json:"count,omitempty"`
}

// RecordedEvent captures a single HTTP request/response observed by an instance.
type RecordedEvent struct {
	Seq          int64             `json:"seq"`
	Timestamp    string            `json:"timestamp"`
	Method       string            `json:"method"`
	Path         string            `json:"path"`
	Query        string            `json:"query,omitempty"`
	Status       int               `json:"status"`
	DurationMs   int64             `json:"durationMs"`
	FaultApplied string            `json:"faultApplied,omitempty"`
	Headers      map[string]string `json:"headers,omitempty"`
	RequestBody  string            `json:"requestBody,omitempty"`
	ResponseBody string            `json:"responseBody,omitempty"`
	Truncated    bool              `json:"truncated,omitempty"`
}

// EventFilter narrows recorded events returned by the journal.
type EventFilter struct {
	SinceSeq   int64  `json:"sinceSeq,omitempty"`
	Method     string `json:"method,omitempty"`
	PathPrefix string `json:"pathPrefix,omitempty"`
}

// VerifyRequest asserts constraints over an instance's recorded events.
type VerifyRequest struct {
	MinRequests     *int   `json:"minRequests,omitempty"`
	MaxRequests     *int   `json:"maxRequests,omitempty"`
	Method          string `json:"method,omitempty"`
	PathPrefix      string `json:"pathPrefix,omitempty"`
	ForbidStatus5xx bool   `json:"forbidStatus5xx,omitempty"`
}

// VerifyResult reports the outcome of a verification request.
type VerifyResult struct {
	OK         bool     `json:"ok"`
	Matched    int      `json:"matched"`
	Violations []string `json:"violations"`
	Truncated  bool     `json:"truncated,omitempty"`
}

// InstanceSpec describes a service instance to acquire from the pool.
type InstanceSpec struct {
	Kind   ServiceKind    `json:"kind"`
	Name   string         `json:"name,omitempty"`
	Config map[string]any `json:"config,omitempty"`
}

// InstanceInfo describes an active service instance in the pool.
type InstanceInfo struct {
	ID        string            `json:"id"`
	Kind      ServiceKind       `json:"kind"`
	Name      string            `json:"name,omitempty"`
	URL       string            `json:"url"`
	Env       map[string]string `json:"env"`
	CreatedAt string            `json:"createdAt"`
}

// EmitWebhookRequest triggers a signed webhook delivery (supported by github).
type EmitWebhookRequest struct {
	TargetURL  string         `json:"targetUrl"`
	Event      string         `json:"event"`
	DeliveryID string         `json:"deliveryId,omitempty"`
	Payload    map[string]any `json:"payload,omitempty"`
}

// EmitWebhookResult reports the HTTP outcome and signing metadata of a webhook delivery.
type EmitWebhookResult struct {
	Status     int    `json:"status"`
	DeliveryID string `json:"deliveryId"`
	Signature  string `json:"signature"`
}

// WebhookEmitter is optionally implemented by services capable of delivering signed webhooks.
type WebhookEmitter interface {
	EmitWebhook(ctx context.Context, req EmitWebhookRequest) (EmitWebhookResult, error)
}

// ReleasesIndexUpdater is optionally implemented by the releases catalog service
// to swap the served release-index.json atomically at runtime.
type ReleasesIndexUpdater interface {
	SetIndex(index any) error
}

// Service represents a protocol server implementation hosted inside the pool.
type Service interface {
	Kind() ServiceKind
	Handler() http.Handler
	Env(baseURL string) map[string]string
	Secrets() []string
}

// Factory constructs a Service from an untyped JSON config map.
type Factory func(cfg map[string]any) (Service, error)
