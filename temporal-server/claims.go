// formica の Temporal の server の ClaimMapper。Pod の projected ServiceAccount token を Kubernetes の TokenReview で確かめ、
// ServiceAccount から namespace ごとの権限を決める。認証の仕組みは自分で作らず、Kubernetes の身元をそのまま使う。
package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"go.temporal.io/server/common/authorization"
)

// Permissions は ServiceAccount (namespace/name) から、Temporal の namespace と権限の対応。コントローラが Agent から作る。
type Permissions map[string]map[string]string

// Reviewer は token を確かめ、ServiceAccount の名前を返す。確かめられなければ空を返す。
type Reviewer interface {
	Review(ctx context.Context, token string) (string, error)
}

type tokenClaimMapper struct {
	reviewer    Reviewer
	permissions func() Permissions
	mu          sync.Mutex
	cache       map[string]cached
	swept       time.Time
	now         func() time.Time
}

type cached struct {
	subject string
	at      time.Time
}

var _ authorization.ClaimMapper = (*tokenClaimMapper)(nil)

// roleOf は権限の名前を Temporal の Role にする。知らない名前は権限を与えない。
func roleOf(name string) authorization.Role {
	switch name {
	case "worker":
		return authorization.RoleWorker
	case "reader":
		return authorization.RoleReader
	case "writer":
		return authorization.RoleWriter
	case "admin":
		return authorization.RoleAdmin
	}
	return authorization.RoleUndefined
}

// GetClaims は token を確かめ、ServiceAccount の権限を返す。token が無いか確かめられなければ、権限の無い claims を返し、
// default の authorizer が拒む。確かめた結果は一分だけ覚え、呼び出しのたびに TokenReview を呼ばない。
func (m *tokenClaimMapper) GetClaims(info *authorization.AuthInfo) (*authorization.Claims, error) {
	token := strings.TrimSpace(strings.TrimPrefix(info.AuthToken, "Bearer "))
	if token == "" {
		return &authorization.Claims{}, nil
	}
	sum := sha256.Sum256([]byte(token))
	key := hex.EncodeToString(sum[:])
	m.mu.Lock()
	hit, ok := m.cache[key]
	m.mu.Unlock()
	subject := hit.subject
	if !ok || m.now().Sub(hit.at) > time.Minute {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		reviewed, err := m.reviewer.Review(ctx, token)
		if err != nil {
			// 確かめられなかった理由を残す。token そのものは書かない。
			log.Printf("formica: could not review a token: %v", err)
			return nil, fmt.Errorf("could not review the token: %w", err)
		}
		if reviewed == "" {
			log.Printf("formica: a token is not a ServiceAccount token for this audience")
		}
		subject = reviewed
		m.mu.Lock()
		now := m.now()
		// projected の token は Pod ごとに入れ替わり、KEDA は Pod を作り続けるので、期限の過ぎた結果を一分ごとに捨てる。
		if now.Sub(m.swept) > time.Minute {
			for k, c := range m.cache {
				if now.Sub(c.at) > time.Minute {
					delete(m.cache, k)
				}
			}
			m.swept = now
		}
		m.cache[key] = cached{subject: subject, at: now}
		m.mu.Unlock()
	}
	claims := &authorization.Claims{Subject: subject, Namespaces: map[string]authorization.Role{}}
	if subject == "" {
		return claims, nil
	}
	for namespace, role := range m.permissions()[subject] {
		if r := roleOf(role); r != authorization.RoleUndefined {
			claims.Namespaces[namespace] = r
		}
	}
	return claims, nil
}

// kubeReviewer は、Pod の中から Kubernetes の API の TokenReview を呼ぶ。audience が合わない token は拒む。
type kubeReviewer struct {
	url      string
	audience string
	token    func() (string, error)
	client   *http.Client
}

func newKubeReviewer(audience string) (*kubeReviewer, error) {
	ca, err := os.ReadFile("/var/run/secrets/kubernetes.io/serviceaccount/ca.crt")
	if err != nil {
		return nil, err
	}
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(ca)
	host := os.Getenv("KUBERNETES_SERVICE_HOST")
	port := os.Getenv("KUBERNETES_SERVICE_PORT")
	return &kubeReviewer{
		url:      fmt.Sprintf("https://%s:%s/apis/authentication.k8s.io/v1/tokenreviews", host, port),
		audience: audience,
		token: func() (string, error) {
			b, err := os.ReadFile("/var/run/secrets/kubernetes.io/serviceaccount/token")
			return strings.TrimSpace(string(b)), err
		},
		client: &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}}},
	}, nil
}

func (r *kubeReviewer) Review(ctx context.Context, token string) (string, error) {
	body, _ := json.Marshal(map[string]any{
		"apiVersion": "authentication.k8s.io/v1",
		"kind":       "TokenReview",
		"spec":       map[string]any{"token": token, "audiences": []string{r.audience}},
	})
	own, err := r.token()
	if err != nil {
		return "", err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, r.url, bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	request.Header.Set("Authorization", "Bearer "+own)
	request.Header.Set("Content-Type", "application/json")
	response, err := r.client.Do(request)
	if err != nil {
		return "", err
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusCreated && response.StatusCode != http.StatusOK {
		return "", fmt.Errorf("TokenReview answered %d", response.StatusCode)
	}
	var review struct {
		Status struct {
			Authenticated bool     `json:"authenticated"`
			Audiences     []string `json:"audiences"`
			User          struct {
				Username string `json:"username"`
			} `json:"user"`
		} `json:"status"`
	}
	if err := json.NewDecoder(response.Body).Decode(&review); err != nil {
		return "", err
	}
	return subjectOf(review.Status.Authenticated, review.Status.Audiences, review.Status.User.Username, r.audience), nil
}

// subjectOf は、確かめた token の ServiceAccount を namespace/name で返す。ServiceAccount でない利用者と、audience の合わない
// token は空にする。
func subjectOf(authenticated bool, audiences []string, username, audience string) string {
	if !authenticated {
		return ""
	}
	matched := false
	for _, a := range audiences {
		if a == audience {
			matched = true
		}
	}
	if !matched {
		return ""
	}
	const prefix = "system:serviceaccount:"
	if !strings.HasPrefix(username, prefix) {
		return ""
	}
	parts := strings.SplitN(strings.TrimPrefix(username, prefix), ":", 2)
	if len(parts) != 2 {
		return ""
	}
	return parts[0] + "/" + parts[1]
}

// filePermissions は、ConfigMap から mount した権限の対応を、一分ごとに読み直す。
func filePermissions(path string, now func() time.Time) func() Permissions {
	var mu sync.Mutex
	var loaded Permissions
	var at time.Time
	return func() Permissions {
		mu.Lock()
		defer mu.Unlock()
		if loaded != nil && now().Sub(at) < time.Minute {
			return loaded
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return loaded
		}
		var next Permissions
		if json.Unmarshal(b, &next) == nil {
			loaded = next
			at = now()
		}
		return loaded
	}
}
