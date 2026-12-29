package telegram

import (
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/kb-labs/kb-testservices/pool"
)

const (
	defaultBotToken = "123456:TEST_TOKEN_ABCDEF"
	defaultChatID   = "-1001234567890"
)

type storedMessage struct {
	MessageID int64          `json:"message_id"`
	Chat      map[string]any `json:"chat"`
	Date      int64          `json:"date"`
	Text      string         `json:"text"`
}

// Service implements a Telegram Bot API mock server with strict token path auth.
type Service struct {
	botToken string
	chatID   string

	mu        sync.Mutex
	nextMsgID int64
	messages  map[string]*storedMessage
}

// New constructs a Telegram protocol service from config.
func New(cfg map[string]any) (pool.Service, error) {
	botToken := getString(cfg, "botToken", defaultBotToken)
	chatID := getString(cfg, "chatId", defaultChatID)

	return &Service{
		botToken:  botToken,
		chatID:    chatID,
		nextMsgID: 1,
		messages:  make(map[string]*storedMessage),
	}, nil
}

func (s *Service) Kind() pool.ServiceKind { return pool.KindTelegram }
func (s *Service) Handler() http.Handler  { return http.HandlerFunc(s.serveHTTP) }
func (s *Service) Secrets() []string      { return []string{s.botToken} }

func (s *Service) Env(baseURL string) map[string]string {
	return map[string]string{
		"TELEGRAM_API_BASE_URL": baseURL,
		"TELEGRAM_BOT_TOKEN":    s.botToken,
		"TELEGRAM_CHAT_ID":      s.chatID,
	}
}

func (s *Service) serveHTTP(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Path
	if !strings.HasPrefix(p, "/bot") {
		writeTGError(w, http.StatusUnauthorized, "Unauthorized")
		return
	}
	rest := strings.TrimPrefix(p, "/bot")
	token, method, ok := strings.Cut(rest, "/")
	if !ok || method == "" || subtle.ConstantTimeCompare([]byte(token), []byte(s.botToken)) != 1 {
		writeTGError(w, http.StatusUnauthorized, "Unauthorized")
		return
	}

	switch method {
	case "getMe":
		writeJSON(w, http.StatusOK, map[string]any{
			"ok": true,
			"result": map[string]any{
				"id":         123456,
				"is_bot":     true,
				"first_name": "KB Test Bot",
				"username":   "kb_test_bot",
			},
		})
	case "sendMessage":
		s.handleSendMessage(w, r)
	case "editMessageText":
		s.handleEditMessageText(w, r)
	case "answerCallbackQuery":
		s.handleAnswerCallbackQuery(w, r)
	default:
		writeTGError(w, http.StatusNotFound, "Not Found")
	}
}

func (s *Service) handleSendMessage(w http.ResponseWriter, r *http.Request) {
	body, err := decodeParams(r)
	if err != nil {
		writeTGError(w, http.StatusBadRequest, "Bad Request: invalid payload")
		return
	}
	chatID := stringify(body["chat_id"])
	text := stringify(body["text"])
	if chatID == "" {
		writeTGError(w, http.StatusBadRequest, "Bad Request: chat_id is empty")
		return
	}
	if text == "" {
		writeTGError(w, http.StatusBadRequest, "Bad Request: message text is empty")
		return
	}

	s.mu.Lock()
	msgID := s.nextMsgID
	s.nextMsgID++
	msg := &storedMessage{
		MessageID: msgID,
		Chat:      map[string]any{"id": body["chat_id"]},
		Date:      time.Now().Unix(),
		Text:      text,
	}
	s.messages[messageKey(chatID, msgID)] = msg
	cp := cloneMessage(msg)
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"result": cp,
	})
}

func (s *Service) handleEditMessageText(w http.ResponseWriter, r *http.Request) {
	body, err := decodeParams(r)
	if err != nil {
		writeTGError(w, http.StatusBadRequest, "Bad Request: invalid payload")
		return
	}
	chatID := stringify(body["chat_id"])
	text := stringify(body["text"])
	msgID, ok := parseInt64(body["message_id"])
	if chatID == "" || !ok || text == "" {
		writeTGError(w, http.StatusBadRequest, "Bad Request: chat_id, message_id, and text are required")
		return
	}

	s.mu.Lock()
	msg, exists := s.messages[messageKey(chatID, msgID)]
	if !exists {
		s.mu.Unlock()
		writeTGError(w, http.StatusBadRequest, "Bad Request: message to edit not found")
		return
	}
	msg.Text = text
	cp := cloneMessage(msg)
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"result": cp,
	})
}

func cloneMessage(msg *storedMessage) storedMessage {
	cp := *msg
	if msg.Chat != nil {
		chatCopy := make(map[string]any, len(msg.Chat))
		maps.Copy(chatCopy, msg.Chat)
		cp.Chat = chatCopy
	}
	return cp
}

func (s *Service) handleAnswerCallbackQuery(w http.ResponseWriter, r *http.Request) {
	body, err := decodeParams(r)
	if err != nil {
		writeTGError(w, http.StatusBadRequest, "Bad Request: invalid payload")
		return
	}
	if stringify(body["callback_query_id"]) == "" {
		writeTGError(w, http.StatusBadRequest, "Bad Request: callback_query_id is required")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"result": true,
	})
}

func decodeParams(r *http.Request) (map[string]any, error) {
	if r.Method == http.MethodGet {
		out := make(map[string]any)
		for k, v := range r.URL.Query() {
			if len(v) > 0 {
				out[k] = v[0]
			}
		}
		return out, nil
	}
	ct := strings.ToLower(r.Header.Get("Content-Type"))
	if strings.Contains(ct, "application/x-www-form-urlencoded") {
		if err := r.ParseForm(); err != nil {
			return nil, err
		}
		out := make(map[string]any, len(r.Form))
		for k, v := range r.Form {
			if len(v) > 0 {
				out[k] = v[0]
			}
		}
		return out, nil
	}
	var out map[string]any
	if err := json.NewDecoder(r.Body).Decode(&out); err != nil {
		return nil, err
	}
	return out, nil
}

func messageKey(chatID string, msgID int64) string {
	return fmt.Sprintf("%s:%d", chatID, msgID)
}

func stringify(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case float64:
		return strconv.FormatInt(int64(x), 10)
	case int64:
		return strconv.FormatInt(x, 10)
	case int:
		return strconv.Itoa(x)
	default:
		return ""
	}
}

func parseInt64(v any) (int64, bool) {
	switch x := v.(type) {
	case float64:
		return int64(x), true
	case int64:
		return x, true
	case int:
		return int64(x), true
	case string:
		n, err := strconv.ParseInt(x, 10, 64)
		return n, err == nil
	default:
		return 0, false
	}
}

func writeTGError(w http.ResponseWriter, code int, desc string) {
	writeJSON(w, code, map[string]any{
		"ok":          false,
		"error_code":  code,
		"description": desc,
	})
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
