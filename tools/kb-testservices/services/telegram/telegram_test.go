package telegram

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/kb-labs/kb-testservices/pool"
)

func tgReq(h http.Handler, method, path string, body any) *httptest.ResponseRecorder {
	var r *bytes.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		r = bytes.NewReader(b)
	} else {
		r = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, path, r)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestTelegramMethodsAuthAndRedaction(t *testing.T) {
	token := "999111:SECRET_BOT_TOKEN_XYZ"
	svc, err := New(map[string]any{"botToken": token, "chatId": "-10042"})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	journal := pool.NewEventJournal()
	h := pool.Wrap(svc.Handler(), pool.NewFaultEngine(), journal, svc.Secrets()...)

	// Auth failure.
	if rec := tgReq(h, http.MethodGet, "/botWRONG/getMe", nil); rec.Code != 401 {
		t.Fatalf("expected 401 wrong token, got %d", rec.Code)
	}

	// getMe.
	if rec := tgReq(h, http.MethodGet, "/bot"+token+"/getMe", nil); rec.Code != 200 || !strings.Contains(rec.Body.String(), `"is_bot":true`) {
		t.Fatalf("getMe unexpected: %d %s", rec.Code, rec.Body.String())
	}

	// sendMessage invalid -> 400.
	if rec := tgReq(h, http.MethodPost, "/bot"+token+"/sendMessage", map[string]any{"chat_id": "", "text": ""}); rec.Code != 400 {
		t.Fatalf("expected 400 empty sendMessage, got %d", rec.Code)
	}

	// sendMessage valid.
	sendRec := tgReq(h, http.MethodPost, "/bot"+token+"/sendMessage", map[string]any{"chat_id": -10042, "text": "hello tg"})
	if sendRec.Code != 200 {
		t.Fatalf("sendMessage failed: %d %s", sendRec.Code, sendRec.Body.String())
	}
	var sendResp struct {
		OK     bool `json:"ok"`
		Result struct {
			MessageID int64 `json:"message_id"`
		} `json:"result"`
	}
	_ = json.Unmarshal(sendRec.Body.Bytes(), &sendResp)
	if !sendResp.OK || sendResp.Result.MessageID != 1 {
		t.Fatalf("unexpected sendMessage response: %s", sendRec.Body.String())
	}

	// editMessageText valid and missing.
	if rec := tgReq(h, http.MethodPost, "/bot"+token+"/editMessageText", map[string]any{"chat_id": -10042, "message_id": 1, "text": "updated"}); rec.Code != 200 {
		t.Fatalf("editMessageText failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := tgReq(h, http.MethodPost, "/bot"+token+"/editMessageText", map[string]any{"chat_id": -10042, "message_id": 999, "text": "x"}); rec.Code != 400 {
		t.Fatalf("expected 400 missing message edit, got %d", rec.Code)
	}

	// answerCallbackQuery.
	if rec := tgReq(h, http.MethodPost, "/bot"+token+"/answerCallbackQuery", map[string]any{}); rec.Code != 400 {
		t.Fatalf("expected 400 missing callback_query_id, got %d", rec.Code)
	}
	if rec := tgReq(h, http.MethodPost, "/bot"+token+"/answerCallbackQuery", map[string]any{"callback_query_id": "cbq1"}); rec.Code != 200 {
		t.Fatalf("answerCallbackQuery failed: %d", rec.Code)
	}

	// Unknown method -> 404.
	if rec := tgReq(h, http.MethodPost, "/bot"+token+"/noSuchMethod", map[string]any{}); rec.Code != 404 {
		t.Fatalf("expected 404 unknown method, got %d", rec.Code)
	}

	// Verify bot token is redacted in every recorded event.
	for _, ev := range journal.List(pool.EventFilter{}) {
		if strings.Contains(ev.Path, token) || strings.Contains(ev.RequestBody, token) || strings.Contains(ev.ResponseBody, token) {
			t.Fatalf("bot token leaked in event: %+v", ev)
		}
	}
}

func TestTelegramConcurrentSendAndEditNoRace(t *testing.T) {
	token := "999222:RACE_TEST_TOKEN"
	svc, err := New(map[string]any{"botToken": token, "chatId": "-10099"})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	h := svc.Handler()

	sendRec := tgReq(h, http.MethodPost, "/bot"+token+"/sendMessage", map[string]any{"chat_id": -10099, "text": "initial"})
	if sendRec.Code != 200 {
		t.Fatalf("seed sendMessage failed: %d %s", sendRec.Code, sendRec.Body.String())
	}

	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(2)
		go func() {
			defer wg.Done()
			for range 25 {
				r := tgReq(h, http.MethodPost, "/bot"+token+"/sendMessage", map[string]any{"chat_id": -10099, "text": "hello"})
				if r.Code != 200 {
					t.Errorf("sendMessage failed: %d", r.Code)
				}
			}
		}()
		go func(id int) {
			defer wg.Done()
			for j := range 25 {
				r := tgReq(h, http.MethodPost, "/bot"+token+"/editMessageText", map[string]any{
					"chat_id":    -10099,
					"message_id": 1,
					"text":       "edited-" + strings.Repeat("x", (id+j)%5+1),
				})
				if r.Code != 200 {
					t.Errorf("editMessageText failed: %d", r.Code)
				}
			}
		}(i)
	}
	wg.Wait()
}
