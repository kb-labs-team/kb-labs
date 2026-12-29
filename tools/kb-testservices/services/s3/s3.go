package s3

import (
	"bufio"
	"bytes"
	"crypto/hmac"
	"crypto/md5"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/kb-labs/kb-testservices/pool"
)

const (
	defaultBucket          = "kb-test-bucket"
	defaultAccessKeyID     = "testaccesskey"
	defaultSecretAccessKey = "testsecretkey"
	defaultRegion          = "us-east-1"
)

type objectRecord struct {
	data         []byte
	etag         string
	contentType  string
	lastModified time.Time
}

// Service implements a path-style S3-compatible object store with SigV4 HMAC-SHA256 verification.
type Service struct {
	bucket          string
	accessKeyID     string
	secretAccessKey string
	region          string

	mu      sync.RWMutex
	buckets map[string]map[string]*objectRecord
}

// New constructs an S3 protocol service from config.
func New(cfg map[string]any) (pool.Service, error) {
	bucket := getString(cfg, "bucket", defaultBucket)
	accessKeyID := getString(cfg, "accessKeyId", defaultAccessKeyID)
	secretAccessKey := getString(cfg, "secretAccessKey", defaultSecretAccessKey)
	region := getString(cfg, "region", defaultRegion)
	createBucket := getBool(cfg, "createBucket", false)

	s := &Service{
		bucket:          bucket,
		accessKeyID:     accessKeyID,
		secretAccessKey: secretAccessKey,
		region:          region,
		buckets:         make(map[string]map[string]*objectRecord),
	}
	if createBucket {
		s.buckets[bucket] = make(map[string]*objectRecord)
	}
	return s, nil
}

func (s *Service) Kind() pool.ServiceKind { return pool.KindS3 }
func (s *Service) Handler() http.Handler  { return http.HandlerFunc(s.serveHTTP) }
func (s *Service) Secrets() []string      { return []string{s.secretAccessKey} }

func (s *Service) Env(baseURL string) map[string]string {
	return map[string]string{
		"S3_ENDPOINT":           baseURL,
		"AWS_ACCESS_KEY_ID":     s.accessKeyID,
		"AWS_SECRET_ACCESS_KEY": s.secretAccessKey,
		"AWS_REGION":            s.region,
		"S3_BUCKET":             s.bucket,
	}
}

func (s *Service) verifySigV4(r *http.Request) (int, string, string) {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if !strings.HasPrefix(auth, "AWS4-HMAC-SHA256 ") {
		return http.StatusForbidden, "AccessDenied", "Access Denied"
	}

	params := parseAuthParams(strings.TrimPrefix(auth, "AWS4-HMAC-SHA256 "))
	credStr := params["Credential"]
	signedHeadersRaw := params["SignedHeaders"]
	sigHex := params["Signature"]
	if credStr == "" || signedHeadersRaw == "" || sigHex == "" {
		return http.StatusForbidden, "AccessDenied", "Access Denied"
	}

	credParts := strings.Split(credStr, "/")
	if len(credParts) != 5 || credParts[4] != "aws4_request" {
		return http.StatusForbidden, "AccessDenied", "Access Denied"
	}
	accessKeyID, credDate, credRegion, credService := credParts[0], credParts[1], credParts[2], credParts[3]
	if subtle.ConstantTimeCompare([]byte(accessKeyID), []byte(s.accessKeyID)) != 1 {
		return http.StatusForbidden, "AccessDenied", "Access Denied"
	}
	if credRegion != s.region || credService != "s3" {
		return http.StatusForbidden, "SignatureDoesNotMatch", "The request signature we calculated does not match the signature you provided."
	}

	amzDate := strings.TrimSpace(r.Header.Get("X-Amz-Date"))
	if amzDate == "" {
		return http.StatusForbidden, "AccessDenied", "Access Denied"
	}

	signedHeaderParts := strings.Split(signedHeadersRaw, ";")
	signedHeaders := make([]string, 0, len(signedHeaderParts))
	var canonHeaders strings.Builder
	for _, h := range signedHeaderParts {
		name := strings.ToLower(strings.TrimSpace(h))
		if name == "" {
			return http.StatusForbidden, "AccessDenied", "Access Denied"
		}
		signedHeaders = append(signedHeaders, name)
		canonHeaders.WriteString(name)
		canonHeaders.WriteByte(':')
		canonHeaders.WriteString(canonicalHeaderValue(r, name))
		canonHeaders.WriteByte('\n')
	}
	signedHeadersStr := strings.Join(signedHeaders, ";")

	payloadHash := strings.TrimSpace(r.Header.Get("X-Amz-Content-Sha256"))
	if payloadHash == "" {
		var bodyBytes []byte
		if r.Body != nil && r.Body != http.NoBody {
			var err error
			bodyBytes, err = io.ReadAll(r.Body)
			if err != nil {
				return http.StatusBadRequest, "IncompleteBody", "Failed to read request body."
			}
			r.Body = io.NopCloser(bytes.NewReader(bodyBytes))
		}
		payloadHash = sha256Hex(bodyBytes)
	} else if payloadHash != "UNSIGNED-PAYLOAD" && !strings.HasPrefix(payloadHash, "STREAMING-") {
		var bodyBytes []byte
		if r.Body != nil && r.Body != http.NoBody {
			var err error
			bodyBytes, err = io.ReadAll(r.Body)
			if err != nil {
				return http.StatusBadRequest, "IncompleteBody", "Failed to read request body."
			}
			r.Body = io.NopCloser(bytes.NewReader(bodyBytes))
		}
		actualHash := sha256Hex(bodyBytes)
		if !strings.EqualFold(actualHash, payloadHash) {
			return http.StatusBadRequest, "XAmzContentSHA256Mismatch", "The provided 'x-amz-content-sha256' header does not match what was computed."
		}
	}

	canonReq := strings.Join([]string{
		r.Method,
		canonicalURI(r.URL.EscapedPath()),
		canonicalQueryString(r.URL.RawQuery),
		canonHeaders.String(),
		signedHeadersStr,
		payloadHash,
	}, "\n")

	scope := strings.Join([]string{credDate, credRegion, credService, "aws4_request"}, "/")
	stringToSign := strings.Join([]string{
		"AWS4-HMAC-SHA256",
		amzDate,
		scope,
		sha256Hex([]byte(canonReq)),
	}, "\n")

	kDate := hmacSHA256([]byte("AWS4"+s.secretAccessKey), credDate)
	kRegion := hmacSHA256(kDate, credRegion)
	kService := hmacSHA256(kRegion, credService)
	kSigning := hmacSHA256(kService, "aws4_request")
	expected := hex.EncodeToString(hmacSHA256(kSigning, stringToSign))

	if !hmac.Equal([]byte(expected), []byte(strings.ToLower(sigHex))) {
		return http.StatusForbidden, "SignatureDoesNotMatch", "The request signature we calculated does not match the signature you provided."
	}
	return 0, "", ""
}

func parseAuthParams(raw string) map[string]string {
	out := make(map[string]string, 3)
	for _, part := range strings.Split(raw, ",") {
		k, v, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok {
			continue
		}
		out[strings.TrimSpace(k)] = strings.TrimSpace(v)
	}
	return out
}

func canonicalURI(escapedPath string) string {
	if escapedPath == "" {
		return "/"
	}
	parts := strings.Split(escapedPath, "/")
	for i, part := range parts {
		unescaped, err := url.PathUnescape(part)
		if err != nil {
			unescaped = part
		}
		parts[i] = awsEncode(unescaped, true)
	}
	out := strings.Join(parts, "/")
	if !strings.HasPrefix(out, "/") {
		out = "/" + out
	}
	return out
}

func canonicalQueryString(rawQuery string) string {
	if rawQuery == "" {
		return ""
	}
	type kv struct{ k, v string }
	pairs := make([]kv, 0)
	for _, part := range strings.Split(rawQuery, "&") {
		if part == "" {
			continue
		}
		rawK, rawV, _ := strings.Cut(part, "=")
		k, err := url.QueryUnescape(rawK)
		if err != nil {
			k = rawK
		}
		v, err := url.QueryUnescape(rawV)
		if err != nil {
			v = rawV
		}
		pairs = append(pairs, kv{k: awsEncode(k, true), v: awsEncode(v, true)})
	}
	sort.Slice(pairs, func(i, j int) bool {
		if pairs[i].k == pairs[j].k {
			return pairs[i].v < pairs[j].v
		}
		return pairs[i].k < pairs[j].k
	})
	encoded := make([]string, len(pairs))
	for i, p := range pairs {
		encoded[i] = p.k + "=" + p.v
	}
	return strings.Join(encoded, "&")
}

func canonicalHeaderValue(r *http.Request, lowerName string) string {
	if lowerName == "host" {
		return collapseSpaces(strings.TrimSpace(r.Host))
	}
	vals := r.Header.Values(lowerName)
	cleaned := make([]string, 0, len(vals))
	for _, v := range vals {
		cleaned = append(cleaned, collapseSpaces(strings.TrimSpace(v)))
	}
	return strings.Join(cleaned, ",")
}

func collapseSpaces(s string) string {
	if s == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(s))
	inSpace := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == ' ' || c == '\t' {
			if !inSpace {
				b.WriteByte(' ')
				inSpace = true
			}
			continue
		}
		inSpace = false
		b.WriteByte(c)
	}
	return b.String()
}

func awsEncode(s string, encodeSlash bool) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == '~' || (c == '/' && !encodeSlash) {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

func hmacSHA256(key []byte, data string) []byte {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(data))
	return mac.Sum(nil)
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func (s *Service) serveHTTP(w http.ResponseWriter, r *http.Request) {
	if status, code, msg := s.verifySigV4(r); status != 0 {
		writeS3Error(w, status, code, msg)
		return
	}

	bucket, key, err := parseBucketAndKey(r.URL.EscapedPath())
	if err != nil || bucket == "" {
		writeS3Error(w, http.StatusBadRequest, "InvalidBucketName", "The specified bucket is not valid.")
		return
	}

	if key == "" {
		s.handleBucket(w, r, bucket)
		return
	}
	s.handleObject(w, r, bucket, key)
}

func (s *Service) handleBucket(w http.ResponseWriter, r *http.Request, bucket string) {
	switch r.Method {
	case http.MethodHead:
		s.mu.RLock()
		_, ok := s.buckets[bucket]
		s.mu.RUnlock()
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusOK)

	case http.MethodPut:
		s.mu.Lock()
		if _, ok := s.buckets[bucket]; !ok {
			s.buckets[bucket] = make(map[string]*objectRecord)
		}
		s.mu.Unlock()
		w.WriteHeader(http.StatusOK)

	case http.MethodGet:
		s.handleListObjects(w, r, bucket)

	default:
		writeS3Error(w, http.StatusMethodNotAllowed, "MethodNotAllowed", "The specified method is not allowed.")
	}
}

type listBucketResult struct {
	XMLName               xml.Name        `xml:"ListBucketResult"`
	Xmlns                 string          `xml:"xmlns,attr"`
	Name                  string          `xml:"Name"`
	Prefix                string          `xml:"Prefix"`
	KeyCount              int             `xml:"KeyCount"`
	MaxKeys               int             `xml:"MaxKeys"`
	IsTruncated           bool            `xml:"IsTruncated"`
	ContinuationToken     string          `xml:"ContinuationToken,omitempty"`
	NextContinuationToken string          `xml:"NextContinuationToken,omitempty"`
	Contents              []objectSummary `xml:"Contents"`
}

type objectSummary struct {
	Key          string `xml:"Key"`
	LastModified string `xml:"LastModified"`
	ETag         string `xml:"ETag"`
	Size         int    `xml:"Size"`
}

func (s *Service) handleListObjects(w http.ResponseWriter, r *http.Request, bucket string) {
	q := r.URL.Query()
	prefix := q.Get("prefix")
	contToken := q.Get("continuation-token")
	maxKeys := 1000
	if raw := q.Get("max-keys"); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed < 0 {
			writeS3Error(w, http.StatusBadRequest, "InvalidArgument", "Argument max-keys must be an integer >= 0.")
			return
		}
		maxKeys = parsed
	}

	s.mu.RLock()
	objs, ok := s.buckets[bucket]
	if !ok {
		s.mu.RUnlock()
		writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "The specified bucket does not exist.")
		return
	}

	keys := make([]string, 0, len(objs))
	for k := range objs {
		if prefix != "" && !strings.HasPrefix(k, prefix) {
			continue
		}
		if contToken != "" && k <= contToken {
			continue
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)

	isTruncated := false
	nextToken := ""
	if len(keys) > maxKeys {
		isTruncated = true
		keys = keys[:maxKeys]
		if len(keys) > 0 {
			nextToken = keys[len(keys)-1]
		}
	}

	contents := make([]objectSummary, 0, len(keys))
	for _, k := range keys {
		rec := objs[k]
		contents = append(contents, objectSummary{
			Key:          k,
			LastModified: rec.lastModified.UTC().Format(time.RFC3339Nano),
			ETag:         rec.etag,
			Size:         len(rec.data),
		})
	}
	s.mu.RUnlock()

	res := listBucketResult{
		Xmlns:                 "http://s3.amazonaws.com/doc/2006-03-01/",
		Name:                  bucket,
		Prefix:                prefix,
		KeyCount:              len(contents),
		MaxKeys:               maxKeys,
		IsTruncated:           isTruncated,
		ContinuationToken:     contToken,
		NextContinuationToken: nextToken,
		Contents:              contents,
	}
	writeXML(w, http.StatusOK, res)
}

func (s *Service) handleObject(w http.ResponseWriter, r *http.Request, bucket, key string) {
	switch r.Method {
	case http.MethodPut:
		raw, err := io.ReadAll(r.Body)
		if err != nil {
			writeS3Error(w, http.StatusBadRequest, "IncompleteBody", "Failed to read request body.")
			return
		}
		data, err := maybeDecodeAWSChunked(r, raw)
		if err != nil {
			writeS3Error(w, http.StatusBadRequest, "InvalidRequest", err.Error())
			return
		}

		sum := md5.Sum(data)
		etag := `"` + hex.EncodeToString(sum[:]) + `"`
		contentType := r.Header.Get("Content-Type")
		if contentType == "" {
			contentType = "application/octet-stream"
		}

		s.mu.Lock()
		objs, ok := s.buckets[bucket]
		if !ok {
			s.mu.Unlock()
			writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "The specified bucket does not exist.")
			return
		}
		if strings.TrimSpace(r.Header.Get("If-None-Match")) == "*" {
			if _, exists := objs[key]; exists {
				s.mu.Unlock()
				writeS3Error(w, http.StatusPreconditionFailed, "PreconditionFailed", "At least one of the pre-conditions you specified did not hold.")
				return
			}
		}
		objs[key] = &objectRecord{
			data:         data,
			etag:         etag,
			contentType:  contentType,
			lastModified: time.Now().UTC(),
		}
		s.mu.Unlock()

		w.Header().Set("ETag", etag)
		w.WriteHeader(http.StatusOK)

	case http.MethodGet:
		s.mu.RLock()
		objs, ok := s.buckets[bucket]
		if !ok {
			s.mu.RUnlock()
			writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "The specified bucket does not exist.")
			return
		}
		rec, exists := objs[key]
		if !exists {
			s.mu.RUnlock()
			writeS3Error(w, http.StatusNotFound, "NoSuchKey", "The specified key does not exist.")
			return
		}
		dataCopy := make([]byte, len(rec.data))
		copy(dataCopy, rec.data)
		etag := rec.etag
		ct := rec.contentType
		lm := rec.lastModified
		s.mu.RUnlock()

		w.Header().Set("ETag", etag)
		w.Header().Set("Content-Type", ct)
		w.Header().Set("Content-Length", strconv.Itoa(len(dataCopy)))
		w.Header().Set("Last-Modified", lm.UTC().Format(http.TimeFormat))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(dataCopy)

	case http.MethodHead:
		s.mu.RLock()
		objs, ok := s.buckets[bucket]
		if !ok {
			s.mu.RUnlock()
			w.WriteHeader(http.StatusNotFound)
			return
		}
		rec, exists := objs[key]
		if !exists {
			s.mu.RUnlock()
			w.WriteHeader(http.StatusNotFound)
			return
		}
		etag := rec.etag
		ct := rec.contentType
		size := len(rec.data)
		lm := rec.lastModified
		s.mu.RUnlock()

		w.Header().Set("ETag", etag)
		w.Header().Set("Content-Type", ct)
		w.Header().Set("Content-Length", strconv.Itoa(size))
		w.Header().Set("Last-Modified", lm.UTC().Format(http.TimeFormat))
		w.WriteHeader(http.StatusOK)

	case http.MethodDelete:
		s.mu.Lock()
		objs, ok := s.buckets[bucket]
		if !ok {
			s.mu.Unlock()
			writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "The specified bucket does not exist.")
			return
		}
		delete(objs, key)
		s.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)

	default:
		writeS3Error(w, http.StatusMethodNotAllowed, "MethodNotAllowed", "The specified method is not allowed.")
	}
}

func parseBucketAndKey(escapedPath string) (string, string, error) {
	trimmed := strings.TrimPrefix(escapedPath, "/")
	if trimmed == "" {
		return "", "", nil
	}
	rawBucket, rawKey, hasKey := strings.Cut(trimmed, "/")
	bucket, err := url.PathUnescape(rawBucket)
	if err != nil {
		return "", "", err
	}
	if !hasKey || rawKey == "" {
		return bucket, "", nil
	}
	key, err := url.PathUnescape(rawKey)
	if err != nil {
		return "", "", err
	}
	return bucket, key, nil
}

func maybeDecodeAWSChunked(r *http.Request, raw []byte) ([]byte, error) {
	ce := strings.ToLower(r.Header.Get("Content-Encoding"))
	sha := r.Header.Get("x-amz-content-sha256")
	if !strings.Contains(ce, "aws-chunked") && sha != "STREAMING-AWS4-HMAC-SHA256-PAYLOAD" {
		return raw, nil
	}
	br := bufio.NewReader(bytes.NewReader(raw))
	var out bytes.Buffer
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			if err == io.EOF && strings.TrimSpace(line) == "" {
				break
			}
			return nil, fmt.Errorf("malformed aws-chunked payload")
		}
		line = strings.TrimRight(line, "\r\n")
		sizeHex, _, _ := strings.Cut(line, ";")
		n, err := strconv.ParseInt(strings.TrimSpace(sizeHex), 16, 64)
		if err != nil || n < 0 {
			return nil, fmt.Errorf("invalid aws-chunked length %q", sizeHex)
		}
		if n == 0 {
			break
		}
		if _, err := io.CopyN(&out, br, n); err != nil {
			return nil, fmt.Errorf("truncated aws-chunked payload")
		}
		// Consume trailing CRLF after chunk payload.
		crlf := make([]byte, 2)
		if _, err := io.ReadFull(br, crlf); err != nil {
			return nil, fmt.Errorf("missing chunk CRLF")
		}
	}
	return out.Bytes(), nil
}

type s3Error struct {
	XMLName xml.Name `xml:"Error"`
	Code    string   `xml:"Code"`
	Message string   `xml:"Message"`
}

func writeS3Error(w http.ResponseWriter, status int, code, message string) {
	writeXML(w, status, s3Error{Code: code, Message: message})
}

func writeXML(w http.ResponseWriter, status int, payload any) {
	body, _ := xml.Marshal(payload)
	w.Header().Set("Content-Type", "application/xml")
	w.WriteHeader(status)
	_, _ = w.Write([]byte(xml.Header))
	_, _ = w.Write(body)
}

func getString(cfg map[string]any, key, fallback string) string {
	if cfg == nil {
		return fallback
	}
	if v, ok := cfg[key].(string); ok && v != "" {
		return v
	}
	return fallback
}

func getBool(cfg map[string]any, key string, fallback bool) bool {
	if cfg == nil {
		return fallback
	}
	if v, ok := cfg[key].(bool); ok {
		return v
	}
	return fallback
}
