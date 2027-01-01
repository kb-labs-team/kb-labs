package s3

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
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

func TestS3VersioningDisabledEnabledSuspendedAndCopy(t *testing.T) {
	svc, err := New(map[string]any{
		"bucket":          "ver-bucket",
		"accessKeyId":     "AKTEST",
		"secretAccessKey": "SKTEST",
		"createBucket":    true,
	})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	h := svc.Handler()

	// Default disabled: no Status in GET ?versioning, no x-amz-version-id on PUT/GET/HEAD.
	getVer0 := s3Req(h, http.MethodGet, "/ver-bucket?versioning", "AKTEST", nil, nil)
	if getVer0.Code != http.StatusOK || strings.Contains(getVer0.Body.String(), "<Status>") {
		t.Fatalf("expected disabled versioning XML without Status, got %d %s", getVer0.Code, getVer0.Body.String())
	}
	putDis := s3Req(h, http.MethodPut, "/ver-bucket/doc.txt", "AKTEST", nil, strings.NewReader("disabled-body"))
	if putDis.Code != http.StatusOK || putDis.Header().Get("x-amz-version-id") != "" {
		t.Fatalf("expected no version id under disabled, got %d vid=%q", putDis.Code, putDis.Header().Get("x-amz-version-id"))
	}
	headDis := s3Req(h, http.MethodHead, "/ver-bucket/doc.txt", "AKTEST", nil, nil)
	if headDis.Code != http.StatusOK || headDis.Header().Get("x-amz-version-id") != "" {
		t.Fatalf("expected no version id on HEAD under disabled, got %d vid=%q", headDis.Code, headDis.Header().Get("x-amz-version-id"))
	}

	// Enable via S3 XML PUT /:bucket?versioning.
	enableXML := `<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Enabled</Status></VersioningConfiguration>`
	if rec := s3Req(h, http.MethodPut, "/ver-bucket?versioning", "AKTEST", nil, strings.NewReader(enableXML)); rec.Code != http.StatusOK {
		t.Fatalf("enable versioning failed: %d %s", rec.Code, rec.Body.String())
	}
	getVer1 := s3Req(h, http.MethodGet, "/ver-bucket?versioning", "AKTEST", nil, nil)
	if getVer1.Code != http.StatusOK || !strings.Contains(getVer1.Body.String(), "<Status>Enabled</Status>") {
		t.Fatalf("expected Enabled versioning XML, got %d %s", getVer1.Code, getVer1.Body.String())
	}

	// PUT v1 and v2; verify monotonic distinct version IDs.
	p1 := s3Req(h, http.MethodPut, "/ver-bucket/file.bin", "AKTEST", nil, strings.NewReader("first"))
	v1 := p1.Header().Get("x-amz-version-id")
	p2 := s3Req(h, http.MethodPut, "/ver-bucket/file.bin", "AKTEST", nil, strings.NewReader("second-longer"))
	v2 := p2.Header().Get("x-amz-version-id")
	if v1 == "" || v2 == "" || v1 == v2 {
		t.Fatalf("expected distinct non-empty version IDs, got v1=%q v2=%q", v1, v2)
	}

	// COPY emits monotonic version ID and copies latest bytes.
	cpRec := s3Req(h, http.MethodPut, "/ver-bucket/copied.bin", "AKTEST", map[string]string{
		"X-Amz-Copy-Source": "/ver-bucket/file.bin",
	}, nil)
	vCopy := cpRec.Header().Get("x-amz-version-id")
	if cpRec.Code != http.StatusOK || vCopy == "" || vCopy == v1 || vCopy == v2 {
		t.Fatalf("unexpected COPY response: %d vid=%q body=%s", cpRec.Code, vCopy, cpRec.Body.String())
	}
	if got := s3Req(h, http.MethodGet, "/ver-bucket/copied.bin", "AKTEST", nil, nil); got.Body.String() != "second-longer" || got.Header().Get("x-amz-version-id") != vCopy {
		t.Fatalf("unexpected copied GET: %d body=%q vid=%q", got.Code, got.Body.String(), got.Header().Get("x-amz-version-id"))
	}

	// GET specific version v1 and latest v2.
	if g1 := s3Req(h, http.MethodGet, "/ver-bucket/file.bin?versionId="+v1, "AKTEST", nil, nil); g1.Code != http.StatusOK || g1.Body.String() != "first" || g1.Header().Get("x-amz-version-id") != v1 {
		t.Fatalf("unexpected GET v1: %d body=%q vid=%q", g1.Code, g1.Body.String(), g1.Header().Get("x-amz-version-id"))
	}

	// DELETE ?versionId=v2 removes ONLY v2; HEAD returns 200 with v1 and Content-Length=5.
	if d2 := s3Req(h, http.MethodDelete, "/ver-bucket/file.bin?versionId="+v2, "AKTEST", nil, nil); d2.Code != http.StatusNoContent {
		t.Fatalf("delete v2 failed: %d", d2.Code)
	}
	hAfter := s3Req(h, http.MethodHead, "/ver-bucket/file.bin", "AKTEST", nil, nil)
	if hAfter.Code != http.StatusOK || hAfter.Header().Get("x-amz-version-id") != v1 || hAfter.Header().Get("Content-Length") != "5" {
		t.Fatalf("expected HEAD 200 v1 len=5 after deleting v2, got %d vid=%q len=%q", hAfter.Code, hAfter.Header().Get("x-amz-version-id"), hAfter.Header().Get("Content-Length"))
	}

	// Unversioned DELETE creates a delete marker: unversioned GET/HEAD 404, List hides key, ?versionId=v1 still readable.
	dmRec := s3Req(h, http.MethodDelete, "/ver-bucket/file.bin", "AKTEST", nil, nil)
	if dmRec.Code != http.StatusNoContent || dmRec.Header().Get("x-amz-delete-marker") != "true" {
		t.Fatalf("expected delete marker response, got %d headers=%+v", dmRec.Code, dmRec.Header())
	}
	hDM := s3Req(h, http.MethodHead, "/ver-bucket/file.bin", "AKTEST", nil, nil)
	if hDM.Code != http.StatusNotFound || hDM.Header().Get("x-amz-delete-marker") != "true" {
		t.Fatalf("expected 404 delete marker on HEAD, got %d headers=%+v", hDM.Code, hDM.Header())
	}
	if gV1 := s3Req(h, http.MethodGet, "/ver-bucket/file.bin?versionId="+v1, "AKTEST", nil, nil); gV1.Code != http.StatusOK || gV1.Body.String() != "first" {
		t.Fatalf("expected v1 still readable after delete marker, got %d %q", gV1.Code, gV1.Body.String())
	}
	listRec := s3Req(h, http.MethodGet, "/ver-bucket?prefix=file.bin", "AKTEST", nil, nil)
	if strings.Contains(listRec.Body.String(), "<Key>file.bin</Key>") {
		t.Fatalf("expected deleted key hidden from list, got %s", listRec.Body.String())
	}

	// Switch to suspended via /_control/s3/versioning without SigV4.
	suspReq := httptest.NewRequest(http.MethodPost, "/_control/s3/versioning", strings.NewReader(`{"bucket":"ver-bucket","status":"suspended"}`))
	suspRec := httptest.NewRecorder()
	h.ServeHTTP(suspRec, suspReq)
	if suspRec.Code != http.StatusOK {
		t.Fatalf("control versioning suspended failed: %d %s", suspRec.Code, suspRec.Body.String())
	}

	// Under suspended, PUT emits literal "null" and overwrites the "null" slot.
	sp1 := s3Req(h, http.MethodPut, "/ver-bucket/file.bin", "AKTEST", nil, strings.NewReader("null-one"))
	if sp1.Code != http.StatusOK || sp1.Header().Get("x-amz-version-id") != "null" {
		t.Fatalf("expected version id 'null', got %d vid=%q", sp1.Code, sp1.Header().Get("x-amz-version-id"))
	}
	sp2 := s3Req(h, http.MethodPut, "/ver-bucket/file.bin", "AKTEST", nil, strings.NewReader("null-two"))
	if sp2.Code != http.StatusOK || sp2.Header().Get("x-amz-version-id") != "null" {
		t.Fatalf("expected overwritten version id 'null', got %d vid=%q", sp2.Code, sp2.Header().Get("x-amz-version-id"))
	}
	sg := s3Req(h, http.MethodGet, "/ver-bucket/file.bin?versionId=null", "AKTEST", nil, nil)
	if sg.Code != http.StatusOK || sg.Body.String() != "null-two" || sg.Header().Get("x-amz-version-id") != "null" {
		t.Fatalf("expected overwritten null slot body 'null-two', got %d %q vid=%q", sg.Code, sg.Body.String(), sg.Header().Get("x-amz-version-id"))
	}
	// Earlier enabled v1 stays intact.
	if gV1 := s3Req(h, http.MethodGet, "/ver-bucket/file.bin?versionId="+v1, "AKTEST", nil, nil); gV1.Code != http.StatusOK || gV1.Body.String() != "first" {
		t.Fatalf("expected v1 intact under suspended, got %d %q", gV1.Code, gV1.Body.String())
	}
}

func TestS3IfMatchAndControlFaultsStatsReset(t *testing.T) {
	svc, err := New(map[string]any{
		"bucket":          "ctl-bucket",
		"accessKeyId":     "AKTEST",
		"secretAccessKey": "SKTEST",
		"createBucket":    true,
	})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	h := svc.Handler()

	// If-Match on missing object -> 412.
	if rec := s3Req(h, http.MethodPut, "/ctl-bucket/item.txt", "AKTEST", map[string]string{"If-Match": `"abc"`}, strings.NewReader("x")); rec.Code != http.StatusPreconditionFailed {
		t.Fatalf("expected 412 If-Match missing, got %d %s", rec.Code, rec.Body.String())
	}

	put1 := s3Req(h, http.MethodPut, "/ctl-bucket/item.txt", "AKTEST", nil, strings.NewReader("v1"))
	etag1 := put1.Header().Get("ETag")
	if put1.Code != http.StatusOK || etag1 == "" {
		t.Fatalf("put1 failed: %d etag=%q", put1.Code, etag1)
	}

	// Mismatched If-Match on PUT and DELETE -> 412, preserves object.
	if rec := s3Req(h, http.MethodPut, "/ctl-bucket/item.txt", "AKTEST", map[string]string{"If-Match": `"wrong"`}, strings.NewReader("v2")); rec.Code != http.StatusPreconditionFailed {
		t.Fatalf("expected 412 mismatched PUT If-Match, got %d %s", rec.Code, rec.Body.String())
	}
	if rec := s3Req(h, http.MethodDelete, "/ctl-bucket/item.txt", "AKTEST", map[string]string{"If-Match": `"wrong"`}, nil); rec.Code != http.StatusPreconditionFailed {
		t.Fatalf("expected 412 mismatched DELETE If-Match, got %d %s", rec.Code, rec.Body.String())
	}

	// Matching If-Match on PUT succeeds.
	put2 := s3Req(h, http.MethodPut, "/ctl-bucket/item.txt", "AKTEST", map[string]string{"If-Match": etag1}, strings.NewReader("v2"))
	etag2 := put2.Header().Get("ETag")
	if put2.Code != http.StatusOK || etag2 == etag1 {
		t.Fatalf("expected matching If-Match PUT 200, got %d etag2=%q", put2.Code, etag2)
	}

	// Inject fault failing next 2 DELETEs on item.txt without SigV4.
	faultReq := httptest.NewRequest(http.MethodPost, "/_control/fault", strings.NewReader(`{"method":"DELETE","key":"item.txt","count":2}`))
	faultRec := httptest.NewRecorder()
	h.ServeHTTP(faultRec, faultReq)
	if faultRec.Code != http.StatusOK {
		t.Fatalf("control fault failed: %d %s", faultRec.Code, faultRec.Body.String())
	}

	for i := range 2 {
		delFail := s3Req(h, http.MethodDelete, "/ctl-bucket/item.txt", "AKTEST", map[string]string{"If-Match": etag2}, nil)
		if delFail.Code != http.StatusInternalServerError || !strings.Contains(delFail.Body.String(), "<Code>InternalError</Code>") {
			t.Fatalf("delete attempt %d expected 500 InternalError, got %d %s", i, delFail.Code, delFail.Body.String())
		}
		if head := s3Req(h, http.MethodHead, "/ctl-bucket/item.txt", "AKTEST", nil, nil); head.Code != http.StatusOK {
			t.Fatalf("object should survive injected fault %d, got HEAD %d", i, head.Code)
		}
	}

	// 3rd DELETE with matching If-Match succeeds.
	delOK := s3Req(h, http.MethodDelete, "/ctl-bucket/item.txt", "AKTEST", map[string]string{"If-Match": etag2}, nil)
	if delOK.Code != http.StatusNoContent {
		t.Fatalf("expected 204 after fault drained, got %d %s", delOK.Code, delOK.Body.String())
	}
	if head := s3Req(h, http.MethodHead, "/ctl-bucket/item.txt", "AKTEST", nil, nil); head.Code != http.StatusNotFound {
		t.Fatalf("expected 404 after delete, got %d", head.Code)
	}

	// Verify /_control/stats without SigV4.
	statsReq := httptest.NewRequest(http.MethodGet, "/_control/stats", nil)
	statsRec := httptest.NewRecorder()
	h.ServeHTTP(statsRec, statsReq)
	var stats s3Stats
	if err := json.Unmarshal(statsRec.Body.Bytes(), &stats); err != nil {
		t.Fatalf("stats unmarshal: %v %s", err, statsRec.Body.String())
	}
	if stats.FaultsApplied != 2 || stats.DeleteCount != 4 || stats.PutCount != 4 || stats.HeadCount != 3 || stats.ByKey["item.txt"] != 11 {
		t.Fatalf("unexpected s3 stats: %+v", stats)
	}

	// Reset clears stats and faults.
	resetReq := httptest.NewRequest(http.MethodPost, "/_control/reset", nil)
	resetRec := httptest.NewRecorder()
	h.ServeHTTP(resetRec, resetReq)
	if resetRec.Code != http.StatusOK {
		t.Fatalf("reset failed: %d", resetRec.Code)
	}
	statsReq2 := httptest.NewRequest(http.MethodGet, "/_control/stats", nil)
	statsRec2 := httptest.NewRecorder()
	h.ServeHTTP(statsRec2, statsReq2)
	var statsAfter s3Stats
	_ = json.Unmarshal(statsRec2.Body.Bytes(), &statsAfter)
	if statsAfter.TotalRequests != 0 || statsAfter.FaultsApplied != 0 {
		t.Fatalf("expected zeroed stats after reset, got %+v", statsAfter)
	}
}
