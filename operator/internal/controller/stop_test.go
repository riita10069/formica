package controller

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"k8s.io/utils/ptr"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	ctrlconfig "sigs.k8s.io/controller-runtime/pkg/config"
	"sigs.k8s.io/controller-runtime/pkg/envtest"
	metricsserver "sigs.k8s.io/controller-runtime/pkg/metrics/server"

	formicav1alpha1 "github.com/riita10069/formica/operator/api/v1alpha1"
)

// stopServer は、認証の proxy の /fixed-layer/stop の偽物。stopped を書き換えると答えが変わる。
func stopServer(t *testing.T, stopped *atomic.Bool, broken *atomic.Bool) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if broken != nil && broken.Load() {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		_, _ = fmt.Fprintf(w, `{"all":%t,"inner":false,"outer":false,"meta":false}`, stopped.Load())
	}))
	t.Cleanup(server.Close)
	return server
}

func TestStopSwitchKeepsTheLastValueWhenTheProxyDoesNotAnswer(t *testing.T) {
	t.Parallel()
	var stopped, broken atomic.Bool
	server := stopServer(t, &stopped, &broken)
	s := NewStopSwitch(server.URL, 10*time.Millisecond)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = s.Start(ctx) }()
	// 一度も読めていなければ止めない。
	if s.Stopped() {
		t.Fatal("a switch that was never read must not stop the roles")
	}
	stopped.Store(true)
	eventually(t, "the switch to read stop.all", s.Stopped)
	// proxy が答えなくなっても、止めたままにする。
	broken.Store(true)
	time.Sleep(50 * time.Millisecond)
	if !s.Stopped() {
		t.Fatal("the switch must keep the last value it read")
	}
	broken.Store(false)
	stopped.Store(false)
	eventually(t, "the switch to clear", func() bool { return !s.Stopped() })
}

// startStopEnv は envtest と operator を、停止スイッチと sandbox の namespace 付きで立てる。
func startStopEnv(t *testing.T, stopURL string, withKEDA bool) (client.Client, func()) {
	t.Helper()
	if os.Getenv("KUBEBUILDER_ASSETS") == "" {
		t.Fatal("KUBEBUILDER_ASSETS must point at a directory with kube-apiserver and etcd")
	}
	crds := []string{filepath.Join("..", "..", "config", "crd"), filepath.Join("..", "..", "test", "sandbox-crds")}
	if withKEDA {
		crds = append(crds, filepath.Join("..", "..", "test", "crds"))
	}
	env := &envtest.Environment{CRDDirectoryPaths: crds, ErrorIfCRDPathMissing: true}
	config, err := env.Start()
	if err != nil {
		t.Fatalf("start envtest: %v", err)
	}
	scheme := runtime.NewScheme()
	_ = clientgoscheme.AddToScheme(scheme)
	_ = formicav1alpha1.AddToScheme(scheme)
	mgr, err := ctrl.NewManager(config, ctrl.Options{
		Scheme:                 scheme,
		Metrics:                metricsserver.Options{BindAddress: "0"},
		HealthProbeBindAddress: "0",
		Controller:             ctrlconfig.Controller{SkipNameValidation: ptr.To(true)},
	})
	if err != nil {
		t.Fatalf("manager: %v", err)
	}
	direct, err := client.New(config, client.Options{Scheme: scheme})
	if err != nil {
		t.Fatalf("client: %v", err)
	}
	reconciler := &AgentReconciler{Client: mgr.GetClient(), Scheme: mgr.GetScheme(), Images: DefaultImages{Harness: "formica-harness:default"}, Direct: direct, Stop: NewStopSwitch(stopURL, 50*time.Millisecond), SandboxNamespaces: []string{"formica-sandbox"}}
	if err := reconciler.SetupWithManager(mgr); err != nil {
		t.Fatalf("setup: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	go func() { _ = mgr.Start(ctx) }()
	return direct, func() {
		cancel()
		_ = env.Stop()
	}
}

func claim(name string, labels map[string]string) *unstructured.Unstructured {
	c := &unstructured.Unstructured{}
	c.SetAPIVersion("extensions.agents.x-k8s.io/v1beta1")
	c.SetKind("SandboxClaim")
	c.SetName(name)
	c.SetNamespace("formica-sandbox")
	c.SetLabels(labels)
	return c
}

func TestStopAllScalesTheRolesToZeroAndReleasesTheSandboxes(t *testing.T) {
	t.Parallel()
	var stopped atomic.Bool
	server := stopServer(t, &stopped, nil)
	// KEDA の無い cluster では、operator が Pod の数を決める。外したときに min に戻ることも確かめる。
	k8s, stop := startStopEnv(t, server.URL, false)
	defer stop()
	ctx := context.Background()
	if err := k8s.Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "formica-sandbox"}}); err != nil {
		t.Fatalf("namespace: %v", err)
	}
	for _, c := range []*unstructured.Unstructured{claim("formica-a", map[string]string{"app.kubernetes.io/managed-by": "formica"}), claim("someone-else", nil)} {
		if err := k8s.Create(ctx, c); err != nil {
			t.Fatalf("claim: %v", err)
		}
	}
	builder := agent("builder", "builder")
	builder.Spec.Replicas = &formicav1alpha1.ReplicaSpec{Min: 1, Max: 4}
	if err := k8s.Create(ctx, builder); err != nil {
		t.Fatalf("create: %v", err)
	}
	replicas := func() int32 {
		var deployment appsv1.Deployment
		if err := k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-builder"}, &deployment); err != nil || deployment.Spec.Replicas == nil {
			return -1
		}
		return *deployment.Spec.Replicas
	}
	eventually(t, "the builder to run", func() bool { return replicas() == 1 })
	// 印のファイルで NotReady を見る readinessProbe が付く。
	var deployment appsv1.Deployment
	if err := k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-builder"}, &deployment); err != nil {
		t.Fatalf("get: %v", err)
	}
	probe := deployment.Spec.Template.Spec.Containers[0].ReadinessProbe
	if probe == nil || probe.Exec == nil || probe.Exec.Command[2] != readyFile {
		t.Fatalf("the harness needs a readiness probe on %s, got %+v", readyFile, probe)
	}

	stopped.Store(true)
	eventually(t, "the builder to be scaled to zero", func() bool { return replicas() == 0 })
	eventually(t, "formica's sandbox claim to be deleted", func() bool {
		err := k8s.Get(ctx, types.NamespacedName{Namespace: "formica-sandbox", Name: "formica-a"}, claim("formica-a", nil))
		return apierrors.IsNotFound(err)
	})
	if err := k8s.Get(ctx, types.NamespacedName{Namespace: "formica-sandbox", Name: "someone-else"}, claim("someone-else", nil)); err != nil {
		t.Fatalf("a claim formica did not make must stay: %v", err)
	}
	eventually(t, "the Agent to say it is stopped", func() bool {
		var got formicav1alpha1.Agent
		if err := k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "builder"}, &got); err != nil {
			return false
		}
		c := meta.FindStatusCondition(got.Status.Conditions, "Ready")
		return c != nil && c.Reason == "Stopped"
	})

	stopped.Store(false)
	eventually(t, "the builder to run again", func() bool { return replicas() == 1 })
}

func TestStopAllPausesKEDA(t *testing.T) {
	t.Parallel()
	var stopped atomic.Bool
	stopped.Store(true)
	server := stopServer(t, &stopped, nil)
	k8s, stop := startStopEnv(t, server.URL, true)
	defer stop()
	ctx := context.Background()
	if err := k8s.Create(ctx, agent("pm", "pm")); err != nil {
		t.Fatalf("create: %v", err)
	}
	paused := func() string {
		scaled := &unstructured.Unstructured{}
		scaled.SetGroupVersionKind(scaledObjectGVK)
		if err := k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-pm"}, scaled); err != nil {
			return "missing"
		}
		return scaled.GetAnnotations()[kedaPausedReplicas]
	}
	eventually(t, "KEDA to be paused at zero", func() bool { return paused() == "0" })
	stopped.Store(false)
	eventually(t, "KEDA to decide again", func() bool { return paused() == "" })
}
