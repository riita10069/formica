package controller

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"time"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/event"
	"sigs.k8s.io/controller-runtime/pkg/log"

	formicav1alpha1 "github.com/riita10069/formica/operator/api/v1alpha1"
)

// sandboxClaimGVK は Agent Sandbox の SandboxClaim。役割の harness が重い sandbox を取るときに作る。
var sandboxClaimGVK = schema.GroupVersionKind{Group: "extensions.agents.x-k8s.io", Version: "v1beta1", Kind: "SandboxClaimList"}

// kedaPausedReplicas は、KEDA に Pod の数を決めさせず、この数に止めさせる annotation。
const kedaPausedReplicas = "autoscaling.keda.sh/paused-replicas"

// pausedByStop は、operator が停止スイッチで KEDA を止めた印。人が付けた pause と見分ける。
const pausedByStop = "formica.dev/paused-by-stop"

// StopSwitch は、固定層の stop.all の今の値。operator は固定層を S3 から読む権限を持たないので、固定層を読む認証の proxy が
// 見せる /fixed-layer/stop を読む。proxy は harness と同じ読み方で固定層を読み、読めなければ起動しない。
type StopSwitch struct {
	// URL は認証の proxy の /fixed-layer/stop。
	URL      string
	Interval time.Duration
	Client   *http.Client

	mu      sync.RWMutex
	stopped bool
	known   bool
	// changed は、値が変わったときに Agent を見直させる知らせ。
	changed chan event.TypedGenericEvent[*formicav1alpha1.Agent]
}

// NewStopSwitch は、url を interval ごとに読む停止スイッチを作る。
func NewStopSwitch(url string, interval time.Duration) *StopSwitch {
	return &StopSwitch{URL: url, Interval: interval, Client: &http.Client{Timeout: 5 * time.Second}, changed: make(chan event.TypedGenericEvent[*formicav1alpha1.Agent], 64)}
}

// Stopped は、最後に読めた stop.all。一度も読めていなければ止めない。proxy が落ちただけで、すべての役割を 0 にはしない。
// 止めたあとに読めなくなったときは、止めたままにする。
func (s *StopSwitch) Stopped() bool {
	if s == nil {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.stopped
}

// Set は値を書き、変わったら true を返す。テストと Start が使う。
func (s *StopSwitch) Set(stopped bool) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	changed := !s.known || s.stopped != stopped
	s.stopped = stopped
	s.known = true
	return changed
}

func (s *StopSwitch) read(ctx context.Context) (bool, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, s.URL, nil)
	if err != nil {
		return false, err
	}
	response, err := s.Client.Do(request)
	if err != nil {
		return false, err
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusOK {
		return false, fmt.Errorf("%s answered %d", s.URL, response.StatusCode)
	}
	var stop struct {
		All *bool `json:"all"`
	}
	if err := json.NewDecoder(response.Body).Decode(&stop); err != nil {
		return false, err
	}
	if stop.All == nil {
		return false, fmt.Errorf("%s did not say whether all is stopped", s.URL)
	}
	return *stop.All, nil
}

// Start は manager の Runnable。決まった間隔で読み、値が変わったら Agent を見直させる。
func (s *StopSwitch) Start(ctx context.Context) error {
	logger := log.FromContext(ctx).WithName("stop-switch")
	ticker := time.NewTicker(s.Interval)
	defer ticker.Stop()
	for {
		stopped, err := s.read(ctx)
		if err != nil {
			logger.V(1).Info("could not read the stop switch; keeping the last value", "error", err.Error())
		} else if s.Set(stopped) {
			logger.Info("the fixed layer's stop switch changed", "stopped", stopped)
			s.notify()
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
	}
}

// notify は、Reconcile に Agent を見直させる。どの Agent かは Reconcile が一覧から選び直すので、空の Agent を一つ送る。
func (s *StopSwitch) notify() {
	select {
	case s.changed <- event.TypedGenericEvent[*formicav1alpha1.Agent]{Object: &formicav1alpha1.Agent{}}:
	default:
	}
}

// releaseSandboxes は、止めている間、役割の sandbox の namespace の formica の SandboxClaim を消す。claim の Pod は builder の
// コードが動く場所で、harness を 0 にしても sandbox は動き続ける。作業ツリーは消えるが、止めるのは何かが起きたときで、作業の
// 続きは builder が git から作り直す。
func (r *AgentReconciler) releaseSandboxes(ctx context.Context) error {
	c := r.Direct
	if c == nil {
		c = r.Client
	}
	for _, namespace := range r.SandboxNamespaces {
		var claims unstructured.UnstructuredList
		claims.SetGroupVersionKind(sandboxClaimGVK)
		if err := c.List(ctx, &claims, client.InNamespace(namespace), client.MatchingLabels{"app.kubernetes.io/managed-by": "formica"}); err != nil {
			return fmt.Errorf("list the sandbox claims in %s: %w", namespace, err)
		}
		for i := range claims.Items {
			if err := c.Delete(ctx, &claims.Items[i]); client.IgnoreNotFound(err) != nil {
				return fmt.Errorf("delete the sandbox claim %s/%s: %w", namespace, claims.Items[i].GetName(), err)
			}
		}
	}
	return nil
}
