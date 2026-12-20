package cache

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"time"
)

const (
	defaultRemotePrefix = "kb-devkit/v1"
	defaultRemoteRegion = "auto"
	defaultRemoteMode   = "ro"
	defaultGetTimeout   = 15 * time.Second
	defaultPutTimeout   = 30 * time.Second
	emptyPayloadSHA256  = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
)

// RemoteCacheMode values control whether the remote cache is disabled,
// read-only, or read-write.
const (
	RemoteModeOff = "off"
	RemoteModeRO  = "ro"
	RemoteModeRW  = "rw"
)

// ErrRemoteNotFound is returned by RemoteBackend.Get when the object does not exist.
var ErrRemoteNotFound = errors.New("remote cache object not found")

// RemoteBackend abstracts an object-storage remote cache tier.
// Keys are relative to the store layout (e.g. "objects/<ab>/<cdef...>" or
// "tasks/<slug>/<task>/<inputHash>.json"); backends may apply their own prefix.
type RemoteBackend interface {
	Has(ctx context.Context, key string) bool
	Get(ctx context.Context, key string) (io.ReadCloser, error)
	Put(ctx context.Context, key string, r io.ReadSeeker, size int64) error
}

// RemoteConfig holds configuration for an S3-compatible remote CAS backend.
type RemoteConfig struct {
	Endpoint  string
	Bucket    string
	Prefix    string
	Region    string
	Mode      string // "ro" (default) | "rw" | "off"
	AccessKey string
	SecretKey string
	PathStyle bool // default true for R2/MinIO/S3 compatibility
}

// String formats RemoteConfig without exposing credentials.
func (c RemoteConfig) String() string {
	creds := "unsigned"
	if c.AccessKey != "" || c.SecretKey != "" {
		creds = "configured"
	}
	return fmt.Sprintf("RemoteConfig{Endpoint:%q Bucket:%q Prefix:%q Region:%q Mode:%q PathStyle:%t Credentials:%s}",
		c.Endpoint, c.Bucket, c.Prefix, c.Region, c.Mode, c.PathStyle, creds)
}

// Enabled reports whether remote caching is configured and not explicitly turned off.
func (c RemoteConfig) Enabled() bool {
	mode := normalizeRemoteMode(c.Mode)
	return strings.TrimSpace(c.Endpoint) != "" && strings.TrimSpace(c.Bucket) != "" && mode != RemoteModeOff
}

// WriteThrough reports whether local writes should be uploaded to the remote cache.
func (c RemoteConfig) WriteThrough() bool {
	return normalizeRemoteMode(c.Mode) == RemoteModeRW
}

// RemoteConfigFromEnv reads remote cache configuration from environment variables.
func RemoteConfigFromEnv() RemoteConfig {
	endpoint := strings.TrimRight(strings.TrimSpace(os.Getenv("KB_DEVKIT_REMOTE_CACHE_ENDPOINT")), "/")
	bucket := strings.Trim(strings.TrimSpace(os.Getenv("KB_DEVKIT_REMOTE_CACHE_BUCKET")), "/")
	prefix := strings.Trim(strings.TrimSpace(os.Getenv("KB_DEVKIT_REMOTE_CACHE_PREFIX")), "/")
	if prefix == "" {
		prefix = defaultRemotePrefix
	}
	region := strings.TrimSpace(os.Getenv("KB_DEVKIT_REMOTE_CACHE_REGION"))
	if region == "" {
		region = defaultRemoteRegion
	}
	mode := normalizeRemoteMode(os.Getenv("KB_DEVKIT_REMOTE_CACHE_MODE"))
	accessKey := strings.TrimSpace(os.Getenv("KB_DEVKIT_REMOTE_CACHE_ACCESS_KEY"))
	secretKey := strings.TrimSpace(os.Getenv("KB_DEVKIT_REMOTE_CACHE_SECRET_KEY"))

	pathStyle := true
	switch strings.ToLower(strings.TrimSpace(os.Getenv("KB_DEVKIT_REMOTE_CACHE_PATH_STYLE"))) {
	case "false", "0", "no":
		pathStyle = false
	}

	return RemoteConfig{
		Endpoint:  endpoint,
		Bucket:    bucket,
		Prefix:    prefix,
		Region:    region,
		Mode:      mode,
		AccessKey: accessKey,
		SecretKey: secretKey,
		PathStyle: pathStyle,
	}
}

func normalizeRemoteMode(raw string) string {
	mode := strings.ToLower(strings.TrimSpace(raw))
	if mode == "" {
		return defaultRemoteMode
	}
	return mode
}

// S3Backend implements RemoteBackend against any S3-compatible HTTP endpoint
// (Cloudflare R2, AWS S3, MinIO, etc.) using only the Go standard library.
// Requests are signed with AWS Signature Version 4 when credentials are set;
// read-only public mirrors are supported without credentials.
type S3Backend struct {
	endpoint  *url.URL
	bucket    string
	prefix    string
	region    string
	mode      string
	accessKey string
	secretKey string
	pathStyle bool
	getClient *http.Client
	putClient *http.Client
	now       func() time.Time
}

var _ RemoteBackend = (*S3Backend)(nil)

// NewS3Backend validates cfg and returns an S3Backend.
// Errors never include access or secret key values.
func NewS3Backend(cfg RemoteConfig) (*S3Backend, error) {
	mode := normalizeRemoteMode(cfg.Mode)
	switch mode {
	case RemoteModeOff, RemoteModeRO, RemoteModeRW:
	default:
		return nil, fmt.Errorf("remote cache: invalid mode %q (expected ro, rw, or off)", mode)
	}

	rawEndpoint := strings.TrimSpace(cfg.Endpoint)
	if rawEndpoint == "" {
		return nil, errors.New("remote cache: endpoint is required")
	}
	u, err := url.Parse(rawEndpoint)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, fmt.Errorf("remote cache: invalid endpoint URL %q", rawEndpoint)
	}

	bucket := strings.Trim(strings.TrimSpace(cfg.Bucket), "/")
	if bucket == "" {
		return nil, errors.New("remote cache: bucket is required")
	}

	region := strings.TrimSpace(cfg.Region)
	if region == "" {
		region = defaultRemoteRegion
	}

	accessKey := strings.TrimSpace(cfg.AccessKey)
	secretKey := strings.TrimSpace(cfg.SecretKey)
	if (accessKey == "") != (secretKey == "") {
		return nil, errors.New("remote cache: both access key and secret key must be set together")
	}
	if mode == RemoteModeRW && accessKey == "" {
		return nil, errors.New("remote cache: rw mode requires access key and secret key")
	}

	return &S3Backend{
		endpoint:  u,
		bucket:    bucket,
		prefix:    strings.Trim(strings.TrimSpace(cfg.Prefix), "/"),
		region:    region,
		mode:      mode,
		accessKey: accessKey,
		secretKey: secretKey,
		pathStyle: cfg.PathStyle,
		getClient: &http.Client{Timeout: defaultGetTimeout},
		putClient: &http.Client{Timeout: defaultPutTimeout},
		now:       time.Now,
	}, nil
}

func (b *S3Backend) hasCredentials() bool {
	return b.accessKey != "" && b.secretKey != ""
}

func (b *S3Backend) objectURL(key string) (*url.URL, error) {
	key = strings.TrimLeft(strings.TrimSpace(key), "/")
	if key == "" {
		return nil, errors.New("remote cache: empty key")
	}

	fullKey := key
	if b.prefix != "" {
		fullKey = b.prefix + "/" + key
	}

	basePath := strings.TrimRight(b.endpoint.Path, "/")
	u := *b.endpoint
	u.RawQuery = ""
	u.Fragment = ""

	if b.pathStyle {
		u.Path = basePath + "/" + b.bucket + "/" + fullKey
	} else {
		u.Host = b.bucket + "." + b.endpoint.Host
		u.Path = basePath + "/" + fullKey
	}

	encoded := canonicalURI(u.Path)
	u.RawPath = encoded
	return &u, nil
}

// Has checks whether key exists in the remote bucket via HEAD.
// It fails open and returns false on any error or non-2xx status.
func (b *S3Backend) Has(ctx context.Context, key string) bool {
	if b.mode == RemoteModeOff {
		return false
	}
	u, err := b.objectURL(key)
	if err != nil {
		return false
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, u.String(), nil)
	if err != nil {
		return false
	}
	if b.hasCredentials() {
		b.signRequest(req, emptyPayloadSHA256)
	}
	resp, err := b.getClient.Do(req)
	if err != nil {
		return false
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	return resp.StatusCode >= 200 && resp.StatusCode < 300
}

// Get downloads key from the remote bucket via GET.
// Caller must close the returned ReadCloser on nil error.
func (b *S3Backend) Get(ctx context.Context, key string) (io.ReadCloser, error) {
	if b.mode == RemoteModeOff {
		return nil, errors.New("remote cache: disabled")
	}
	u, err := b.objectURL(key)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, fmt.Errorf("remote cache get %s: build request failed", key)
	}
	// Request wire bytes verbatim so gzip decompression is handled uniformly
	// based on Content-Encoding or gzip magic bytes.
	req.Header.Set("Accept-Encoding", "identity")
	if b.hasCredentials() {
		b.signRequest(req, emptyPayloadSHA256)
	}
	resp, err := b.getClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("remote cache get %s: request failed: %w", key, err)
	}
	if resp.StatusCode == http.StatusNotFound {
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		return nil, ErrRemoteNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		return nil, fmt.Errorf("remote cache get %s: HTTP %d", key, resp.StatusCode)
	}
	return wrapGetBody(resp)
}

type readCloser struct {
	io.Reader
	io.Closer
}

type gzipReadCloser struct {
	gz   *gzip.Reader
	body io.Closer
}

func (g *gzipReadCloser) Read(p []byte) (int, error) {
	return g.gz.Read(p)
}

func (g *gzipReadCloser) Close() error {
	gzErr := g.gz.Close()
	bodyErr := g.body.Close()
	if gzErr != nil {
		return gzErr
	}
	return bodyErr
}

func hasGzipContentEncoding(header string) bool {
	for _, token := range strings.Split(header, ",") {
		if strings.EqualFold(strings.TrimSpace(token), "gzip") {
			return true
		}
	}
	return false
}

func isGzipMagic(prefix []byte) bool {
	return len(prefix) >= 2 && prefix[0] == 0x1f && prefix[1] == 0x8b
}

func wrapGetBody(resp *http.Response) (io.ReadCloser, error) {
	br := bufio.NewReader(resp.Body)
	magic, _ := br.Peek(2)
	gzipEncoded := hasGzipContentEncoding(resp.Header.Get("Content-Encoding"))
	if len(magic) == 0 {
		return &readCloser{Reader: br, Closer: resp.Body}, nil
	}
	if gzipEncoded || isGzipMagic(magic) {
		gz, err := gzip.NewReader(br)
		if err != nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			return nil, fmt.Errorf("remote cache get: invalid gzip stream: %w", err)
		}
		return &gzipReadCloser{gz: gz, body: resp.Body}, nil
	}
	return &readCloser{Reader: br, Closer: resp.Body}, nil
}

// Put uploads r to key via PUT. Non-empty payloads are transparently
// gzip-compressed with Content-Encoding: gzip; x-amz-content-sha256 and
// Content-Length are computed over the compressed wire bytes.
func (b *S3Backend) Put(ctx context.Context, key string, r io.ReadSeeker, size int64) error {
	if b.mode != RemoteModeRW {
		return errors.New("remote cache: writes are disabled in non-rw mode")
	}
	if !b.hasCredentials() {
		return errors.New("remote cache: rw mode requires access key and secret key")
	}
	if r == nil {
		return errors.New("remote cache: nil upload reader")
	}
	u, err := b.objectURL(key)
	if err != nil {
		return err
	}

	if _, err := r.Seek(0, io.SeekStart); err != nil {
		return fmt.Errorf("remote cache put %s: seek failed: %w", key, err)
	}

	compressed, rawSize, payloadHash, err := gzipPayload(r)
	if err != nil {
		return fmt.Errorf("remote cache put %s: compress payload failed: %w", key, err)
	}
	if size >= 0 && rawSize != size {
		return fmt.Errorf("remote cache put %s: payload size mismatch (got %d, want %d)", key, rawSize, size)
	}

	var (
		body        io.Reader = http.NoBody
		wireSize    int64
		contentEnc  string
		getBodyFunc func() (io.ReadCloser, error)
	)
	if rawSize == 0 {
		payloadHash = emptyPayloadSHA256
		getBodyFunc = func() (io.ReadCloser, error) { return http.NoBody, nil }
	} else {
		body = bytes.NewReader(compressed)
		wireSize = int64(len(compressed))
		contentEnc = "gzip"
		getBodyFunc = func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(compressed)), nil }
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPut, u.String(), body)
	if err != nil {
		return fmt.Errorf("remote cache put %s: build request failed", key)
	}
	req.ContentLength = wireSize
	req.GetBody = getBodyFunc
	if contentEnc != "" {
		req.Header.Set("Content-Encoding", contentEnc)
	}
	b.signRequest(req, payloadHash)

	resp, err := b.putClient.Do(req)
	if err != nil {
		return fmt.Errorf("remote cache put %s: request failed: %w", key, err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("remote cache put %s: HTTP %d", key, resp.StatusCode)
	}
	return nil
}

func gzipPayload(r io.Reader) ([]byte, int64, string, error) {
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	rawSize, err := io.Copy(gw, r)
	if err != nil {
		_ = gw.Close()
		return nil, 0, "", err
	}
	if err := gw.Close(); err != nil {
		return nil, 0, "", err
	}
	if rawSize == 0 {
		return nil, 0, emptyPayloadSHA256, nil
	}
	compressed := buf.Bytes()
	sum := sha256.Sum256(compressed)
	return compressed, rawSize, hex.EncodeToString(sum[:]), nil
}

// signRequest applies AWS Signature Version 4 headers to req.
func (b *S3Backend) signRequest(req *http.Request, payloadHash string) {
	ts := b.now().UTC()
	amzDate := ts.Format("20060102T150405Z")
	dateStamp := ts.Format("20060102")

	host := req.Host
	if host == "" {
		host = req.URL.Host
		req.Host = host
	}

	req.Header.Set("x-amz-date", amzDate)
	req.Header.Set("x-amz-content-sha256", payloadHash)

	headersToSign := map[string]string{
		"host":                 strings.TrimSpace(host),
		"x-amz-content-sha256": payloadHash,
		"x-amz-date":           amzDate,
	}
	names := make([]string, 0, len(headersToSign))
	for k := range headersToSign {
		names = append(names, k)
	}
	sort.Strings(names)

	var canonicalHeaders strings.Builder
	for _, k := range names {
		canonicalHeaders.WriteString(k)
		canonicalHeaders.WriteByte(':')
		canonicalHeaders.WriteString(normalizeHeaderValue(headersToSign[k]))
		canonicalHeaders.WriteByte('\n')
	}
	signedHeaders := strings.Join(names, ";")

	uri := req.URL.EscapedPath()
	if uri == "" {
		uri = "/"
	}
	canonicalReq := strings.Join([]string{
		req.Method,
		uri,
		canonicalQueryString(req.URL.Query()),
		canonicalHeaders.String(),
		signedHeaders,
		payloadHash,
	}, "\n")

	reqHash := sha256.Sum256([]byte(canonicalReq))
	credentialScope := dateStamp + "/" + b.region + "/s3/aws4_request"
	stringToSign := strings.Join([]string{
		"AWS4-HMAC-SHA256",
		amzDate,
		credentialScope,
		hex.EncodeToString(reqHash[:]),
	}, "\n")

	signingKey := deriveSigningKey(b.secretKey, dateStamp, b.region, "s3")
	signature := hex.EncodeToString(hmacSHA256(signingKey, stringToSign))

	authHeader := fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s",
		b.accessKey, credentialScope, signedHeaders, signature)
	req.Header.Set("Authorization", authHeader)
}

func deriveSigningKey(secretKey, dateStamp, region, service string) []byte {
	kDate := hmacSHA256([]byte("AWS4"+secretKey), dateStamp)
	kRegion := hmacSHA256(kDate, region)
	kService := hmacSHA256(kRegion, service)
	return hmacSHA256(kService, "aws4_request")
}

func hmacSHA256(key []byte, data string) []byte {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(data))
	return mac.Sum(nil)
}

func normalizeHeaderValue(v string) string {
	return strings.Join(strings.Fields(strings.TrimSpace(v)), " ")
}

func canonicalURI(path string) string {
	if path == "" {
		return "/"
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	segments := strings.Split(path, "/")
	for i, seg := range segments {
		segments[i] = awsURIEncode(seg, true)
	}
	return strings.Join(segments, "/")
}

func canonicalQueryString(q url.Values) string {
	if len(q) == 0 {
		return ""
	}
	type pair struct{ k, v string }
	pairs := make([]pair, 0, len(q))
	for k, vals := range q {
		ek := awsURIEncode(k, true)
		if len(vals) == 0 {
			pairs = append(pairs, pair{k: ek, v: ""})
			continue
		}
		for _, v := range vals {
			pairs = append(pairs, pair{k: ek, v: awsURIEncode(v, true)})
		}
	}
	sort.Slice(pairs, func(i, j int) bool {
		if pairs[i].k != pairs[j].k {
			return pairs[i].k < pairs[j].k
		}
		return pairs[i].v < pairs[j].v
	})
	parts := make([]string, len(pairs))
	for i, p := range pairs {
		parts[i] = p.k + "=" + p.v
	}
	return strings.Join(parts, "&")
}

// awsURIEncode implements RFC 3986 percent-encoding per AWS SigV4 rules.
func awsURIEncode(s string, encodeSlash bool) string {
	var b strings.Builder
	b.Grow(len(s))
	const upperHex = "0123456789ABCDEF"
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == '~' || (c == '/' && !encodeSlash) {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(upperHex[c>>4])
			b.WriteByte(upperHex[c&0x0F])
		}
	}
	return b.String()
}
