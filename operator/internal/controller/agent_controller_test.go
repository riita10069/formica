package controller

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/util/retry"
	"k8s.io/utils/ptr"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	ctrlconfig "sigs.k8s.io/controller-runtime/pkg/config"
	"sigs.k8s.io/controller-runtime/pkg/envtest"
	metricsserver "sigs.k8s.io/controller-runtime/pkg/metrics/server"

	formicav1alpha1 "github.com/riita10069/formica/operator/api/v1alpha1"
)

// startEnv は本物の kube-apiserver と etcd を立て、operator を動かす。withKEDA なら KEDA の CRD も入れる。
func startEnv(t *testing.T, withKEDA bool, identity ...*PodIdentity) (client.Client, func()) {
	t.Helper()
	if os.Getenv("KUBEBUILDER_ASSETS") == "" {
		t.Fatal("KUBEBUILDER_ASSETS must point at a directory with kube-apiserver and etcd")
	}
	crds := []string{filepath.Join("..", "..", "config", "crd")}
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
	// テストごとに envtest と manager を立て直すので、同じ名前の controller を作ってよいことにする。
	mgr, err := ctrl.NewManager(config, ctrl.Options{
		Scheme:                 scheme,
		Metrics:                metricsserver.Options{BindAddress: "0"},
		HealthProbeBindAddress: "0",
		Controller:             ctrlconfig.Controller{SkipNameValidation: ptr.To(true)},
	})
	if err != nil {
		t.Fatalf("manager: %v", err)
	}
	reconciler := &AgentReconciler{Client: mgr.GetClient(), Scheme: mgr.GetScheme(), Images: DefaultImages{Harness: "formica-harness:default", Evaluator: "formica-evaluator:default"}}
	if len(identity) > 0 {
		reconciler.PodIdentity = identity[0]
	}
	if err := reconciler.SetupWithManager(mgr); err != nil {
		t.Fatalf("setup: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	go func() { _ = mgr.Start(ctx) }()
	direct, err := client.New(config, client.Options{Scheme: scheme})
	if err != nil {
		t.Fatalf("client: %v", err)
	}
	return direct, func() {
		cancel()
		_ = env.Stop()
	}
}

func eventually(t *testing.T, what string, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		if check() {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func agent(name, role string) *formicav1alpha1.Agent {
	return &formicav1alpha1.Agent{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "default"},
		Spec: formicav1alpha1.AgentSpec{
			Role:          role,
			Model:         &formicav1alpha1.ModelRef{Provider: "amazon-bedrock", ModelID: "anthropic.claude"},
			Image:         "formica:1",
			Extensions:    []string{"coding", "review", "browser", "ralph"},
			ThinkingLevel: "high",
			Replicas:      &formicav1alpha1.ReplicaSpec{Min: 0, Max: 4},
			SecretNames:   []string{"formica-database"},
			Env:           []corev1.EnvVar{{Name: "FORMICA_OBJECTS", Value: "s3://objects"}},
			Sandbox:       &formicav1alpha1.SandboxSpec{Pool: "node"},
		},
	}
}

func TestAgentBecomesAHarnessDeployment(t *testing.T) {
	t.Parallel()
	k8s, stop := startEnv(t, false)
	defer stop()
	ctx := context.Background()
	if err := k8s.Create(ctx, agent("builder", "builder")); err != nil {
		t.Fatalf("create: %v", err)
	}
	var deployment appsv1.Deployment
	eventually(t, "the deployment", func() bool {
		return k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-builder"}, &deployment) == nil
	})
	pod := deployment.Spec.Template.Spec
	container := pod.Containers[0]
	if pod.ServiceAccountName != "formica-builder" || container.Image != "formica:1" || container.Args[0] != "worker" {
		t.Fatalf("unexpected pod: %+v", pod)
	}
	if *container.SecurityContext.ReadOnlyRootFilesystem != true || *pod.SecurityContext.RunAsNonRoot != true || *container.SecurityContext.AllowPrivilegeEscalation {
		t.Fatalf("the harness must not run as root or write its root filesystem")
	}
	// sandbox を動かす builder の Pod は、node を詰め直すときに追い出させない。
	if deployment.Spec.Template.Annotations["karpenter.sh/do-not-disrupt"] != "true" {
		t.Fatalf("the builder's pods must not be evicted to consolidate nodes: %v", deployment.Spec.Template.Annotations)
	}
	// KEDA が無ければ、min が 0 でも一つは動かす。
	if *deployment.Spec.Replicas != 1 {
		t.Fatalf("replicas = %d", *deployment.Spec.Replicas)
	}
	// web の道具を持つ役割には、web の proxy 専用の audience の token だけをつなぐ。AWS の権限は proxy だけが持つ。
	webToken := false
	for _, v := range pod.Volumes {
		if v.Projected != nil {
			for _, s := range v.Projected.Sources {
				if s.ServiceAccountToken != nil && s.ServiceAccountToken.Audience == "formica-web" {
					webToken = true
				}
			}
		}
	}
	if !webToken {
		t.Fatalf("the builder needs the web proxy token: %+v", pod.Volumes)
	}
	if deployment.Spec.Strategy.RollingUpdate.MaxUnavailable.IntValue() != 0 {
		t.Fatalf("rolling updates must not take a Pod away before its replacement is up")
	}

	var config corev1.ConfigMap
	eventually(t, "the config map", func() bool {
		return k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-agent-builder"}, &config) == nil
	})
	var parsed map[string]any
	if err := json.Unmarshal([]byte(config.Data["agent.json"]), &parsed); err != nil || parsed["role"] != "builder" || parsed["thinkingLevel"] != "high" {
		t.Fatalf("agent.json = %s", config.Data["agent.json"])
	}

	var account corev1.ServiceAccount
	eventually(t, "the service account", func() bool {
		return k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-builder"}, &account) == nil
	})
	if !*account.AutomountServiceAccountToken {
		t.Fatalf("the builder claims sandboxes and needs its token")
	}
	var budget policyv1.PodDisruptionBudget
	eventually(t, "the pod disruption budget", func() bool {
		return k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-builder"}, &budget) == nil
	})

	// image を変えると、同じ Deployment が rolling update される。controller が status を書くのと重なれば、読み直して書き直す。
	var current formicav1alpha1.Agent
	if err := retry.RetryOnConflict(retry.DefaultRetry, func() error {
		if err := k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "builder"}, &current); err != nil {
			return err
		}
		current.Spec.Image = "formica:2"
		return k8s.Update(ctx, &current)
	}); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the new image", func() bool {
		return k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-builder"}, &deployment) == nil && deployment.Spec.Template.Spec.Containers[0].Image == "formica:2"
	})
	eventually(t, "the status", func() bool {
		return k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "builder"}, &current) == nil && current.Status.ObservedGeneration == current.Generation
	})
}

func TestAnAgentThatLeavesImageAndReplicasOutRunsWithTheRoleDefaults(t *testing.T) {
	t.Parallel()
	k8s, stop := startEnv(t, false)
	defer stop()
	ctx := context.Background()
	for _, role := range []string{"pm", "judge"} {
		bare := &formicav1alpha1.Agent{
			ObjectMeta: metav1.ObjectMeta{Name: role, Namespace: "default"},
			// role のほかは何も書かない。model も役割の既定になる。
			Spec: formicav1alpha1.AgentSpec{Role: role},
		}
		if err := k8s.Create(ctx, bare); err != nil {
			t.Fatalf("create %s: %v", role, err)
		}
	}
	// 書かなかった Pod の数の幅は役割の既定。PM と judge は、仕事が無ければ 0 にする。PM への知らせは mailbox で届き、KEDA が数える。
	for role, min := range map[string]int32{"pm": 0, "judge": 0} {
		got := replicasOf(&formicav1alpha1.Agent{Spec: formicav1alpha1.AgentSpec{Role: role}})
		if got.Min != min || got.Max != 10 {
			t.Fatalf("%s replicas = %+v", role, got)
		}
	}
	// model を書かない Agent の会話は、formica が選んだ既定のモデルで動く。
	if got := modelOf(&formicav1alpha1.Agent{Spec: formicav1alpha1.AgentSpec{Role: "pm"}}); got.ModelID != "global.anthropic.claude-opus-5-5" || got.Provider != "amazon-bedrock" {
		t.Fatalf("default model = %+v", got)
	}
	if got := replicasOf(&formicav1alpha1.Agent{Spec: formicav1alpha1.AgentSpec{Role: "triage"}}); got.Min != 1 {
		t.Fatalf("triage must stay resident to read the inbox: %+v", got)
	}
	// image を書かなければ、holdout を読む judge は evaluator のイメージで、ほかの役割は harness のイメージで動く。
	for role, image := range map[string]string{"pm": "formica-harness:default", "judge": "formica-evaluator:default"} {
		var deployment appsv1.Deployment
		eventually(t, "the deployment of "+role, func() bool {
			return k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-" + role}, &deployment) == nil
		})
		if got := deployment.Spec.Template.Spec.Containers[0].Image; got != image {
			t.Fatalf("%s image = %s, want %s", role, got, image)
		}
		// resources を書かなくても BestEffort にせず、メモリが足りないときに真っ先に追い出させない。
		if requests := deployment.Spec.Template.Spec.Containers[0].Resources.Requests; requests.Cpu().IsZero() || requests.Memory().IsZero() {
			t.Fatalf("%s requests = %v", role, requests)
		}
		// env を書かなければ、instance が役割ごとに置く既定の ConfigMap から読む。
		if from := deployment.Spec.Template.Spec.Containers[0].EnvFrom; len(from) != 1 || from[0].ConfigMapRef == nil || from[0].ConfigMapRef.Name != "formica-role-"+role {
			t.Fatalf("%s envFrom = %+v", role, from)
		}
		// secretNames を書かなければ、役割の既定の Secret をつなぐ。GitHub と Slack の秘密は認証の proxy だけが持つ。
		want := map[string][]string{"pm": {"formica-database"}, "judge": {"formica-database"}}[role]
		var got []string
		for _, volume := range deployment.Spec.Template.Spec.Volumes {
			if volume.Name == "secrets" {
				for _, source := range volume.Projected.Sources {
					got = append(got, source.Secret.Name)
				}
			}
		}
		if !slices.Equal(got, want) {
			t.Fatalf("%s secrets = %v, want %v", role, got, want)
		}
		// 役割は認証の proxy 専用の audience の token で、GitHub と Slack に名乗る。
		var audience string
		for _, volume := range deployment.Spec.Template.Spec.Volumes {
			if volume.Name == "credentials-token" {
				audience = volume.Projected.Sources[0].ServiceAccountToken.Audience
			}
		}
		if audience != "formica-credentials" {
			t.Fatalf("%s has no token for the credential proxy", role)
		}
	}
}

func TestTheDefaultSecretsKeepTheBuilderAndOuterOnTheirOwnDatabaseUsers(t *testing.T) {
	t.Parallel()
	for role, want := range map[string][]string{
		"builder": {"formica-database-builder"},
		"outer":   {"formica-database-outer"},
		"triage":  {"formica-database"},
		"meta":    {"formica-database"},
	} {
		if got := secretNamesOf(&formicav1alpha1.Agent{Spec: formicav1alpha1.AgentSpec{Role: role}}); !slices.Equal(got, want) {
			t.Fatalf("%s secrets = %v, want %v", role, got, want)
		}
	}
	written := &formicav1alpha1.Agent{Spec: formicav1alpha1.AgentSpec{Role: "builder", SecretNames: []string{"mine"}}}
	if got := secretNamesOf(written); !slices.Equal(got, []string{"mine"}) {
		t.Fatalf("an Agent's own secretNames must win: %v", got)
	}
}

func TestHarnessMCPServersGetAProxyToken(t *testing.T) {
	t.Parallel()
	k8s, stop := startEnv(t, false)
	defer stop()
	ctx := context.Background()
	pm := agent("pm-mcp", "pm")
	pm.Spec.MCP = []formicav1alpha1.MCPServer{{Name: "issues", Location: "harness", URL: "http://formica-mcp-proxy.formica/servers/issues/mcp", Group: "pm"}}
	if err := k8s.Create(ctx, pm); err != nil {
		t.Fatal(err)
	}
	var deployment appsv1.Deployment
	eventually(t, "the deployment", func() bool {
		return k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-pm-mcp"}, &deployment) == nil
	})
	found := false
	for _, volume := range deployment.Spec.Template.Spec.Volumes {
		// web の proxy の token も並ぶので、MCP の proxy の audience のものがあるかを見る。
		if volume.Projected != nil && len(volume.Projected.Sources) == 1 && volume.Projected.Sources[0].ServiceAccountToken != nil && volume.Projected.Sources[0].ServiceAccountToken.Audience == "formica-mcp-proxy" {
			found = true
		}
	}
	if !found {
		t.Fatal("the PM needs a token for the MCP proxy's audience")
	}
}

func TestRolesWithoutKubernetesGetNoToken(t *testing.T) {
	t.Parallel()
	k8s, stop := startEnv(t, false)
	defer stop()
	ctx := context.Background()
	// sandbox を書かない PM は Kubernetes の API を使わない。
	pm := agent("pm", "pm")
	pm.Spec.Sandbox = nil
	if err := k8s.Create(ctx, pm); err != nil {
		t.Fatal(err)
	}
	var account corev1.ServiceAccount
	eventually(t, "the service account", func() bool {
		return k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-pm"}, &account) == nil
	})
	if *account.AutomountServiceAccountToken {
		t.Fatalf("the PM does not use the Kubernetes API and must not get a token")
	}
	// sandbox を動かさない PM の Pod は、node を詰め直すときに追い出してよい。
	var deployment appsv1.Deployment
	eventually(t, "the deployment", func() bool {
		return k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-pm"}, &deployment) == nil
	})
	if _, ok := deployment.Spec.Template.Annotations["karpenter.sh/do-not-disrupt"]; ok {
		t.Fatalf("the PM drives no sandbox and should not block node consolidation")
	}
}

func TestTheAPIServerRejectsInvalidAgents(t *testing.T) {
	t.Parallel()
	k8s, stop := startEnv(t, false)
	defer stop()
	ctx := context.Background()
	bad := agent("root", "root")
	if err := k8s.Create(ctx, bad); err == nil {
		t.Fatal("an unknown role was accepted")
	}
	inverted := agent("inverted", "planner")
	inverted.Spec.Replicas = &formicav1alpha1.ReplicaSpec{Min: 5, Max: 1}
	if err := k8s.Create(ctx, inverted); err == nil {
		t.Fatal("min above max was accepted")
	}
	mcp := agent("mcp", "builder")
	mcp.Spec.MCP = []formicav1alpha1.MCPServer{{Name: "docs", Location: "sandbox", URL: "http://proxy/", Group: "coding"}}
	if err := k8s.Create(ctx, mcp); err == nil {
		t.Fatal("a sandbox MCP server without a command was accepted")
	}
	// 考える深さは Pi の名前だけを受ける。
	deep := agent("deep", "planner")
	deep.Spec.ThinkingLevel = "deepest"
	if err := k8s.Create(ctx, deep); err == nil {
		t.Fatal("a thinking level Pi does not name was accepted")
	}
}

func TestKEDAScalesIdleRolesToZero(t *testing.T) {
	t.Parallel()
	k8s, stop := startEnv(t, true)
	defer stop()
	ctx := context.Background()
	if err := k8s.Create(ctx, agent("judge", "judge")); err != nil {
		t.Fatal(err)
	}
	scaled := &unstructured.Unstructured{}
	scaled.SetGroupVersionKind(scaledObjectGVK)
	eventually(t, "the scaled object", func() bool {
		return k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-judge"}, scaled) == nil
	})
	minimum, _, _ := unstructured.NestedInt64(scaled.Object, "spec", "minReplicaCount")
	maximum, _, _ := unstructured.NestedInt64(scaled.Object, "spec", "maxReplicaCount")
	if minimum != 0 || maximum != 4 {
		t.Fatalf("min=%d max=%d", minimum, maximum)
	}
	triggers, _, _ := unstructured.NestedSlice(scaled.Object, "spec", "triggers")
	if len(triggers) != 1 || triggers[0].(map[string]any)["type"] != "postgresql" {
		t.Fatalf("triggers = %v", triggers)
	}
	// 値は Aurora の desired_replicas が決める Pod の数で、固定層の上限で抑えた数。judge は sandbox を使うので、sandbox の上限も効く。
	metadata := triggers[0].(map[string]any)["metadata"].(map[string]any)
	if metadata["query"] != "SELECT formica.desired_replicas('judge', 8, 20, true)" || metadata["targetQueryValue"] != "1" || metadata["activationTargetQueryValue"] != "0" {
		t.Fatalf("metadata = %v", metadata)
	}
	// 増やすときは待たずに三十秒に四つまで。仕事が無くなってから 0 にするまでは五分待つ。
	up, _, _ := unstructured.NestedMap(scaled.Object, "spec", "advanced", "horizontalPodAutoscalerConfig", "behavior", "scaleUp")
	upPolicies, _ := up["policies"].([]any)
	if up["stabilizationWindowSeconds"] != int64(0) || len(upPolicies) != 1 || upPolicies[0].(map[string]any)["value"] != int64(4) || upPolicies[0].(map[string]any)["periodSeconds"] != int64(30) {
		t.Fatalf("scaleUp = %v", up)
	}
	if cooldown, _, _ := unstructured.NestedInt64(scaled.Object, "spec", "cooldownPeriod"); cooldown != 300 {
		t.Fatalf("cooldownPeriod = %d", cooldown)
	}
	// 減らすときは一分に一つずつ、五分続けて少ないときだけ。
	down, _, _ := unstructured.NestedMap(scaled.Object, "spec", "advanced", "horizontalPodAutoscalerConfig", "behavior", "scaleDown")
	if down["stabilizationWindowSeconds"] != int64(300) {
		t.Fatalf("scaleDown = %v", down)
	}
	policies := down["policies"].([]any)
	if len(policies) != 1 || policies[0].(map[string]any)["value"] != int64(1) || policies[0].(map[string]any)["periodSeconds"] != int64(60) {
		t.Fatalf("scaleDown policies = %v", policies)
	}
	// sandbox で長いツール呼び出しを動かす役割は、止まる前に session を閉じて引き継ぐ猶予を十五分とる。
	var deployment appsv1.Deployment
	eventually(t, "the deployment", func() bool {
		return k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-judge"}, &deployment) == nil
	})
	if grace := deployment.Spec.Template.Spec.TerminationGracePeriodSeconds; grace == nil || *grace != 900 {
		t.Fatalf("grace = %v", grace)
	}
	// outer は Kubernetes の API で Job を作るが sandbox を持たないので、sandbox の上限も長い猶予もかけない。
	outer := agent("outer", "outer")
	outer.Spec.Sandbox = nil
	if desiredReplicasQuery(outer) != "SELECT formica.desired_replicas('outer', 8, 20, false)" || gracePeriodOf(outer) != 120 {
		t.Fatalf("outer query = %s grace = %d", desiredReplicasQuery(outer), gracePeriodOf(outer))
	}
	// YAML に sandbox を書いた planner には、SandboxClaim を作るための token をつなぐ。書かなければつながない。
	planner := agent("planner", "planner")
	if !usesKubernetes(planner) || !usesSandbox(planner) {
		t.Fatalf("a planner that declares a sandbox must get a token and the sandbox limits")
	}
	planner.Spec.Sandbox = nil
	if usesKubernetes(planner) {
		t.Fatalf("a planner without a sandbox must not get a token")
	}
	// builder は sandbox を書かなくても作業の session で重い sandbox を取るので、sandbox の上限と長い猶予をかける。
	bare := agent("builder", "builder")
	bare.Spec.Sandbox = nil
	if desiredReplicasQuery(bare) != "SELECT formica.desired_replicas('builder', 8, 20, true)" || gracePeriodOf(bare) != 900 {
		t.Fatalf("builder query = %s grace = %d", desiredReplicasQuery(bare), gracePeriodOf(bare))
	}
	env := map[string]string{}
	for _, e := range deployment.Spec.Template.Spec.Containers[0].Env {
		env[e.Name] = e.Value
	}
	if env["FORMICA_CAPACITY"] != "8" || env["FORMICA_SHUTDOWN_GRACE_MS"] != "870000" {
		t.Fatalf("env = %v", env)
	}
}

// Temporal の接続を渡した operator は、役割の harness に Temporal の frontend と、役割の namespace の頭と、Temporal の server が
// 確かめる専用の audience の token を渡す。
func TestHarnessTakesItsSessionsFromTemporalWhenTheOperatorIsGivenOne(t *testing.T) {
	t.Parallel()
	var agentObject = agent("pm", "pm")
	agentObject.Spec.Sandbox = nil
	deployment := &appsv1.Deployment{}
	mutateDeployment(deployment, agentObject, "formica-pm", true, TemporalConfig{Address: "temporal-frontend.temporal.svc:7233", NamespacePrefix: "formica"}, false)
	env := map[string]string{}
	for _, e := range deployment.Spec.Template.Spec.Containers[0].Env {
		env[e.Name] = e.Value
	}
	if env["FORMICA_TEMPORAL_ADDRESS"] != "temporal-frontend.temporal.svc:7233" || env["FORMICA_TEMPORAL_NAMESPACE_PREFIX"] != "formica" || env["FORMICA_TEMPORAL_TOKEN_FILE"] == "" {
		t.Fatalf("env = %v", env)
	}
	found := false
	for _, v := range deployment.Spec.Template.Spec.Volumes {
		if v.Projected != nil && len(v.Projected.Sources) == 1 && v.Projected.Sources[0].ServiceAccountToken != nil && v.Projected.Sources[0].ServiceAccountToken.Audience == "formica-temporal" {
			found = true
		}
	}
	if !found {
		t.Fatal("the harness has no token for the Temporal server")
	}
	if grace := deployment.Spec.Template.Spec.TerminationGracePeriodSeconds; grace == nil || *grace != 120 {
		t.Fatalf("grace = %v", grace)
	}
}

// 人間が builder を確実に止めるときは、ScaledObject に paused-replicas の annotation を付けて KEDA ごと 0 にする。operator が
// reconcile のたびにその annotation を消すと、KEDA が止めたはずの Pod をすぐ起こし直すので、残ることを確かめる。
func TestReconcileKeepsTheHumansPauseOnTheScaledObject(t *testing.T) {
	t.Parallel()
	k8s, stop := startEnv(t, true)
	defer stop()
	ctx := context.Background()
	if err := k8s.Create(ctx, agent("builder", "builder")); err != nil {
		t.Fatal(err)
	}
	key := types.NamespacedName{Namespace: "default", Name: "formica-builder"}
	scaled := &unstructured.Unstructured{}
	scaled.SetGroupVersionKind(scaledObjectGVK)
	eventually(t, "the scaled object", func() bool { return k8s.Get(ctx, key, scaled) == nil })
	// controller が同じ object を書くのと重なれば、読み直して書き直す。
	if err := retry.RetryOnConflict(retry.DefaultRetry, func() error {
		if err := k8s.Get(ctx, key, scaled); err != nil {
			return err
		}
		annotations := scaled.GetAnnotations()
		if annotations == nil {
			annotations = map[string]string{}
		}
		annotations["autoscaling.keda.sh/paused-replicas"] = "0"
		scaled.SetAnnotations(annotations)
		return k8s.Update(ctx, scaled)
	}); err != nil {
		t.Fatal(err)
	}
	// Agent を変えて reconcile させる。
	current := &formicav1alpha1.Agent{}
	if err := retry.RetryOnConflict(retry.DefaultRetry, func() error {
		if err := k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "builder"}, current); err != nil {
			return err
		}
		current.Spec.Replicas.Max = 7
		return k8s.Update(ctx, current)
	}); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the new maximum with the pause kept", func() bool {
		got := &unstructured.Unstructured{}
		got.SetGroupVersionKind(scaledObjectGVK)
		if k8s.Get(ctx, key, got) != nil {
			return false
		}
		maximum, _, _ := unstructured.NestedInt64(got.Object, "spec", "maxReplicaCount")
		return maximum == 7 && got.GetAnnotations()["autoscaling.keda.sh/paused-replicas"] == "0"
	})
}

// Agent の ServiceAccount と役割の IAM role の関連付けは、ACK の PodIdentityAssociation として作る。役割の role しか選べない。
func TestAgentGetsItsRoleThroughACK(t *testing.T) {
	t.Parallel()
	identity := &PodIdentity{ClusterName: "formica", RoleARNs: map[string]string{"builder": "arn:aws:iam::111122223333:role/formica-builder"}}
	k8s, stop := startEnv(t, true, identity)
	defer stop()
	ctx := context.Background()
	if err := k8s.Create(ctx, agent("builder", "builder")); err != nil {
		t.Fatalf("create: %v", err)
	}
	association := &unstructured.Unstructured{}
	association.SetGroupVersionKind(podIdentityGVK)
	eventually(t, "the pod identity association", func() bool {
		return k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-builder"}, association) == nil
	})
	spec, _, _ := unstructured.NestedStringMap(association.Object, "spec")
	want := map[string]string{"clusterName": "formica", "namespace": "default", "serviceAccount": "formica-builder", "roleARN": "arn:aws:iam::111122223333:role/formica-builder"}
	for k, v := range want {
		if spec[k] != v {
			t.Fatalf("spec.%s = %q, want %q", k, spec[k], v)
		}
	}
	if owners := association.GetOwnerReferences(); len(owners) != 1 || owners[0].Kind != "Agent" {
		t.Fatalf("the association must belong to its Agent: %+v", owners)
	}
	// ACK が AWS の側に関連付けを作り終えるまでは Deployment を作らない。先にできた Pod には Pod Identity の env が入らない。
	time.Sleep(2 * time.Second)
	var deployment appsv1.Deployment
	if err := k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-builder"}, &deployment); err == nil {
		t.Fatalf("the Deployment was made before ACK made the association")
	}
	if err := unstructured.SetNestedField(association.Object, "a-0123456789abcdef", "status", "associationID"); err != nil {
		t.Fatal(err)
	}
	if err := k8s.Status().Update(ctx, association); err != nil {
		t.Fatalf("status: %v", err)
	}
	eventually(t, "the Deployment after the association", func() bool {
		return k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-builder"}, &deployment) == nil
	})
	// role の無い役割の Agent には、関連付けを作らない。
	if err := k8s.Create(ctx, agent("judge", "judge")); err != nil {
		t.Fatalf("create: %v", err)
	}
	time.Sleep(2 * time.Second)
	other := &unstructured.Unstructured{}
	other.SetGroupVersionKind(podIdentityGVK)
	if err := k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-judge"}, other); err == nil {
		t.Fatalf("an agent without a role ARN got an association")
	}
}

// Agent の schedules は、namespace の一つの ConfigMap に集まり、Agent を消せば外れる。dispatcher がこれを Temporal の Schedule にそろえる。
func TestAgentSchedulesGatherIntoOneConfigMapForTheDispatcher(t *testing.T) {
	t.Parallel()
	k8s, stop := startEnv(t, true)
	defer stop()
	ctx := context.Background()
	pm := agent("pm", "pm")
	pm.Spec.Schedules = []formicav1alpha1.AgentSchedule{{Name: "morning-plan", Cron: "0 0 * * *", Task: "patrol"}}
	if err := k8s.Create(ctx, pm); err != nil {
		t.Fatal(err)
	}
	var configMap corev1.ConfigMap
	key := types.NamespacedName{Namespace: "default", Name: schedulesConfigMap}
	eventually(t, "the schedules", func() bool {
		return k8s.Get(ctx, key, &configMap) == nil && strings.Contains(configMap.Data["schedules.json"], "pm-morning-plan")
	})
	if configMap.Data["schedules.json"] != `[{"role":"pm","name":"pm-morning-plan","cron":"0 0 * * *","task":"patrol"}]` {
		t.Fatalf("schedules = %s", configMap.Data["schedules.json"])
	}
	if err := k8s.Delete(ctx, pm); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the schedules without pm", func() bool {
		return k8s.Get(ctx, key, &configMap) == nil && configMap.Data["schedules.json"] == "[]"
	})
}

// operator に Temporal の接続を渡すと、Agent から Temporal の権限の対応を作る。役割は自分の namespace の writer だけで、
// dispatcher と運用者はすべての役割の namespace の writer で、admin は誰にも与えない。
func TestTemporalPermissionsFollowTheAgents(t *testing.T) {
	t.Parallel()
	k8s, stop := startEnv(t, true)
	defer stop()
	ctx := context.Background()
	if err := k8s.Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "temporal"}}); err != nil {
		t.Fatal(err)
	}
	reconciler := &AgentReconciler{Client: k8s, Scheme: k8s.Scheme(), Temporal: TemporalConfig{Address: "temporal:7233", NamespacePrefix: "formica", PermissionsNamespace: "temporal"}}
	for _, a := range []*formicav1alpha1.Agent{agent("builder", "builder"), agent("judge", "judge")} {
		if err := k8s.Create(ctx, a); err != nil {
			t.Fatal(err)
		}
	}
	if err := reconciler.reconcileTemporalPermissions(ctx, "default"); err != nil {
		t.Fatal(err)
	}
	var configMap corev1.ConfigMap
	if err := k8s.Get(ctx, types.NamespacedName{Namespace: "temporal", Name: temporalPermissionsConfigMap}, &configMap); err != nil {
		t.Fatal(err)
	}
	var permissions map[string]map[string]string
	if err := json.Unmarshal([]byte(configMap.Data["permissions.json"]), &permissions); err != nil {
		t.Fatal(err)
	}
	if len(permissions["default/formica-builder"]) != 1 || permissions["default/formica-builder"]["formica-builder"] != "writer" {
		t.Fatalf("builder = %v", permissions["default/formica-builder"])
	}
	if permissions["default/formica-dispatcher"]["formica-judge"] != "writer" || permissions["default/formica-dispatcher"]["formica-builder"] != "writer" {
		t.Fatalf("dispatcher = %v", permissions["default/formica-dispatcher"])
	}
	if ops := permissions["default/formica-ops"]; len(ops) != 2 || ops["formica-builder"] != "writer" || ops["formica-judge"] != "writer" {
		t.Fatalf("ops = %v", ops)
	}
}

// KEDA が無い cluster でも、role の Pod は Temporal に名乗るので、権限の対応は Reconcile のたびに作る。
func TestTemporalPermissionsWithoutKEDA(t *testing.T) {
	t.Parallel()
	k8s, stop := startEnv(t, false)
	defer stop()
	ctx := context.Background()
	if err := k8s.Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "temporal"}}); err != nil {
		t.Fatal(err)
	}
	if err := k8s.Create(ctx, agent("builder", "builder")); err != nil {
		t.Fatal(err)
	}
	reconciler := &AgentReconciler{Client: k8s, Scheme: k8s.Scheme(), Temporal: TemporalConfig{Address: "temporal:7233", NamespacePrefix: "formica", PermissionsNamespace: "temporal"}}
	// test の manager も同じ Agent を reconcile するので、ぶつかったら試し直す。
	eventually(t, "a reconcile without KEDA", func() bool {
		_, err := reconciler.Reconcile(ctx, ctrl.Request{NamespacedName: types.NamespacedName{Namespace: "default", Name: "builder"}})
		return err == nil
	})
	var configMap corev1.ConfigMap
	if err := k8s.Get(ctx, types.NamespacedName{Namespace: "temporal", Name: temporalPermissionsConfigMap}, &configMap); err != nil {
		t.Fatalf("no permissions without KEDA: %v", err)
	}
}

// 同じ namespace に同じ役割の Agent を二つ書くと、一つが役割を受け持ち、もう一つは何も作らずに理由を status に書く。同じ秒に
// 作っても、役割の ServiceAccount を持った Agent が受け持ちを続け、受け持たない Agent の定期実行は集めない。
func TestASecondAgentForTheSameRoleWaitsAndSaysWhy(t *testing.T) {
	t.Parallel()
	k8s, stop := startEnv(t, false)
	defer stop()
	ctx := context.Background()
	first := agent("builder", "builder")
	first.Spec.Schedules = []formicav1alpha1.AgentSchedule{{Name: "nightly", Cron: "0 3 * * *", Task: "patrol"}}
	second := agent("a-builder", "builder")
	second.Spec.Schedules = []formicav1alpha1.AgentSchedule{{Name: "nightly", Cron: "0 9 * * *", Task: "patrol"}}
	if err := k8s.Create(ctx, first); err != nil {
		t.Fatal(err)
	}
	if err := k8s.Create(ctx, second); err != nil {
		t.Fatal(err)
	}
	var owner, other string
	eventually(t, "one builder owns the role and the other says why it waits", func() bool {
		var account corev1.ServiceAccount
		if k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-builder"}, &account) != nil {
			return false
		}
		controller := metav1.GetControllerOf(&account)
		if controller == nil {
			return false
		}
		owner = controller.Name
		other = map[string]string{"builder": "a-builder", "a-builder": "builder"}[owner]
		var waiting, running formicav1alpha1.Agent
		if k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: other}, &waiting) != nil || k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: owner}, &running) != nil {
			return false
		}
		w := meta.FindStatusCondition(waiting.Status.Conditions, "Ready")
		r := meta.FindStatusCondition(running.Status.Conditions, "Ready")
		return w != nil && w.Reason == "DuplicateRole" && strings.Contains(w.Message, owner) && r != nil && r.Reason != "DuplicateRole"
	})
	var configMap corev1.ConfigMap
	if err := k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: "formica-agent-" + other}, &configMap); !apierrors.IsNotFound(err) {
		t.Fatalf("the waiting builder made a config map: %v", err)
	}
	want := map[string]string{"builder": "0 3 * * *", "a-builder": "0 9 * * *"}[owner]
	eventually(t, "only the owner's schedule", func() bool {
		var schedules corev1.ConfigMap
		if k8s.Get(ctx, types.NamespacedName{Namespace: "default", Name: schedulesConfigMap}, &schedules) != nil {
			return false
		}
		data := schedules.Data["schedules.json"]
		return strings.Count(data, "builder-nightly") == 1 && strings.Contains(data, want)
	})
}

// Agent の役割は作ったあとに変えられない。変えると前の役割の資源が残り、同じ役割を待つ Agent が引き継げなくなる。
func TestTheRoleOfAnAgentCannotBeChanged(t *testing.T) {
	t.Parallel()
	k8s, stop := startEnv(t, false)
	defer stop()
	ctx := context.Background()
	a := agent("a", "builder")
	if err := k8s.Create(ctx, a); err != nil {
		t.Fatal(err)
	}
	a.Spec.Role = "judge"
	if err := k8s.Update(ctx, a); err == nil || !strings.Contains(err.Error(), "cannot be changed") {
		t.Fatalf("changing the role was not refused: %v", err)
	}
}

func TestAScheduleTakesACronExpressionOrAShortcut(t *testing.T) {
	t.Parallel()
	k8s, stop := startEnv(t, false)
	defer stop()
	ctx := context.Background()
	for i, cron := range []string{"0 0 * * *", "*/15 9-17 * * MON-FRI", "@daily"} {
		a := agent(fmt.Sprintf("good-%d", i), "pm")
		a.Spec.Schedules = []formicav1alpha1.AgentSchedule{{Name: "plan", Cron: cron, Task: "patrol"}}
		if err := k8s.Create(ctx, a); err != nil {
			t.Errorf("the cron %q was refused: %v", cron, err)
		}
		_ = k8s.Delete(ctx, a)
	}
	for i, cron := range []string{"every morning", "0 0 * *", "@sometimes", "0 0 * * * ; rm"} {
		a := agent(fmt.Sprintf("bad-%d", i), "pm")
		a.Spec.Schedules = []formicav1alpha1.AgentSchedule{{Name: "plan", Cron: cron, Task: "patrol"}}
		if err := k8s.Create(ctx, a); err == nil {
			t.Errorf("the cron %q was taken", cron)
			_ = k8s.Delete(ctx, a)
		}
	}
}

func TestAgentWithRalphNeedsReviewAndBrowser(t *testing.T) {
	t.Parallel()
	k8s, stop := startEnv(t, false)
	defer stop()
	ctx := context.Background()
	// ralph は review と browser の記録を待って run を終えるので、二つを外した Agent は API server が受けない。
	missing := agent("builder", "builder")
	missing.Spec.Extensions = []string{"coding", "ralph"}
	if err := k8s.Create(ctx, missing); err == nil || !strings.Contains(err.Error(), "ralph needs the review and browser extensions") {
		t.Fatalf("an Agent with ralph but without review and browser must be refused: %v", err)
	}
	// 選べる extension をすべて選んだ Agent も受ける。
	all := agent("judge", "judge")
	all.Spec.Extensions = []string{"coding", "lsp", "mcp", "subagent", "memory", "context", "review", "ralph", "provision", "web", "prune", "rules", "todo", "browser"}
	if err := k8s.Create(ctx, all); err != nil {
		t.Fatalf("an Agent with every selectable extension must be accepted: %v", err)
	}
	// ralph を選ばなければ、review と browser を外してよい。
	plain := agent("planner", "planner")
	plain.Spec.Extensions = []string{"coding"}
	if err := k8s.Create(ctx, plain); err != nil {
		t.Fatalf("an Agent without ralph must be accepted: %v", err)
	}
}
