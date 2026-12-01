package controller

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	nodev1 "k8s.io/api/node/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/types"
	utilyaml "k8s.io/apimachinery/pkg/util/yaml"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"
	"k8s.io/utils/ptr"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/envtest"
)

// formica の役割が Sandbox に許されるのは operatingMode の書き換えだけで、Pod の雛形やラベルは替えられないことを、
// 本物の kube-apiserver に deploy/sandbox/admission.yaml を入れて確かめる。
func TestSandboxUpdatesAreOnlySuspendAndResume(t *testing.T) {
	if os.Getenv("KUBEBUILDER_ASSETS") == "" {
		t.Fatal("KUBEBUILDER_ASSETS must point at a directory with kube-apiserver and etcd")
	}
	env := &envtest.Environment{
		CRDInstallOptions: envtest.CRDInstallOptions{Paths: []string{
			filepath.Join("..", "..", "..", "deploy", "crds", "third-party", "agents.x-k8s.io_sandboxes.yaml"),
			filepath.Join("..", "..", "..", "deploy", "crds", "third-party", "extensions.agents.x-k8s.io_sandboxclaims.yaml"),
		}},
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
	if err := admin.Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "formica-sandbox"}}); err != nil {
		t.Fatalf("namespace: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "deploy", "sandbox", "admission.yaml"))
	if err != nil {
		t.Fatalf("read manifest: %v", err)
	}
	decoder := utilyaml.NewYAMLOrJSONDecoder(bytes.NewReader(raw), 4096)
	for {
		var object unstructured.Unstructured
		if err := decoder.Decode(&object.Object); err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			t.Fatalf("decode: %v", err)
		}
		if err := admin.Create(ctx, &object); err != nil {
			t.Fatalf("create %s: %v", object.GetName(), err)
		}
	}
	// builder の ServiceAccount に、本番と同じく Sandbox の get と patch を許す。
	builder := "system:serviceaccount:formica:formica-builder"
	if err := admin.Create(ctx, &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{Name: "sandbox-user", Namespace: "formica-sandbox"},
		Rules: []rbacv1.PolicyRule{
			{APIGroups: []string{"agents.x-k8s.io"}, Resources: []string{"sandboxes"}, Verbs: []string{"get", "patch"}},
			{APIGroups: []string{"extensions.agents.x-k8s.io"}, Resources: []string{"sandboxclaims"}, Verbs: []string{"create", "patch"}},
			{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"create"}},
		},
	}); err != nil {
		t.Fatalf("role: %v", err)
	}
	if err := admin.Create(ctx, &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{Name: "sandbox-user", Namespace: "formica-sandbox"},
		RoleRef:    rbacv1.RoleRef{APIGroup: "rbac.authorization.k8s.io", Kind: "Role", Name: "sandbox-user"},
		Subjects:   []rbacv1.Subject{{Kind: "User", Name: builder}},
	}); err != nil {
		t.Fatalf("binding: %v", err)
	}
	sandbox := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "agents.x-k8s.io/v1beta1",
		"kind":       "Sandbox",
		"metadata":   map[string]any{"name": "builder-1", "namespace": "formica-sandbox", "labels": map[string]any{"app.kubernetes.io/name": "formica-sandbox"}},
		"spec": map[string]any{
			"operatingMode": "Running",
			"podTemplate": map[string]any{"spec": map[string]any{
				"serviceAccountName": "formica-sandbox",
				"containers":         []any{map[string]any{"name": "sandbox", "image": "sandbox:1"}},
			}},
		},
	}}
	if err := admin.Create(ctx, sandbox); err != nil {
		t.Fatalf("create sandbox: %v", err)
	}
	as := rest.CopyConfig(config)
	as.Impersonate = rest.ImpersonationConfig{UserName: builder}
	impersonated, err := client.New(as, client.Options{Scheme: scheme.Scheme})
	if err != nil {
		t.Fatalf("impersonated client: %v", err)
	}
	patch := func(body string) error {
		target := &unstructured.Unstructured{}
		target.SetAPIVersion("agents.x-k8s.io/v1beta1")
		target.SetKind("Sandbox")
		target.SetNamespace("formica-sandbox")
		target.SetName("builder-1")
		return impersonated.Patch(ctx, target, client.RawPatch(types.MergePatchType, []byte(body)))
	}

	// policy は入れてから効くまで少しかかる。イメージを替える patch が拒まれるまで待つ。
	swap := `{"spec":{"podTemplate":{"spec":{"containers":[{"name":"sandbox","image":"attacker:1"}]}}}}`
	deadline := time.Now().Add(20 * time.Second)
	for {
		err := patch(swap)
		if err != nil && strings.Contains(err.Error(), "only suspend and resume") {
			break
		}
		if err != nil && !strings.Contains(err.Error(), "only suspend and resume") && time.Now().After(deadline) {
			t.Fatalf("unexpected error: %v", err)
		}
		if err == nil {
			_ = patch(`{"spec":{"podTemplate":{"spec":{"containers":[{"name":"sandbox","image":"sandbox:1"}]}}}}`)
		}
		if time.Now().After(deadline) {
			t.Fatalf("the policy never refused a new image: %v", err)
		}
		time.Sleep(200 * time.Millisecond)
	}
	if err := patch(`{"spec":{"operatingMode":"Suspended"}}`); err != nil {
		t.Errorf("suspending must be allowed: %v", err)
	}
	if err := patch(`{"spec":{"operatingMode":"Running"}}`); err != nil {
		t.Errorf("resuming must be allowed: %v", err)
	}
	for body, message := range map[string]string{
		`{"spec":{"podTemplate":{"spec":{"serviceAccountName":"formica-builder"}}}}`: "only suspend and resume",
		`{"spec":{"failedPodPolicy":"Recreate"}}`:                                    "only suspend and resume",
		`{"metadata":{"labels":{"app.kubernetes.io/name":"other"}}}`:                 "relabel",
	} {
		if err := patch(body); err == nil || !strings.Contains(err.Error(), message) {
			t.Errorf("expected %s to be refused with %q, got %v", body, message, err)
		}
	}
	// claim は雛形の warm pool と、Sandbox を残す lifecycle だけで作れる。volume や env を足した claim は拒む。
	claim := func(name string, spec map[string]any) *unstructured.Unstructured {
		return &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "extensions.agents.x-k8s.io/v1beta1",
			"kind":       "SandboxClaim",
			"metadata":   map[string]any{"name": name, "namespace": "formica-sandbox"},
			"spec":       spec,
		}}
	}
	plain := map[string]any{"warmPoolRef": map[string]any{"name": "node"}, "lifecycle": map[string]any{"shutdownPolicy": "Retain"}}
	if err := impersonated.Create(ctx, claim("plain", plain)); err != nil {
		t.Errorf("a claim shaped like the template must be allowed: %v", err)
	}
	for name, spec := range map[string]map[string]any{
		"other-pool": {"warmPoolRef": map[string]any{"name": "big"}},
		"volumes": {"warmPoolRef": map[string]any{"name": "node"}, "volumeClaimTemplates": []any{map[string]any{
			"metadata": map[string]any{"name": "huge"},
			"spec":     map[string]any{"accessModes": []any{"ReadWriteOnce"}, "resources": map[string]any{"requests": map[string]any{"storage": "16Ti"}}},
		}}},
	} {
		if err := impersonated.Create(ctx, claim(name, spec)); err == nil || !strings.Contains(err.Error(), "warm pools formica defines") {
			t.Errorf("expected the claim %s to be refused, got %v", name, err)
		}
	}
	// 使った時刻の annotation は書き直せるが、後片付けの目印の label は替えられない。
	patchClaim := func(body string) error {
		target := &unstructured.Unstructured{}
		target.SetAPIVersion("extensions.agents.x-k8s.io/v1beta1")
		target.SetKind("SandboxClaim")
		target.SetNamespace("formica-sandbox")
		target.SetName("plain")
		return impersonated.Patch(ctx, target, client.RawPatch(types.MergePatchType, []byte(body)))
	}
	if err := patchClaim(`{"metadata":{"annotations":{"formica.dev/last-used":"2026-12-01T00:00:00Z"}}}`); err != nil {
		t.Errorf("stamping the last use must be allowed: %v", err)
	}
	if err := patchClaim(`{"metadata":{"labels":{"formica.dev/evaluation":"other"}}}`); err == nil || !strings.Contains(err.Error(), "relabel a sandbox claim") {
		t.Errorf("relabeling a claim must be refused, got %v", err)
	}
	checkSandboxPods(ctx, t, admin, impersonated)
	// agent-sandbox の controller のような formica の外の利用者には効かない。
	if err := admin.Patch(ctx, sandbox, client.RawPatch(types.MergePatchType, []byte(`{"metadata":{"labels":{"agents.x-k8s.io/owned":"true"}}}`))); err != nil {
		t.Errorf("the controller must still manage its sandboxes: %v", err)
	}
}

// sandbox の namespace の Pod は、作る利用者を問わず、雛形が決めた隔離の形のものだけが立つ。
func checkSandboxPods(ctx context.Context, t *testing.T, admin, builder client.Client) {
	t.Helper()
	if err := admin.Create(ctx, &nodev1.RuntimeClass{ObjectMeta: metav1.ObjectMeta{Name: "isolated-sandbox"}, Handler: "isolated-sandbox"}); err != nil {
		t.Fatalf("runtime class: %v", err)
	}
	if err := admin.Create(ctx, &corev1.ServiceAccount{ObjectMeta: metav1.ObjectMeta{Name: "formica-sandbox", Namespace: "formica-sandbox"}}); err != nil {
		t.Fatalf("service account: %v", err)
	}
	pod := func(name string, change func(*corev1.Pod)) *corev1.Pod {
		p := &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "formica-sandbox"},
			Spec: corev1.PodSpec{
				RuntimeClassName:             ptr.To("isolated-sandbox"),
				ServiceAccountName:           "formica-sandbox",
				AutomountServiceAccountToken: ptr.To(false),
				SecurityContext:              &corev1.PodSecurityContext{RunAsNonRoot: ptr.To(true), RunAsUser: ptr.To[int64](10001)},
				Containers: []corev1.Container{{
					Name:  "sandbox",
					Image: "sandbox:1",
					SecurityContext: &corev1.SecurityContext{
						AllowPrivilegeEscalation: ptr.To(false),
						ReadOnlyRootFilesystem:   ptr.To(true),
						Capabilities:             &corev1.Capabilities{Drop: []corev1.Capability{"ALL"}},
					},
				}},
			},
		}
		if change != nil {
			change(p)
		}
		return p
	}
	if err := builder.Create(ctx, pod("shaped", nil)); err != nil {
		t.Errorf("a pod shaped like the template must be allowed: %v", err)
	}
	for name, change := range map[string]func(*corev1.Pod){
		"runc":      func(p *corev1.Pod) { p.Spec.RuntimeClassName = nil },
		"root":      func(p *corev1.Pod) { p.Spec.SecurityContext.RunAsNonRoot = nil },
		"root-user": func(p *corev1.Pod) { p.Spec.Containers[0].SecurityContext.RunAsUser = ptr.To[int64](0) },
		"escalate":  func(p *corev1.Pod) { p.Spec.Containers[0].SecurityContext.AllowPrivilegeEscalation = nil },
		"writable":  func(p *corev1.Pod) { p.Spec.Containers[0].SecurityContext.ReadOnlyRootFilesystem = ptr.To(false) },
		"caps": func(p *corev1.Pod) {
			p.Spec.Containers[0].SecurityContext.Capabilities.Add = []corev1.Capability{"NET_ADMIN"}
		},
		"no-drop": func(p *corev1.Pod) { p.Spec.Containers[0].SecurityContext.Capabilities.Drop = nil },
		"init": func(p *corev1.Pod) {
			p.Spec.InitContainers = []corev1.Container{{Name: "init", Image: "sandbox:1"}}
		},
		"host-network": func(p *corev1.Pod) { p.Spec.HostNetwork = true },
		"host-pid":     func(p *corev1.Pod) { p.Spec.HostPID = true },
		"socket": func(p *corev1.Pod) {
			p.Spec.Volumes = []corev1.Volume{{Name: "sock", VolumeSource: corev1.VolumeSource{HostPath: &corev1.HostPathVolumeSource{Path: "/run/containerd/containerd.sock"}}}}
		},
	} {
		// controller の利用者にも同じ形を求める。
		for _, as := range []client.Client{builder, admin} {
			if err := as.Create(ctx, pod(name, change)); err == nil || !strings.Contains(err.Error(), "formica-sandbox-pods") {
				t.Errorf("expected the pod %s to be refused, got %v", name, err)
				_ = admin.Delete(ctx, pod(name, nil))
			}
		}
	}
}
