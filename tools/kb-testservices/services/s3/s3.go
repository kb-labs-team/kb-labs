package s3

import (
	"bufio"
	"bytes"
	"crypto/hmac"
	"crypto/md5"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"io"
	"maps"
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

type versioningStatus string

const (
	versioningDisabled  versioningStatus = "disabled"
	versioningEnabled   versioningStatus = "enabled"
	versioningSuspended versioningStatus = "suspended"
)

type objectRecord struct {
	versionID    string
	data         []byte
	etag         string
	contentType  string
	lastModified time.Time
	deleteMarker bool
}

type bucketState struct {
	versioning versioningStatus
	nextVer    int64
	// objects stores version stacks ordered oldest -> newest (last element is latest).
	objects map[string][]*objectRecord
}

func newBucketState() *bucketState {
	return &bucketState{
		versioning: versioningDisabled,
		objects:    make(map[string][]*objectRecord),
	}
}

type s3Stats struct {
	TotalRequests int64            `json:"totalRequests"`
	PutCount      int64            `json:"putCount"`
	CopyCount     int64            `json:"copyCount"`
	GetCount      int64            `json:"getCount"`
	HeadCount     int64            `json:"headCount"`
	DeleteCount   int64            `json:"deleteCount"`
	ListCount     int64            `json:"listCount"`
	FaultsApplied int64            `json:"faultsApplied"`
	ByMethod      map[string]int64 `json:"byMethod"`
	ByKey         map[string]int64 `json:"byKey"`
}

func newS3Stats() s3Stats {
	return s3Stats{
		ByMethod: make(map[string]int64),
		ByKey:    make(map[string]int64),
	}
}

type s3FaultRule struct {
	Method    string `json:"method"`
	Bucket    string `json:"bucket"`
	Key       string `json:"key"`
	VersionID string `json:"versionId"`
	Status    int    `json:"status"`
	Code      string `json:"code"`
	Message   string `json:"message"`
	Count     int    `json:"count"`
	Remaining int    `json:"remaining"`
}

// Service implements a path-style S3-compatible object store with SigV4 HMAC-SHA256 verification.
type Service struct {
	bucket          string
	accessKeyID     string
	secretAccessKey string
	region          string

	mu      sync.RWMutex
	buckets map[string]*bucketState
	stats   s3Stats
	faults  []s3FaultRule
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
		buckets:         make(map[string]*bucketState),
		stats:           newS3Stats(),
	}
	if createBucket {
		s.buckets[bucket] = newBucketState()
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
	if strings.HasPrefix(r.URL.Path, "/_control/") {
		s.handleControl(w, r)
		return
	}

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

func (s *Service) handleControl(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/_control/stats":
		if r.Method != http.MethodGet {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
			return
		}
		s.mu.RLock()
		byMethod := make(map[string]int64, len(s.stats.ByMethod))
		maps.Copy(byMethod, s.stats.ByMethod)
		byKey := make(map[string]int64, len(s.stats.ByKey))
		maps.Copy(byKey, s.stats.ByKey)
		snap := s3Stats{
			TotalRequests: s.stats.TotalRequests,
			PutCount:      s.stats.PutCount,
			CopyCount:     s.stats.CopyCount,
			GetCount:      s.stats.GetCount,
			HeadCount:     s.stats.HeadCount,
			DeleteCount:   s.stats.DeleteCount,
			ListCount:     s.stats.ListCount,
			FaultsApplied: s.stats.FaultsApplied,
			ByMethod:      byMethod,
			ByKey:         byKey,
		}
		s.mu.RUnlock()
		writeJSON(w, http.StatusOK, snap)

	case "/_control/reset":
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
			return
		}
		s.mu.Lock()
		s.stats = newS3Stats()
		s.faults = nil
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]bool{"reset": true})

	case "/_control/fault":
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
			return
		}
		var rule s3FaultRule
		if err := json.NewDecoder(r.Body).Decode(&rule); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
			return
		}
		if rule.Method == "" {
			rule.Method = http.MethodDelete
		} else {
			rule.Method = strings.ToUpper(strings.TrimSpace(rule.Method))
		}
		if rule.Status <= 0 {
			rule.Status = http.StatusInternalServerError
		}
		if rule.Code == "" {
			rule.Code = "InternalError"
		}
		if rule.Message == "" {
			rule.Message = "We encountered an internal error. Please try again."
		}
		if rule.Count <= 0 {
			rule.Count = 1
		}
		rule.Remaining = rule.Count

		s.mu.Lock()
		s.faults = append(s.faults, rule)
		total := len(s.faults)
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"added": true, "rules": total, "rule": rule})

	case "/_control/s3/versioning":
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
			return
		}
		var req struct {
			Bucket string `json:"bucket"`
			Status string `json:"status"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
			return
		}
		bucket := req.Bucket
		if bucket == "" {
			bucket = s.bucket
		}
		var st versioningStatus
		switch strings.ToLower(strings.TrimSpace(req.Status)) {
		case string(versioningDisabled):
			st = versioningDisabled
		case string(versioningEnabled):
			st = versioningEnabled
		case string(versioningSuspended):
			st = versioningSuspended
		default:
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "status must be disabled, enabled, or suspended"})
			return
		}
		s.mu.Lock()
		b, ok := s.buckets[bucket]
		if !ok {
			s.mu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "bucket not found"})
			return
		}
		b.versioning = st
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]string{"bucket": bucket, "status": string(st)})

	default:
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "unknown control endpoint"})
	}
}

func (s *Service) handleBucket(w http.ResponseWriter, r *http.Request, bucket string) {
	if _, hasVersioning := r.URL.Query()["versioning"]; hasVersioning {
		s.handleBucketVersioning(w, r, bucket)
		return
	}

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
			s.buckets[bucket] = newBucketState()
		}
		s.mu.Unlock()
		w.WriteHeader(http.StatusOK)

	case http.MethodGet:
		s.handleListObjects(w, r, bucket)

	default:
		writeS3Error(w, http.StatusMethodNotAllowed, "MethodNotAllowed", "The specified method is not allowed.")
	}
}

type versioningConfiguration struct {
	XMLName xml.Name `xml:"VersioningConfiguration"`
	Xmlns   string   `xml:"xmlns,attr,omitempty"`
	Status  string   `xml:"Status,omitempty"`
}

func (s *Service) handleBucketVersioning(w http.ResponseWriter, r *http.Request, bucket string) {
	switch r.Method {
	case http.MethodGet:
		s.mu.RLock()
		b, ok := s.buckets[bucket]
		var st versioningStatus
		if ok {
			st = b.versioning
		}
		s.mu.RUnlock()
		if !ok {
			writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "The specified bucket does not exist.")
			return
		}
		cfg := versioningConfiguration{
			Xmlns: "http://s3.amazonaws.com/doc/2006-03-01/",
		}
		switch st {
		case versioningEnabled:
			cfg.Status = "Enabled"
		case versioningSuspended:
			cfg.Status = "Suspended"
		}
		writeXML(w, http.StatusOK, cfg)

	case http.MethodPut:
		body, err := io.ReadAll(r.Body)
		if err != nil {
			writeS3Error(w, http.StatusBadRequest, "IncompleteBody", "Failed to read request body.")
			return
		}
		var cfg versioningConfiguration
		if err := xml.Unmarshal(body, &cfg); err != nil {
			writeS3Error(w, http.StatusBadRequest, "MalformedXML", "The XML you provided was not well-formed.")
			return
		}
		var st versioningStatus
		switch cfg.Status {
		case "Enabled":
			st = versioningEnabled
		case "Suspended":
			st = versioningSuspended
		default:
			writeS3Error(w, http.StatusBadRequest, "IllegalVersioningConfigurationException", "The versioning configuration specified in the request is invalid.")
			return
		}
		s.mu.Lock()
		b, ok := s.buckets[bucket]
		if !ok {
			s.mu.Unlock()
			writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "The specified bucket does not exist.")
			return
		}
		b.versioning = st
		s.mu.Unlock()
		w.WriteHeader(http.StatusOK)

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

	s.mu.Lock()
	s.stats.TotalRequests++
	s.stats.ListCount++
	s.stats.ByMethod["LIST"]++
	b, ok := s.buckets[bucket]
	if !ok {
		s.mu.Unlock()
		writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "The specified bucket does not exist.")
		return
	}

	keys := make([]string, 0, len(b.objects))
	for k, versions := range b.objects {
		if len(versions) == 0 || versions[len(versions)-1].deleteMarker {
			continue
		}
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
		versions := b.objects[k]
		rec := versions[len(versions)-1]
		contents = append(contents, objectSummary{
			Key:          k,
			LastModified: rec.lastModified.UTC().Format(time.RFC3339Nano),
			ETag:         rec.etag,
			Size:         len(rec.data),
		})
	}
	s.mu.Unlock()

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

type copyObjectResult struct {
	XMLName      xml.Name `xml:"CopyObjectResult"`
	Xmlns        string   `xml:"xmlns,attr"`
	ETag         string   `xml:"ETag"`
	LastModified string   `xml:"LastModified"`
}

func (s *Service) matchFaultLocked(method, bucket, key, versionID string) (s3FaultRule, bool) {
	for i := range s.faults {
		f := &s.faults[i]
		if f.Remaining <= 0 {
			continue
		}
		if !strings.EqualFold(f.Method, method) {
			continue
		}
		if f.Bucket != "" && f.Bucket != bucket {
			continue
		}
		if f.Key != "" && f.Key != key {
			continue
		}
		if f.VersionID != "" && f.VersionID != versionID {
			continue
		}
		f.Remaining--
		matched := *f
		if f.Remaining == 0 {
			s.faults = append(s.faults[:i], s.faults[i+1:]...)
		}
		s.stats.FaultsApplied++
		return matched, true
	}
	return s3FaultRule{}, false
}

func (s *Service) recordObjectStatLocked(method, key string, isCopy bool) {
	s.stats.TotalRequests++
	s.stats.ByMethod[method]++
	s.stats.ByKey[key]++
	switch method {
	case http.MethodPut:
		if isCopy {
			s.stats.CopyCount++
		} else {
			s.stats.PutCount++
		}
	case http.MethodGet:
		s.stats.GetCount++
	case http.MethodHead:
		s.stats.HeadCount++
	case http.MethodDelete:
		s.stats.DeleteCount++
	}
}

func putVersionLocked(b *bucketState, key string, rec *objectRecord) string {
	switch b.versioning {
	case versioningEnabled:
		b.nextVer++
		rec.versionID = fmt.Sprintf("v%d", b.nextVer)
		b.objects[key] = append(b.objects[key], rec)
	case versioningSuspended:
		rec.versionID = "null"
		existing := b.objects[key]
		filtered := make([]*objectRecord, 0, len(existing)+1)
		for _, v := range existing {
			if v.versionID != "null" {
				filtered = append(filtered, v)
			}
		}
		b.objects[key] = append(filtered, rec)
	default:
		rec.versionID = ""
		b.objects[key] = []*objectRecord{rec}
	}
	return rec.versionID
}

func latestRecord(versions []*objectRecord) (*objectRecord, bool) {
	if len(versions) == 0 {
		return nil, false
	}
	return versions[len(versions)-1], true
}

func findVersionRecord(versions []*objectRecord, versionID string) (*objectRecord, int) {
	for i := len(versions) - 1; i >= 0; i-- {
		if versions[i].versionID == versionID {
			return versions[i], i
		}
	}
	return nil, -1
}

func etagMatches(header, targetETag string) bool {
	if strings.TrimSpace(header) == "" {
		return true
	}
	norm := func(s string) string {
		s = strings.TrimSpace(s)
		s = strings.TrimPrefix(s, "W/")
		return strings.Trim(s, `"`)
	}
	target := norm(targetETag)
	for _, part := range strings.Split(header, ",") {
		cand := strings.TrimSpace(part)
		if cand == "*" {
			return true
		}
		if norm(cand) == target {
			return true
		}
	}
	return false
}

func parseCopySource(raw string) (bucket, key, versionID string, err error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", "", "", err
	}
	b, k, err := parseBucketAndKey(u.EscapedPath())
	if err != nil || b == "" || k == "" {
		return "", "", "", fmt.Errorf("invalid x-amz-copy-source")
	}
	return b, k, u.Query().Get("versionId"), nil
}

func (s *Service) handleObject(w http.ResponseWriter, r *http.Request, bucket, key string) {
	versionID := r.URL.Query().Get("versionId")
	copySource := strings.TrimSpace(r.Header.Get("X-Amz-Copy-Source"))
	isCopy := r.Method == http.MethodPut && copySource != ""

	switch r.Method {
	case http.MethodPut:
		var data []byte
		var contentType string
		var srcBucket, srcKey, srcVersionID string
		var err error

		if isCopy {
			srcBucket, srcKey, srcVersionID, err = parseCopySource(copySource)
			if err != nil {
				writeS3Error(w, http.StatusBadRequest, "InvalidArgument", "Invalid x-amz-copy-source header.")
				return
			}
		} else {
			raw, readErr := io.ReadAll(r.Body)
			if readErr != nil {
				writeS3Error(w, http.StatusBadRequest, "IncompleteBody", "Failed to read request body.")
				return
			}
			data, err = maybeDecodeAWSChunked(r, raw)
			if err != nil {
				writeS3Error(w, http.StatusBadRequest, "InvalidRequest", err.Error())
				return
			}
			contentType = r.Header.Get("Content-Type")
			if contentType == "" {
				contentType = "application/octet-stream"
			}
		}

		s.mu.Lock()
		s.recordObjectStatLocked(http.MethodPut, key, isCopy)
		if fault, ok := s.matchFaultLocked(http.MethodPut, bucket, key, versionID); ok {
			s.mu.Unlock()
			writeS3Error(w, fault.Status, fault.Code, fault.Message)
			return
		}
		destBucket, ok := s.buckets[bucket]
		if !ok {
			s.mu.Unlock()
			writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "The specified bucket does not exist.")
			return
		}

		if isCopy {
			sb, ok := s.buckets[srcBucket]
			if !ok {
				s.mu.Unlock()
				writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "The specified source bucket does not exist.")
				return
			}
			versions := sb.objects[srcKey]
			var srcRec *objectRecord
			if srcVersionID != "" {
				srcRec, _ = findVersionRecord(versions, srcVersionID)
				if srcRec == nil || srcRec.deleteMarker {
					s.mu.Unlock()
					writeS3Error(w, http.StatusNotFound, "NoSuchVersion", "The specified version does not exist.")
					return
				}
			} else {
				var exists bool
				srcRec, exists = latestRecord(versions)
				if !exists || srcRec.deleteMarker {
					s.mu.Unlock()
					writeS3Error(w, http.StatusNotFound, "NoSuchKey", "The specified key does not exist.")
					return
				}
			}
			data = make([]byte, len(srcRec.data))
			copy(data, srcRec.data)
			contentType = srcRec.contentType
			if strings.EqualFold(r.Header.Get("X-Amz-Metadata-Directive"), "REPLACE") {
				if ct := r.Header.Get("Content-Type"); ct != "" {
					contentType = ct
				}
			}
		}

		curRec, hasCur := latestRecord(destBucket.objects[key])
		hasLive := hasCur && !curRec.deleteMarker

		if strings.TrimSpace(r.Header.Get("If-None-Match")) == "*" && hasLive {
			s.mu.Unlock()
			writeS3Error(w, http.StatusPreconditionFailed, "PreconditionFailed", "At least one of the pre-conditions you specified did not hold.")
			return
		}
		if ifMatch := r.Header.Get("If-Match"); strings.TrimSpace(ifMatch) != "" {
			if !hasLive || !etagMatches(ifMatch, curRec.etag) {
				s.mu.Unlock()
				writeS3Error(w, http.StatusPreconditionFailed, "PreconditionFailed", "At least one of the pre-conditions you specified did not hold.")
				return
			}
		}

		sum := md5.Sum(data)
		etag := `"` + hex.EncodeToString(sum[:]) + `"`
		now := time.Now().UTC()
		rec := &objectRecord{
			data:         data,
			etag:         etag,
			contentType:  contentType,
			lastModified: now,
		}
		assignedVID := putVersionLocked(destBucket, key, rec)
		s.mu.Unlock()

		if assignedVID != "" {
			w.Header().Set("x-amz-version-id", assignedVID)
		}
		if isCopy {
			writeXML(w, http.StatusOK, copyObjectResult{
				Xmlns:        "http://s3.amazonaws.com/doc/2006-03-01/",
				ETag:         etag,
				LastModified: now.Format(time.RFC3339Nano),
			})
			return
		}
		w.Header().Set("ETag", etag)
		w.WriteHeader(http.StatusOK)

	case http.MethodGet:
		s.mu.Lock()
		s.recordObjectStatLocked(http.MethodGet, key, false)
		if fault, ok := s.matchFaultLocked(http.MethodGet, bucket, key, versionID); ok {
			s.mu.Unlock()
			writeS3Error(w, fault.Status, fault.Code, fault.Message)
			return
		}
		b, ok := s.buckets[bucket]
		if !ok {
			s.mu.Unlock()
			writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "The specified bucket does not exist.")
			return
		}
		versions := b.objects[key]
		var rec *objectRecord
		if versionID != "" {
			rec, _ = findVersionRecord(versions, versionID)
			if rec == nil {
				s.mu.Unlock()
				writeS3Error(w, http.StatusNotFound, "NoSuchVersion", "The specified version does not exist.")
				return
			}
		} else {
			var exists bool
			rec, exists = latestRecord(versions)
			if !exists {
				s.mu.Unlock()
				writeS3Error(w, http.StatusNotFound, "NoSuchKey", "The specified key does not exist.")
				return
			}
		}
		if rec.deleteMarker {
			dmVID := rec.versionID
			s.mu.Unlock()
			w.Header().Set("x-amz-delete-marker", "true")
			if dmVID != "" {
				w.Header().Set("x-amz-version-id", dmVID)
			}
			writeS3Error(w, http.StatusNotFound, "NoSuchKey", "The specified key does not exist.")
			return
		}
		dataCopy := make([]byte, len(rec.data))
		copy(dataCopy, rec.data)
		etag := rec.etag
		ct := rec.contentType
		lm := rec.lastModified
		vid := rec.versionID
		s.mu.Unlock()

		w.Header().Set("ETag", etag)
		w.Header().Set("Content-Type", ct)
		w.Header().Set("Content-Length", strconv.Itoa(len(dataCopy)))
		w.Header().Set("Last-Modified", lm.UTC().Format(http.TimeFormat))
		if vid != "" {
			w.Header().Set("x-amz-version-id", vid)
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(dataCopy)

	case http.MethodHead:
		s.mu.Lock()
		s.recordObjectStatLocked(http.MethodHead, key, false)
		if fault, ok := s.matchFaultLocked(http.MethodHead, bucket, key, versionID); ok {
			s.mu.Unlock()
			w.WriteHeader(fault.Status)
			return
		}
		b, ok := s.buckets[bucket]
		if !ok {
			s.mu.Unlock()
			w.WriteHeader(http.StatusNotFound)
			return
		}
		versions := b.objects[key]
		var rec *objectRecord
		if versionID != "" {
			rec, _ = findVersionRecord(versions, versionID)
		} else {
			rec, _ = latestRecord(versions)
		}
		if rec == nil {
			s.mu.Unlock()
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if rec.deleteMarker {
			dmVID := rec.versionID
			s.mu.Unlock()
			w.Header().Set("x-amz-delete-marker", "true")
			if dmVID != "" {
				w.Header().Set("x-amz-version-id", dmVID)
			}
			w.WriteHeader(http.StatusNotFound)
			return
		}
		etag := rec.etag
		ct := rec.contentType
		size := len(rec.data)
		lm := rec.lastModified
		vid := rec.versionID
		s.mu.Unlock()

		w.Header().Set("ETag", etag)
		w.Header().Set("Content-Type", ct)
		w.Header().Set("Content-Length", strconv.Itoa(size))
		w.Header().Set("Last-Modified", lm.UTC().Format(http.TimeFormat))
		if vid != "" {
			w.Header().Set("x-amz-version-id", vid)
		}
		w.WriteHeader(http.StatusOK)

	case http.MethodDelete:
		s.mu.Lock()
		s.recordObjectStatLocked(http.MethodDelete, key, false)
		if fault, ok := s.matchFaultLocked(http.MethodDelete, bucket, key, versionID); ok {
			s.mu.Unlock()
			writeS3Error(w, fault.Status, fault.Code, fault.Message)
			return
		}
		b, ok := s.buckets[bucket]
		if !ok {
			s.mu.Unlock()
			writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "The specified bucket does not exist.")
			return
		}

		versions := b.objects[key]
		if ifMatch := r.Header.Get("If-Match"); strings.TrimSpace(ifMatch) != "" {
			var target *objectRecord
			if versionID != "" {
				target, _ = findVersionRecord(versions, versionID)
			} else {
				target, _ = latestRecord(versions)
			}
			if target == nil || target.deleteMarker || !etagMatches(ifMatch, target.etag) {
				s.mu.Unlock()
				writeS3Error(w, http.StatusPreconditionFailed, "PreconditionFailed", "At least one of the pre-conditions you specified did not hold.")
				return
			}
		}

		if versionID != "" {
			target, idx := findVersionRecord(versions, versionID)
			if target == nil {
				s.mu.Unlock()
				w.WriteHeader(http.StatusNoContent)
				return
			}
			isDM := target.deleteMarker
			removedVID := target.versionID
			updated := append(versions[:idx], versions[idx+1:]...)
			if len(updated) == 0 {
				delete(b.objects, key)
			} else {
				b.objects[key] = updated
			}
			s.mu.Unlock()
			if removedVID != "" {
				w.Header().Set("x-amz-version-id", removedVID)
			}
			if isDM {
				w.Header().Set("x-amz-delete-marker", "true")
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}

		switch b.versioning {
		case versioningEnabled:
			b.nextVer++
			dmVID := fmt.Sprintf("v%d", b.nextVer)
			b.objects[key] = append(versions, &objectRecord{
				versionID:    dmVID,
				lastModified: time.Now().UTC(),
				deleteMarker: true,
			})
			s.mu.Unlock()
			w.Header().Set("x-amz-version-id", dmVID)
			w.Header().Set("x-amz-delete-marker", "true")
			w.WriteHeader(http.StatusNoContent)
			return

		case versioningSuspended:
			filtered := make([]*objectRecord, 0, len(versions)+1)
			for _, v := range versions {
				if v.versionID != "null" {
					filtered = append(filtered, v)
				}
			}
			filtered = append(filtered, &objectRecord{
				versionID:    "null",
				lastModified: time.Now().UTC(),
				deleteMarker: true,
			})
			b.objects[key] = filtered
			s.mu.Unlock()
			w.Header().Set("x-amz-version-id", "null")
			w.Header().Set("x-amz-delete-marker", "true")
			w.WriteHeader(http.StatusNoContent)
			return

		default:
			delete(b.objects, key)
			s.mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
			return
		}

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

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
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
