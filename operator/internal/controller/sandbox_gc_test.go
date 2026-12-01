package controller

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/scheme"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/envtest"
)

// 使った時刻は annotation から読み、読めない値と未来の値は信じずに作った時刻を使う。
func TestLastUsedTrustsOnlyAPastAnnotation(t *testing.T) {
	created := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	now := created.Add(48 * time.Hour)
	claim := func(value string) *metav1.ObjectMeta {
		meta := &metav1.ObjectMeta{CreationTimestamp: metav1.NewTime(created)}
		if value != "" {
			meta.Annotations = map[string]string{lastUsedAnnotation: value}
		}
		return meta
	}
	for value, want := range map[string]time.Time{
		"":                                      created,
		"not a time":                            created,
		now.Add(time.Hour).Format(time.RFC3339): created,
		created.Add(-time.Hour).Format(time.RFC3339):         created,
		created.Add(30 * time.Hour).Format(time.RFC3339Nano): created.Add(30 * time.Hour),
	} {
		if got := lastUsed(claim(value), now); !got.Equal(want) {
			t.Errorf("lastUsed(%q) = %v, want %v", value, got, want)
		}
	}
}

// 本物の kube-apiserver に SandboxClaim の CRD を入れ、最大の年齢を越えて使われていない formica の claim だけが消えることを確かめる。
func TestStaleSandboxClaimsAreCollected(t *testing.T) {
	if os.Getenv("KUBEBUILDER_ASSETS") == "" {
		t.Fatal("KUBEBUILDER_ASSETS must point at a directory with kube-apiserver and etcd")
	}
	env := &envtest.Environment{
		CRDInstallOptions:     envtest.CRDInstallOptions{Paths: []string{filepath.Join("..", "..", "..", "deploy", "crds", "third-party", "extensions.agents.x-k8s.io_sandboxclaims.yaml")}},
		ErrorIfCRDPathMissing: true,
	}
	config, err := env.Start()
	if err != nil {
		t.Fatalf("start envtest: %v", err)
	}
	defer func() { _ = env.Stop() }()
	admin, err := client.New(config, client.Options{Scheme: scheme.Scheme})
	if err != nil {
		t.Fatalf("client: %v", err)
	}
	ctx := context.Background()
	for _, ns := range []string{"formica-sandbox", "formica-judge-sandbox"} {
		if err := admin.Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: ns}}); err != nil {
			t.Fatalf("namespace: %v", err)
		}
	}
	create := func(namespace, name string, labels, annotations map[string]string) {
		claim := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "extensions.agents.x-k8s.io/v1beta1",
			"kind":       "SandboxClaim",
			"metadata":   map[string]any{"name": name, "namespace": namespace},
			"spec":       map[string]any{"warmPoolRef": map[string]any{"name": "node"}},
		}}
		claim.SetLabels(labels)
		claim.SetAnnotations(annotations)
		if err := admin.Create(ctx, claim); err != nil {
			t.Fatalf("create %s: %v", name, err)
		}
	}
	formica := map[string]string{"app.kubernetes.io/managed-by": "formica"}
	// 時計を三日先に進め、作った直後の claim を三日使っていないことにする。
	now := time.Now().Add(72 * time.Hour)
	create("formica-sandbox", "stale", formica, nil)
	create("formica-judge-sandbox", "stale-judge", formica, map[string]string{lastUsedAnnotation: time.Now().Format(time.RFC3339)})
	// 二時間前に眠らせた session の claim は、作ったのが三日前でも残す。
	create("formica-sandbox", "held", formica, map[string]string{lastUsedAnnotation: now.Add(-2 * time.Hour).Format(time.RFC3339)})
	// formica の provider が作っていない claim には触れない。
	create("formica-sandbox", "foreign", nil, nil)

	collector := &SandboxClaimCollector{Reader: admin, Writer: admin, Namespaces: []string{"formica-sandbox", "formica-judge-sandbox"}, MaxAge: 24 * time.Hour, Now: func() time.Time { return now }}
	deleted, err := collector.Collect(ctx)
	if err != nil {
		t.Fatalf("collect: %v", err)
	}
	slices.Sort(deleted)
	if want := []string{"formica-judge-sandbox/stale-judge", "formica-sandbox/stale"}; !slices.Equal(deleted, want) {
		t.Errorf("deleted %v, want %v", deleted, want)
	}
	exists := func(namespace, name string) bool {
		claim := &unstructured.Unstructured{}
		claim.SetAPIVersion("extensions.agents.x-k8s.io/v1beta1")
		claim.SetKind("SandboxClaim")
		err := admin.Get(ctx, types.NamespacedName{Namespace: namespace, Name: name}, claim)
		if err != nil && !apierrors.IsNotFound(err) {
			t.Fatalf("get %s: %v", name, err)
		}
		// CRD に finalizer は無いので、消した claim はすぐ無くなる。
		return err == nil
	}
	if exists("formica-sandbox", "stale") || exists("formica-judge-sandbox", "stale-judge") {
		t.Error("the stale claims must be gone")
	}
	if !exists("formica-sandbox", "held") || !exists("formica-sandbox", "foreign") {
		t.Error("the held claim and the claim formica did not make must stay")
	}
	// 次の回は何も消さない。
	if deleted, err := collector.Collect(ctx); err != nil || len(deleted) != 0 {
		t.Errorf("the second pass deleted %v (%v)", deleted, err)
	}
}
