package s3

import (
	"bytes"
	"encoding/hex"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"testing"
)

func signRequestSigV4(req *http.Request, accessKey, secretKey, region string, body []byte) {
	const amzDate = "20261229T000000Z"
	const credDate = "20261229"
	const service = "s3"

	req.Header.Set("X-Amz-Date", amzDate)
	payloadHash := req.Header.Get("X-Amz-Content-Sha256")
	if payloadHash == "" {
		payloadHash = sha256Hex(body)
		req.Header.Set("X-Amz-Content-Sha256", payloadHash)
	}

	headerNames := []string{"host", "x-amz-content-sha256", "x-amz-date"}
	sort.Strings(headerNames)
	var canonHeaders strings.Builder
	for _, name := range headerNames {
		canonHeaders.WriteString(name)
		canonHeaders.WriteByte(':')
		canonHeaders.WriteString(canonicalHeaderValue(req, name))
		canonHeaders.WriteByte('\n')
	}
	signedHeaders := strings.Join(headerNames, ";")
	canonReq := strings.Join([]string{
		req.Method,
		canonicalURI(req.URL.EscapedPath()),
		canonicalQueryString(req.URL.RawQuery),
		canonHeaders.String(),
		signedHeaders,
		payloadHash,
	}, "\n")

	scope := credDate + "/" + region + "/" + service + "/aws4_request"
	stringToSign := strings.Join([]string{
		"AWS4-HMAC-SHA256",
		amzDate,
		scope,
		sha256Hex([]byte(canonReq)),
	}, "\n")

	kDate := hmacSHA256([]byte("AWS4"+secretKey), credDate)
	kRegion := hmacSHA256(kDate, region)
	kService := hmacSHA256(kRegion, service)
	kSigning := hmacSHA256(kService, "aws4_request")
	sig := hex.EncodeToString(hmacSHA256(kSigning, stringToSign))

	req.Header.Set("Authorization", fmt.Sprintf(
		"AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s",
		accessKey, scope, signedHeaders, sig,
	))
}

func s3ReqSigned(h http.Handler, method, target, accessKey, secretKey string, headers map[string]string, body io.Reader) *httptest.ResponseRecorder {
	var bodyBytes []byte
	if body != nil {
		bodyBytes, _ = io.ReadAll(body)
	}
	req := httptest.NewRequest(method, target, bytes.NewReader(bodyBytes))
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	if accessKey != "" {
		signRequestSigV4(req, accessKey, secretKey, defaultRegion, bodyBytes)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func s3Req(h http.Handler, method, target, accessKey string, headers map[string]string, body io.Reader) *httptest.ResponseRecorder {
	return s3ReqSigned(h, method, target, accessKey, "SKTEST", headers, body)
}

func TestS3AuthBucketsObjectsAndPagination(t *testing.T) {
	svc, err := New(map[string]any{"bucket": "my-bucket", "accessKeyId": "AKTEST", "secretAccessKey": "SKTEST"})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	h := svc.Handler()

	// Auth rejection -> 403 XML.
	unauth := s3Req(h, http.MethodGet, "/my-bucket", "", nil, nil)
	if unauth.Code != 403 || !strings.Contains(unauth.Body.String(), "<Code>AccessDenied</Code>") {
		t.Fatalf("expected 403 AccessDenied, got %d %s", unauth.Code, unauth.Body.String())
	}
	wrongKey := s3Req(h, http.MethodGet, "/my-bucket", "WRONG", nil, nil)
	if wrongKey.Code != 403 || !strings.Contains(wrongKey.Body.String(), "<Code>AccessDenied</Code>") {
		t.Fatalf("expected 403 AccessDenied wrong key, got %d %s", wrongKey.Code, wrongKey.Body.String())
	}
	wrongSecret := s3ReqSigned(h, http.MethodGet, "/my-bucket", "AKTEST", "WRONG_SECRET", nil, nil)
	if wrongSecret.Code != 403 || !strings.Contains(wrongSecret.Body.String(), "<Code>SignatureDoesNotMatch</Code>") {
		t.Fatalf("expected 403 SignatureDoesNotMatch wrong secret, got %d %s", wrongSecret.Code, wrongSecret.Body.String())
	}

	// Missing bucket -> 404.
	if rec := s3Req(h, http.MethodHead, "/my-bucket", "AKTEST", nil, nil); rec.Code != 404 {
		t.Fatalf("expected 404 missing bucket HEAD, got %d", rec.Code)
	}
	if rec := s3Req(h, http.MethodPut, "/my-bucket/a.txt", "AKTEST", nil, strings.NewReader("hi")); rec.Code != 404 || !strings.Contains(rec.Body.String(), "NoSuchBucket") {
		t.Fatalf("expected 404 NoSuchBucket PUT, got %d %s", rec.Code, rec.Body.String())
	}

	// Create bucket.
	if rec := s3Req(h, http.MethodPut, "/my-bucket", "AKTEST", nil, nil); rec.Code != 200 {
		t.Fatalf("expected 200 create bucket, got %d", rec.Code)
	}
	if rec := s3Req(h, http.MethodHead, "/my-bucket", "AKTEST", nil, nil); rec.Code != 200 {
		t.Fatalf("expected 200 head bucket, got %d", rec.Code)
	}

	// Put/Get/Head/If-None-Match with escaped key.
	put1 := s3Req(h, http.MethodPut, "/my-bucket/docs%2Freadme.md", "AKTEST", map[string]string{"Content-Type": "text/markdown"}, strings.NewReader("hello s3"))
	if put1.Code != 200 || put1.Header().Get("ETag") == "" {
		t.Fatalf("put1 failed: %d etag=%q", put1.Code, put1.Header().Get("ETag"))
	}
	if dup := s3Req(h, http.MethodPut, "/my-bucket/docs/readme.md", "AKTEST", map[string]string{"If-None-Match": "*"}, strings.NewReader("overwrite")); dup.Code != 412 || !strings.Contains(dup.Body.String(), "PreconditionFailed") {
		t.Fatalf("expected 412 PreconditionFailed, got %d %s", dup.Code, dup.Body.String())
	}
	get1 := s3Req(h, http.MethodGet, "/my-bucket/docs/readme.md", "AKTEST", nil, nil)
	if get1.Code != 200 || get1.Body.String() != "hello s3" || get1.Header().Get("Content-Type") != "text/markdown" || get1.Header().Get("Last-Modified") == "" {
		t.Fatalf("get1 unexpected: %d body=%q headers=%+v", get1.Code, get1.Body.String(), get1.Header())
	}
	head1 := s3Req(h, http.MethodHead, "/my-bucket/docs/readme.md", "AKTEST", nil, nil)
	if head1.Code != 200 || head1.Header().Get("Content-Length") != "8" {
		t.Fatalf("head1 unexpected: %d len=%q", head1.Code, head1.Header().Get("Content-Length"))
	}

	// aws-chunked upload decoding.
	chunkPayload := []byte("5;chunk-signature=000\r\nhello\r\n0;chunk-signature=000\r\n\r\n")
	chunkPut := s3Req(h, http.MethodPut, "/my-bucket/items/chunked.txt", "AKTEST", map[string]string{
		"Content-Encoding":     "aws-chunked",
		"x-amz-content-sha256": "STREAMING-AWS4-HMAC-SHA256-PAYLOAD",
	}, bytes.NewReader(chunkPayload))
	if chunkPut.Code != 200 {
		t.Fatalf("chunked put failed: %d %s", chunkPut.Code, chunkPut.Body.String())
	}
	chunkGet := s3Req(h, http.MethodGet, "/my-bucket/items/chunked.txt", "AKTEST", nil, nil)
	if chunkGet.Body.String() != "hello" {
		t.Fatalf("expected decoded chunked body 'hello', got %q", chunkGet.Body.String())
	}

	// Pagination.
	for _, k := range []string{"items/a", "items/b", "items/c"} {
		if rec := s3Req(h, http.MethodPut, "/my-bucket/"+k, "AKTEST", nil, strings.NewReader(k)); rec.Code != 200 {
			t.Fatalf("put %s failed: %d", k, rec.Code)
		}
	}
	page1 := s3Req(h, http.MethodGet, "/my-bucket?list-type=2&prefix=items/&max-keys=2", "AKTEST", nil, nil)
	var list1 listBucketResult
	if err := xml.Unmarshal(page1.Body.Bytes(), &list1); err != nil {
		t.Fatalf("unmarshal list1: %v\n%s", err, page1.Body.String())
	}
	if !list1.IsTruncated || len(list1.Contents) != 2 || list1.NextContinuationToken == "" {
		t.Fatalf("unexpected page1: %+v", list1)
	}
	page2 := s3Req(h, http.MethodGet, "/my-bucket?list-type=2&prefix=items/&max-keys=2&continuation-token="+list1.NextContinuationToken, "AKTEST", nil, nil)
	var list2 listBucketResult
	if err := xml.Unmarshal(page2.Body.Bytes(), &list2); err != nil {
		t.Fatalf("unmarshal list2: %v", err)
	}
	if list2.IsTruncated || len(list2.Contents) != 2 {
		t.Fatalf("unexpected page2: %+v", list2)
	}

	// Delete & 404.
	if del := s3Req(h, http.MethodDelete, "/my-bucket/docs/readme.md", "AKTEST", nil, nil); del.Code != 204 {
		t.Fatalf("expected 204 delete, got %d", del.Code)
	}
	if missing := s3Req(h, http.MethodGet, "/my-bucket/docs/readme.md", "AKTEST", nil, nil); missing.Code != 404 || !strings.Contains(missing.Body.String(), "NoSuchKey") {
		t.Fatalf("expected 404 NoSuchKey, got %d %s", missing.Code, missing.Body.String())
	}
}

func TestS3ContentSHA256Mismatch(t *testing.T) {
	svc, err := New(map[string]any{
		"bucket":          "my-bucket",
		"accessKeyId":     "AKTEST",
		"secretAccessKey": "SKTEST",
		"createBucket":    true,
	})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	h := svc.Handler()

	// Sign request over "original", then tamper with the body bytes in transit.
	origBody := []byte("original payload")
	tamperedBody := []byte("tampered payload")
	req := httptest.NewRequest(http.MethodPut, "/my-bucket/signed.txt", bytes.NewReader(origBody))
	signRequestSigV4(req, "AKTEST", "SKTEST", defaultRegion, origBody)
	req.Body = io.NopCloser(bytes.NewReader(tamperedBody))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "<Code>XAmzContentSHA256Mismatch</Code>") {
		t.Fatalf("expected 400 XAmzContentSHA256Mismatch, got %d %s", rec.Code, rec.Body.String())
	}
	if get := s3Req(h, http.MethodGet, "/my-bucket/signed.txt", "AKTEST", nil, nil); get.Code != http.StatusNotFound {
		t.Fatalf("expected tampered object not to be stored, got %d %s", get.Code, get.Body.String())
	}

	// UNSIGNED-PAYLOAD continues to be accepted.
	unsignedRec := s3Req(h, http.MethodPut, "/my-bucket/unsigned.txt", "AKTEST", map[string]string{
		"X-Amz-Content-Sha256": "UNSIGNED-PAYLOAD",
	}, strings.NewReader("unsigned body"))
	if unsignedRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for UNSIGNED-PAYLOAD, got %d %s", unsignedRec.Code, unsignedRec.Body.String())
	}
}
