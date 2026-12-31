package netproxy

import (
	"fmt"
	"net/http"
	"net/http/httputil"
	"net/url"

	"github.com/kb-labs/kb-testservices/pool"
)

// Service reverse-proxies HTTP requests to a configured upstream URL.
type Service struct {
	proxy *httputil.ReverseProxy
}

// New constructs a netproxy service targeting cfg["upstream"].
func New(cfg map[string]any) (pool.Service, error) {
	raw, _ := cfg["upstream"].(string)
	if raw == "" {
		return nil, fmt.Errorf("netproxy requires non-empty config.upstream URL")
	}
	target, err := url.Parse(raw)
	if err != nil || (target.Scheme != "http" && target.Scheme != "https") || target.Host == "" {
		return nil, fmt.Errorf("invalid netproxy upstream URL %q", raw)
	}
	proxy := httputil.NewSingleHostReverseProxy(target)
	return &Service{proxy: proxy}, nil
}

func (s *Service) Kind() pool.ServiceKind { return pool.KindNetProxy }
func (s *Service) Handler() http.Handler  { return s.proxy }
func (s *Service) Secrets() []string      { return nil }

func (s *Service) Env(baseURL string) map[string]string {
	return map[string]string{
		"UPSTREAM_PROXY_URL": baseURL,
	}
}
