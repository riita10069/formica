// formica の operator。Agent の CRD を読み、役割ごとに Pi Durable の harness の Deployment を作る。
package main

import (
	"encoding/json"
	"flag"
	"os"
	"sigs.k8s.io/controller-runtime/pkg/cache"
	"strings"
	"time"

	"k8s.io/apimachinery/pkg/runtime"
	utilruntime "k8s.io/apimachinery/pkg/util/runtime"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/healthz"
	"sigs.k8s.io/controller-runtime/pkg/log/zap"
	metricsserver "sigs.k8s.io/controller-runtime/pkg/metrics/server"

	formicav1alpha1 "github.com/riita10069/formica/operator/api/v1alpha1"
	"github.com/riita10069/formica/operator/internal/controller"
)

func main() {
	var metricsAddr, probeAddr, watchNamespace, clusterName, roleARNs, temporalAddress, temporalPrefix, temporalPermissions, harnessImage, evaluatorImage, stopURL, sandboxNamespaces string
	var leaderElection bool
	var claimMaxAge, claimInterval time.Duration
	var stopInterval time.Duration
	// metrics は既定では loopback にだけ出す。health probe は kubelet が Pod の IP に来るので Pod の中で待ち受けるが、Service は作らない。
	flag.StringVar(&metricsAddr, "metrics-bind-address", "127.0.0.1:8080", "metrics endpoint")
	flag.StringVar(&probeAddr, "health-probe-bind-address", ":8081", "health probe endpoint")
	flag.BoolVar(&leaderElection, "leader-elect", true, "run one active operator at a time")
	flag.StringVar(&watchNamespace, "namespace", "formica", "the only namespace whose Agents the operator reconciles")
	// 二つとも渡したときだけ、Agent の ServiceAccount に役割の IAM role を ACK の PodIdentityAssociation で関連付ける。
	flag.StringVar(&clusterName, "cluster-name", "", "the EKS cluster whose Pod Identity associations the operator creates through ACK")
	flag.StringVar(&roleARNs, "agent-role-arns", "", "a JSON object from each role to its IAM role ARN, Terraform's agent_role_arns")
	// 渡したときだけ、役割の harness は session を Temporal で受ける。役割ごとの namespace は、この頭に役割の名前を付けたもの。
	flag.StringVar(&harnessImage, "harness-image", "", "the harness image of this formica version, for Agents that leave image out")
	flag.StringVar(&evaluatorImage, "evaluator-image", "", "the evaluator image built from the fixed layer, for qa and judge Agents that leave image out")
	flag.StringVar(&temporalAddress, "temporal-address", "", "the Temporal frontend the harnesses take their sessions from")
	flag.StringVar(&temporalPrefix, "temporal-namespace-prefix", "formica", "the prefix of the per-role Temporal namespaces")
	flag.StringVar(&temporalPermissions, "temporal-permissions-namespace", "temporal", "the namespace of the Temporal server, where the operator writes who may use which Temporal namespace")
	// 長く使われていない SandboxClaim を消す。0 にすれば消さない。
	flag.StringVar(&sandboxNamespaces, "sandbox-namespaces", strings.Join(controller.SandboxNamespaces, ","), "the sandbox namespaces whose stale SandboxClaims the operator deletes")
	flag.DurationVar(&claimMaxAge, "sandbox-claim-max-age", 24*time.Hour, "delete a formica SandboxClaim nobody has used for this long; 0 keeps every claim")
	flag.DurationVar(&claimInterval, "sandbox-claim-gc-interval", 10*time.Minute, "how often the operator looks for stale SandboxClaims")
	// 固定層の stop.all を、固定層を読む認証の proxy から読む。入っていれば役割の Deployment を 0 にし、sandbox の claim を消す。
	flag.StringVar(&stopURL, "stop-url", "", "the credential proxy's /fixed-layer/stop, which shows the fixed layer's stop switch; empty to not watch it")
	flag.DurationVar(&stopInterval, "stop-interval", 15*time.Second, "how often to read the stop switch")
	opts := zap.Options{}
	opts.BindFlags(flag.CommandLine)
	flag.Parse()
	ctrl.SetLogger(zap.New(zap.UseFlagOptions(&opts)))

	scheme := runtime.NewScheme()
	utilruntime.Must(clientgoscheme.AddToScheme(scheme))
	utilruntime.Must(formicav1alpha1.AddToScheme(scheme))

	// 見て書くのは formica の namespace だけ。ほかの namespace に Agent を作られても、そこに Deployment は作らない。
	mgr, err := ctrl.NewManager(ctrl.GetConfigOrDie(), ctrl.Options{
		Cache:                  cache.Options{DefaultNamespaces: map[string]cache.Config{watchNamespace: {}}},
		Scheme:                 scheme,
		Metrics:                metricsserver.Options{BindAddress: metricsAddr},
		HealthProbeBindAddress: probeAddr,
		LeaderElection:         leaderElection,
		LeaderElectionID:       "formica-operator.formica.dev",
	})
	if err != nil {
		ctrl.Log.Error(err, "could not create the manager")
		os.Exit(1)
	}
	reconciler := &controller.AgentReconciler{Client: mgr.GetClient(), Scheme: mgr.GetScheme(), Temporal: controller.TemporalConfig{Address: temporalAddress, NamespacePrefix: temporalPrefix, PermissionsNamespace: temporalPermissions}, Images: controller.DefaultImages{Harness: harnessImage, Evaluator: evaluatorImage}}
	if clusterName != "" && roleARNs != "" {
		identity := &controller.PodIdentity{ClusterName: clusterName}
		if err := json.Unmarshal([]byte(roleARNs), &identity.RoleARNs); err != nil {
			ctrl.Log.Error(err, "agent-role-arns is not a JSON object of role ARNs")
			os.Exit(1)
		}
		reconciler.PodIdentity = identity
	}
	if stopURL != "" {
		reconciler.Stop = controller.NewStopSwitch(stopURL, stopInterval)
		for _, namespace := range strings.Split(sandboxNamespaces, ",") {
			if namespace = strings.TrimSpace(namespace); namespace != "" {
				reconciler.SandboxNamespaces = append(reconciler.SandboxNamespaces, namespace)
			}
		}
	}
	// cache は formica の namespace しか見ないので、Temporal と sandbox の namespace には cache を通さない client で書く。
	if temporalAddress != "" || stopURL != "" {
		direct, err := client.New(mgr.GetConfig(), client.Options{Scheme: mgr.GetScheme()})
		if err != nil {
			ctrl.Log.Error(err, "could not create the client for the Temporal namespace")
			os.Exit(1)
		}
		reconciler.Direct = direct
	}
	if err := reconciler.SetupWithManager(mgr); err != nil {
		ctrl.Log.Error(err, "could not set up the agent controller")
		os.Exit(1)
	}
	if claimMaxAge > 0 && sandboxNamespaces != "" {
		// cache は formica の namespace しか見ないので、sandbox の namespace は API server から直に読む。
		collector := &controller.SandboxClaimCollector{Reader: mgr.GetAPIReader(), Writer: mgr.GetClient(), Namespaces: strings.Split(sandboxNamespaces, ","), MaxAge: claimMaxAge, Interval: claimInterval}
		if err := mgr.Add(collector); err != nil {
			ctrl.Log.Error(err, "could not set up the sandbox claim collector")
			os.Exit(1)
		}
	}
	utilruntime.Must(mgr.AddHealthzCheck("healthz", healthz.Ping))
	utilruntime.Must(mgr.AddReadyzCheck("readyz", healthz.Ping))
	if err := mgr.Start(ctrl.SetupSignalHandler()); err != nil {
		ctrl.Log.Error(err, "the manager stopped")
		os.Exit(1)
	}
}
