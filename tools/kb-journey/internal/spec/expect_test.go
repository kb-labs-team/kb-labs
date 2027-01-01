package spec

import (
	"testing"
)

func TestExtractJSONDocumentSingleObjectAndArray(t *testing.T) {
	obj := extractJSONDocument(map[string]any{"stdout": `{"ok":true,"data":{"n":42}}`})
	if err := EvaluateExpect(&ExpectSpec{JSONPath: map[string]any{"ok": true, "data.n": 42}}, map[string]any{"stdout": `{"ok":true,"data":{"n":42}}`}, nil); err != nil {
		t.Fatalf("single object expect failed: %v (doc=%#v)", err, obj)
	}

	arrOut := map[string]any{"stdout": `[{"id":"first"},{"id":"second"}]`}
	arr := extractJSONDocument(arrOut)
	if _, ok := arr.([]any); !ok {
		t.Fatalf("expected []any for array JSON, got %T (%#v)", arr, arr)
	}
	if err := EvaluateExpect(&ExpectSpec{JSONPath: map[string]any{"0.id": "first", "1.id": "second"}}, arrOut, nil); err != nil {
		t.Fatalf("single array expect failed: %v", err)
	}
}

func TestExtractJSONDocumentNDJSONMergesPrecedingDataIntoTerminal(t *testing.T) {
	stream := "" +
		"starting kb-create install\n" +
		`{"type":"progress","step":"download","ok":true}` + "\n" +
		`{"ok":true,"data":{"ok":true,"operation":"apply","receipt":{"schema":"kb.install-receipt/v2"}}}` + "\n" +
		`{"data":null,"meta":{"stream":{"exitCode":0,"terminal":true}},"ok":true}` + "\n" +
		"trailing non-json note\n"

	out := map[string]any{"stdout": stream}
	if err := EvaluateExpect(&ExpectSpec{
		JSONPath: map[string]any{
			"ok":                   true,
			"meta.stream.exitCode": 0,
			"meta.stream.terminal": true,
			"data.operation":       "apply",
			"data.receipt.schema":  "kb.install-receipt/v2",
		},
	}, out, nil); err != nil {
		t.Fatalf("NDJSON terminal expect failed: %v (doc=%#v)", err, extractJSONDocument(out))
	}
}

func TestExtractJSONDocumentNDJSONDoesNotMergeMismatchedOK(t *testing.T) {
	stream := "" +
		`{"ok":true,"data":{"operation":"plan"}}` + "\n" +
		`{"data":null,"meta":{"stream":{"exitCode":1,"terminal":true}},"ok":false}` + "\n"

	doc := extractJSONDocument(map[string]any{"stdout": stream}).(map[string]any)
	if doc["data"] != nil {
		t.Fatalf("expected mismatched ok data to stay nil, got %#v", doc["data"])
	}
	if doc["ok"] != false {
		t.Fatalf("expected ok=false, got %#v", doc["ok"])
	}
}

func TestExtractJSONDocumentNDJSONErrorStream(t *testing.T) {
	stream := "" +
		`{"type":"progress","step":"preflight"}` + "\n" +
		`{"ok":false,"error":{"code":"KB_INSTALL_PORT_IN_USE"}}` + "\n"

	out := map[string]any{"stdout": stream}
	if err := EvaluateExpect(&ExpectSpec{
		JSONPath: map[string]any{
			"ok":         false,
			"error.code": "KB_INSTALL_PORT_IN_USE",
		},
	}, out, nil); err != nil {
		t.Fatalf("NDJSON error stream expect failed: %v", err)
	}
}

func TestExtractJSONDocumentNDJSONNoValidJSONFallsBackToOut(t *testing.T) {
	out := map[string]any{"stdout": "plain line 1\nplain line 2\n"}
	doc := extractJSONDocument(out)
	docMap, ok := doc.(map[string]any)
	if !ok || docMap["stdout"] != out["stdout"] {
		t.Fatalf("expected fallback to out map, got %#v", doc)
	}
}
