// Package controller は Agent を読んで harness の Deployment を作る。
package controller

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/utils/ptr"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"
	"sigs.k8s.io/controller-runtime/pkg/handler"
	"sigs.k8s.io/controller-runtime/pkg/log"
	"sigs.k8s.io/controller-runtime/pkg/manager"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"
	"sigs.k8s.io/controller-runtime/pkg/source"

	formicav1alpha1 "github.com/riita10069/formica/operator/api/v1alpha1"
)

const (
	configMountPath = "/etc/formica"
	// ConfigMap から読む skill を置く場所。skill ごとに <名前>/SKILL.md として置く。
	skillsMountPath  = "/etc/formica-skills"
	secretsMountPath = "/var/run/formica/secrets" //nolint:gosec // 秘密を置くディレクトリの場所で、秘密そのものではない

	roleLabel  = "formica.dev/role"
	agentLabel = "formica.dev/agent"
)

// scaledObjectGVK は KEDA の ScaledObject。KEDA が入っているクラスタでだけ使い、仕事の無い役割を 0 まで縮める。
var scaledObjectGVK = schema.GroupVersionKind{Group: "keda.sh", Version: "v1alpha1", Kind: "ScaledObject"}

// podIdentityGVK は EKS Capabilities の ACK の PodIdentityAssociation。Agent ごとの ServiceAccount に、Terraform が作った役割の
// IAM role を関連付ける。ACK の CRD がある cluster で、役割の role が渡されているときだけ作る。
var podIdentityGVK = schema.GroupVersionKind{Group: "eks.services.k8s.aws", Version: "v1alpha1", Kind: "PodIdentityAssociation"}

// PodIdentity は、Agent の ServiceAccount に関連付ける IAM role。role と権限は Terraform が最小にして作り、operator は名前で引くだけ。
type PodIdentity struct {
	ClusterName string
	// 役割から IAM role の ARN へ。Terraform の agent_role_arns の出力。
	RoleARNs map[string]string
}

// readyFile は、harness が依る proxy の答えを確かめ終えたときに置く印。/tmp は Pod ごとの emptyDir。
const readyFile = "/tmp/formica-ready"

// resyncEvery は、見張らない資源の食い違いを直すために Agent を見直す間隔。
const resyncEvery = 5 * time.Minute

// rolesUsingWeb は web の道具を持つ役割。web の proxy に名乗る、その proxy 専用の audience の token をつなぐ。
var rolesUsingWeb = []string{"pm", "planner", "builder", "outer", "meta", "secretary"}

// rolesUsingKubernetes は Kubernetes の API を使う役割。重い sandbox を SandboxClaim で取る役割と、Job を作る改善のループと、
// 話す人の token を TokenReview で確かめる secretary。ほかの役割の Pod には ServiceAccount のトークンをつながない。
var rolesUsingKubernetes = []string{"builder", "judge", "outer", "meta", "secretary"}

// 一つの Pod が開く Aurora の接続の数。harness の pool の上限と同じにする。
const connectionsPerPod = 20

// 省いたときの、一つの Pod が同時に動かす session の数。
const defaultCapacity = 8

// defaultModel は、Agent が model を書かなかったときのモデル。formica はどの役割も、Bedrock で使える最も強いモデルで確かめて
// いる。tenets は何も書かない Agent が一番強く動くことを求めるので、軽いモデルを既定にしない。smallModel を書かなければ、要約と
// 下調べもこのモデルで動く。
var defaultModel = formicav1alpha1.ModelRef{Provider: "amazon-bedrock", ModelID: "global.anthropic.claude-opus-5-5"}

// modelOf は、役割の会話のモデル。Agent が書かなければ既定を使う。
func modelOf(agent *formicav1alpha1.Agent) formicav1alpha1.ModelRef {
	if agent.Spec.Model != nil {
		return *agent.Spec.Model
	}
	return defaultModel
}

// residentRoles は、Pod を 0 にしない役割。triage は bus の SQS を読んで外の知らせを役割の mailbox に配る。KEDA は Aurora の
// session と mailbox しか数えないので、triage を 0 にすると SQS に溜まった知らせを見回りの間隔まで誰も読まない。ほかの役割に
// 届く知らせは triage が mailbox に書き、KEDA がそれを数えて起こすので、仕事が無ければ 0 にする。secretary は話す場所の入口を
// Pod の loopback に開き、CLI は kubectl port-forward でそこに届くので、0 にすると話せない。
var residentRoles = []string{"triage", "secretary"}

// replicasOf は、役割の Pod の数の幅。Agent が書かなければ役割の既定を使う。
func replicasOf(agent *formicav1alpha1.Agent) formicav1alpha1.ReplicaSpec {
	if agent.Spec.Replicas != nil {
		return *agent.Spec.Replicas
	}
	if slices.Contains(residentRoles, agent.Spec.Role) {
		return formicav1alpha1.ReplicaSpec{Min: 1, Max: 10}
	}
	return formicav1alpha1.ReplicaSpec{Min: 0, Max: 10}
}

// capacityOf は、一つの Pod が同時に動かす session の数。
func capacityOf(agent *formicav1alpha1.Agent) int32 {
	if agent.Spec.Capacity != nil {
		return *agent.Spec.Capacity
	}
	return defaultCapacity
}

// rolesUsingSandbox は、作業の session を初めから重い sandbox で開く役割。harness の builder、judge、meta の作業の session は、
// Agent の YAML に sandbox を書かなくても重い sandbox を取る。
var rolesUsingSandbox = []string{"builder", "judge", "meta"}

// usesSandbox は、Agent が重い sandbox を使うか。sandbox の数の上限と、長い猶予は、これで決める。harness と同じく役割で決め、
// ほかの役割は YAML に sandbox を書いたときだけ使うとみなす。YAML だけで決めると、sandbox を消した builder の Pod が sandbox の
// 上限を越えて増え、縮めるときに sandbox を眠らせ終える前に殺される。Kubernetes の API を使うかどうかとは分ける。outer は Job を
// 作るが sandbox は持たないので、sandbox の上限で Pod を止めない。
func usesSandbox(agent *formicav1alpha1.Agent) bool {
	return agent.Spec.Sandbox != nil || slices.Contains(rolesUsingSandbox, agent.Spec.Role)
}

// usesKubernetes は、Pod に ServiceAccount のトークンをつなぐか。重い sandbox は SandboxClaim を Kubernetes の API で取るので、
// YAML に sandbox を書いた役割にもつなぐ。sandbox の namespace で claim を作れるかは、instance が置く RoleBinding が決める。
// doNotDisrupt は、Karpenter と EKS Auto Mode が node を詰め直すときに、その Pod を追い出さない印。
const doNotDisrupt = "karpenter.sh/do-not-disrupt"

func usesKubernetes(agent *formicav1alpha1.Agent) bool {
	return slices.Contains(rolesUsingKubernetes, agent.Spec.Role) || usesSandbox(agent)
}

// desiredReplicasQuery は、KEDA が Aurora に聞く Pod の数の問い合わせ。sandbox を使う Agent だけに sandbox の上限をかける。
func desiredReplicasQuery(agent *formicav1alpha1.Agent) string {
	return fmt.Sprintf("SELECT formica.desired_replicas('%s', %d, %d, %t)", agent.Spec.Role, capacityOf(agent), connectionsPerPod, usesSandbox(agent))
}

// gracePeriodOf は、止める Pod が session を閉じて引き継ぐまでに待つ秒数。sandbox で長いツール呼び出しを動かす役割は、
// ツール呼び出しの上限より長くとる。
func gracePeriodOf(agent *formicav1alpha1.Agent) int64 {
	if usesSandbox(agent) {
		return 900
	}
	return 120
}

// TemporalConfig は、session を Temporal で配るときの接続。Address が空なら、harness は Aurora の lease を見て自分で拾う。
type TemporalConfig struct {
	Address         string
	NamespacePrefix string
	// PermissionsNamespace は、Temporal の server が読む権限の対応の ConfigMap を置く namespace。
	PermissionsNamespace string
}

// AgentReconciler は Agent を読み、役割ごとの harness を動かす。
// RoleDefaultsConfigMap は、役割の既定の環境変数を置く ConfigMap の名前。置き場、バケット、mock の URL のような instance で
// 決まる値を、Agent の YAML に書かなくても役割が動くように、instance が役割ごとに置く。
func RoleDefaultsConfigMap(role string) string {
	return "formica-role-" + role
}

// secretNamesOf は、Pod につなぐ Secret の名前を返す。Agent が書かなければ役割の既定を使う。データベースの利用者は役割の
// 権限で分ける。builder は自分の session の行だけを書ける利用者、Outer は設定の版の schema を持つ利用者でつなぐ。GitHub は
// 役割の App の Secret、Slack を使う triage と PM には Slack の Secret も渡す。
func secretNamesOf(agent *formicav1alpha1.Agent) []string {
	if len(agent.Spec.SecretNames) > 0 {
		return agent.Spec.SecretNames
	}
	database := "formica-database"
	switch agent.Spec.Role {
	case "builder":
		database = "formica-database-builder"
	case "outer":
		database = "formica-database-outer"
	}
	// GitHub の App と Slack の bot の秘密は、役割の Pod にはつながない。認証の proxy だけが持ち、役割は proxy に名乗る。
	return []string{database}
}

// DefaultImages は、Agent が image を書かなかったときのイメージ。holdout を読む qa と judge は、固定層から作る evaluator の
// イメージで動かす。Meta が自動で merge できる builder のコードが入った harness のイメージで、holdout を読ませないため。
type DefaultImages struct {
	Harness   string
	Evaluator string
}

// of は役割の既定のイメージを返す。
func (d DefaultImages) of(role string) string {
	if role == "qa" || role == "judge" {
		return d.Evaluator
	}
	return d.Harness
}

type AgentReconciler struct {
	client.Client
	Scheme *runtime.Scheme
	// PodIdentity が nil なら、関連付けは作らない。手元の cluster や、Terraform が関連付けを作る環境で使う。
	PodIdentity *PodIdentity
	// Temporal の接続。空なら harness は Aurora の lease を見て自分で拾う。
	Temporal TemporalConfig
	// Images は、image を書かない Agent に使う formica の今の版のイメージ。
	Images DefaultImages
	// Direct は cache を通さない client。cache は formica の namespace しか見ないので、Temporal の namespace の権限の対応はこれで書く。
	Direct client.Client
	// Stop は固定層の stop.all。入っている間は、どの役割の Deployment も 0 にし、sandbox の claim を消す。nil なら見ない。
	Stop *StopSwitch
	// SandboxNamespaces は、止めるときに SandboxClaim を消す namespace。
	SandboxNamespaces []string
}

// +kubebuilder:rbac:groups=formica.dev,resources=agents,verbs=get;list;watch,namespace=formica
// +kubebuilder:rbac:groups=formica.dev,resources=agents/status,verbs=get;update;patch,namespace=formica
// +kubebuilder:rbac:groups="",resources=configmaps;serviceaccounts,verbs=get;list;watch;create;update;patch,namespace=formica
// Temporal の namespace では、権限の対応の ConfigMap だけを読み書きする。Helm が置く Temporal の server の設定には触れず、
// operator が乗っ取られても authorizer を外せない。RBAC の create は名前で絞れないので与えず、対応の ConfigMap は
// deploy/temporal/temporal.yaml が先に置く。
// +kubebuilder:rbac:groups="",resources=configmaps,verbs=get;update;patch,namespace=temporal,resourceNames=formica-temporal-permissions
// +kubebuilder:rbac:groups=apps,resources=deployments,verbs=get;list;watch;create;update;patch,namespace=formica
// +kubebuilder:rbac:groups=policy,resources=poddisruptionbudgets,verbs=get;list;watch;create;update;patch,namespace=formica
// +kubebuilder:rbac:groups=keda.sh,resources=scaledobjects,verbs=get;list;watch;create;update;patch,namespace=formica
// +kubebuilder:rbac:groups=eks.services.k8s.aws,resources=podidentityassociations,verbs=get;list;watch;create;update;patch,namespace=formica
// 固定層の停止スイッチが入ったときに、役割の sandbox の claim を消す。作るのは役割の harness で、operator は消すだけ。
// +kubebuilder:rbac:groups=extensions.agents.x-k8s.io,resources=sandboxclaims,verbs=list;delete,namespace=formica-sandbox
// +kubebuilder:rbac:groups=extensions.agents.x-k8s.io,resources=sandboxclaims,verbs=list;delete,namespace=formica-judge-sandbox
// +kubebuilder:rbac:groups=extensions.agents.x-k8s.io,resources=sandboxclaims,verbs=list;delete,namespace=formica-meta-sandbox

// Reconcile は Agent ごとに ConfigMap、ServiceAccount、Deployment、PodDisruptionBudget と、あれば ScaledObject をそろえる。
func (r *AgentReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	logger := log.FromContext(ctx)
	var agent formicav1alpha1.Agent
	if err := r.Get(ctx, req.NamespacedName, &agent); err != nil {
		if apierrors.IsNotFound(err) {
			// 消えた Agent の定期実行と Temporal の権限も、集めた ConfigMap から外す。
			if err := r.reconcileSchedules(ctx, req.Namespace); err != nil {
				return ctrl.Result{}, err
			}
			return ctrl.Result{}, r.reconcileTemporalPermissions(ctx, req.Namespace)
		}
		return ctrl.Result{}, err
	}

	// ServiceAccount、IAM の関連付け、Temporal の namespace は役割ごとに一つなので、同じ namespace に同じ役割の Agent は一つ
	// だけにする。先に作った Agent が役割を持ち、あとから作った Agent は何も作らずに理由を status に書く。
	if owner, err := r.roleOwner(ctx, &agent); err != nil {
		return ctrl.Result{}, err
	} else if owner != agent.Name {
		agent.Status.ObservedGeneration = agent.Generation
		meta.SetStatusCondition(&agent.Status.Conditions, metav1.Condition{
			Type: "Ready", Status: metav1.ConditionFalse, Reason: "DuplicateRole", ObservedGeneration: agent.Generation,
			Message: fmt.Sprintf("the Agent %s already runs the %s role in this namespace; remove one of them", owner, agent.Spec.Role),
		})
		if err := r.Status().Update(ctx, &agent); err != nil && !apierrors.IsConflict(err) {
			return ctrl.Result{}, err
		}
		return ctrl.Result{RequeueAfter: time.Minute}, nil
	}

	// image を書かない Agent は、役割の既定のイメージで動かす。既定も無ければ何も作らず、理由を status に書く。
	if agent.Spec.Image == "" {
		agent.Spec.Image = r.Images.of(agent.Spec.Role)
	}
	if agent.Spec.Image == "" {
		agent.Status.ObservedGeneration = agent.Generation
		meta.SetStatusCondition(&agent.Status.Conditions, metav1.Condition{
			Type: "Ready", Status: metav1.ConditionFalse, Reason: "NoImage", ObservedGeneration: agent.Generation,
			Message: "the Agent has no image and the operator was started without a default image for its role",
		})
		if err := r.Status().Update(ctx, &agent); err != nil && !apierrors.IsConflict(err) {
			return ctrl.Result{}, err
		}
		return ctrl.Result{RequeueAfter: time.Minute}, nil
	}

	config, err := agentConfig(&agent)
	if err != nil {
		return ctrl.Result{}, err
	}
	configMap := &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: "formica-agent-" + agent.Name, Namespace: agent.Namespace}}
	if _, err := controllerutil.CreateOrUpdate(ctx, r.Client, configMap, func() error {
		configMap.Labels = labels(&agent)
		configMap.Data = map[string]string{"agent.json": config}
		return controllerutil.SetControllerReference(&agent, configMap, r.Scheme)
	}); err != nil {
		return ctrl.Result{}, fmt.Errorf("config map: %w", err)
	}

	serviceAccount := &corev1.ServiceAccount{ObjectMeta: metav1.ObjectMeta{Name: serviceAccountName(&agent), Namespace: agent.Namespace}}
	if _, err := controllerutil.CreateOrUpdate(ctx, r.Client, serviceAccount, func() error {
		serviceAccount.Labels = labels(&agent)
		// Pod Identity の関連付けは ACK の PodIdentityAssociation で作る。トークンは Kubernetes の API を使う役割にだけつなぐ。
		serviceAccount.AutomountServiceAccountToken = ptr.To(usesKubernetes(&agent))
		return controllerutil.SetControllerReference(&agent, serviceAccount, r.Scheme)
	}); err != nil {
		return ctrl.Result{}, fmt.Errorf("service account: %w", err)
	}

	// Pod Identity の env は Pod を作るときの admission でしか入らない。ACK が AWS の側に関連付けを作り終える前に Deployment の
	// Pod ができると、その Pod は node の role で AWS を呼び続け、KEDA が入れ替えない Pod は人が消すまで直らない。初めて
	// Deployment を作るのは、関連付けができたあとにする。
	associated, err := r.reconcilePodIdentity(ctx, &agent, serviceAccount.Name)
	if err != nil {
		return ctrl.Result{}, err
	}
	keda, err := r.kedaInstalled()
	if err != nil {
		return ctrl.Result{}, err
	}
	deployment := &appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "formica-" + agent.Name, Namespace: agent.Namespace}}
	if !associated {
		if err := r.Get(ctx, client.ObjectKeyFromObject(deployment), deployment); apierrors.IsNotFound(err) {
			return ctrl.Result{RequeueAfter: 5 * time.Second}, nil
		} else if err != nil {
			return ctrl.Result{}, err
		}
	}
	// 固定層の stop.all が入っていれば、どの役割も 0 にする。harness の process のコードが停止スイッチを無視しても、Pod が無ければ
	// 何も動かない。外れれば、KEDA か Agent の min に戻す。
	stopped := r.Stop.Stopped()
	if _, err := controllerutil.CreateOrUpdate(ctx, r.Client, deployment, func() error {
		mutateDeployment(deployment, &agent, configMap.Name, keda, r.Temporal, stopped)
		return controllerutil.SetControllerReference(&agent, deployment, r.Scheme)
	}); err != nil {
		return ctrl.Result{}, fmt.Errorf("deployment: %w", err)
	}

	budget := &policyv1.PodDisruptionBudget{ObjectMeta: metav1.ObjectMeta{Name: "formica-" + agent.Name, Namespace: agent.Namespace}}
	if _, err := controllerutil.CreateOrUpdate(ctx, r.Client, budget, func() error {
		budget.Labels = labels(&agent)
		// 落ちる Pod の session は lease が切れて別の Pod が拾うが、一度に全部が止まらないようにする。
		budget.Spec.MaxUnavailable = ptr.To(intstr.FromInt32(1))
		budget.Spec.Selector = &metav1.LabelSelector{MatchLabels: selector(&agent)}
		return controllerutil.SetControllerReference(&agent, budget, r.Scheme)
	}); err != nil {
		return ctrl.Result{}, fmt.Errorf("pod disruption budget: %w", err)
	}

	// 定期実行と Temporal の権限は、KEDA の有無と関わらない。role の Pod は KEDA が無くても Temporal に名乗るので、
	// 権限の対応が無ければどの worker も拒まれる。
	if err := r.reconcileSchedules(ctx, agent.Namespace); err != nil {
		return ctrl.Result{}, err
	}
	if err := r.reconcileTemporalPermissions(ctx, agent.Namespace); err != nil {
		return ctrl.Result{}, err
	}
	if keda {
		if err := r.reconcileScaledObject(ctx, &agent, deployment.Name, stopped); err != nil {
			return ctrl.Result{}, err
		}
	}
	if stopped && usesSandbox(&agent) {
		// Agent Sandbox の CRD が無い cluster では、消す claim も無い。
		if err := r.releaseSandboxes(ctx); err != nil && !meta.IsNoMatchError(err) {
			return ctrl.Result{}, err
		}
	}

	ready := deployment.Status.ReadyReplicas
	condition := metav1.Condition{Type: "Ready", Status: metav1.ConditionTrue, Reason: "Reconciled", Message: "the harness Deployment is up to date", ObservedGeneration: agent.Generation}
	if ready == 0 && replicasOf(&agent).Min > 0 {
		condition.Status = metav1.ConditionFalse
		condition.Reason = "Starting"
		condition.Message = "waiting for the harness Pods"
	}
	if stopped {
		condition.Status = metav1.ConditionFalse
		condition.Reason = "Stopped"
		condition.Message = "the fixed layer's stop.all is set; the harness is scaled to 0 and its sandboxes are released"
	}
	agent.Status.ObservedGeneration = agent.Generation
	agent.Status.ReadyReplicas = ready
	meta.SetStatusCondition(&agent.Status.Conditions, condition)
	if err := r.Status().Update(ctx, &agent); err != nil {
		if apierrors.IsConflict(err) {
			// 別の書き込みと重なったら、少し待って読み直す。
			return ctrl.Result{RequeueAfter: time.Second}, nil
		}
		return ctrl.Result{}, err
	}
	logger.V(1).Info("reconciled agent", "role", agent.Spec.Role, "keda", keda, "stopped", stopped)
	// 止めている間も、役割の harness が止まる前に取った claim が残らないよう、短い間隔で見直す。
	if stopped {
		return ctrl.Result{RequeueAfter: 30 * time.Second}, nil
	}
	// ScaledObject と PodIdentityAssociation は CRD が無い cluster もあるので見張らない。消されたり書き換えられたりしても次の
	// Agent の変更か十時間ごとの見直しまで戻らず、0 の役割が起きなくなるので、決まった間隔で見直す。
	return ctrl.Result{RequeueAfter: resyncEvery}, nil
}

// reconcilePodIdentity は、Agent の ServiceAccount と役割の IAM role の関連付けを、ACK の PodIdentityAssociation として作る。
// 関連付けるのは Agent の役割の role だけで、Agent の YAML から別の role は選べない。ACK の role も、Terraform が formica の役割の
// role の PassRole だけを許している。
// reconcilePodIdentity は関連付けをそろえ、ACK が AWS の側に作り終えたかを返す。Pod Identity を使わない cluster では、いつも作り終えている。
func (r *AgentReconciler) reconcilePodIdentity(ctx context.Context, agent *formicav1alpha1.Agent, serviceAccount string) (bool, error) {
	if r.PodIdentity == nil {
		return true, nil
	}
	role, ok := r.PodIdentity.RoleARNs[agent.Spec.Role]
	if !ok {
		return false, fmt.Errorf("no IAM role for the %s role", agent.Spec.Role)
	}
	if _, err := r.RESTMapper().RESTMapping(podIdentityGVK.GroupKind(), podIdentityGVK.Version); err != nil {
		if meta.IsNoMatchError(err) {
			return false, fmt.Errorf("the ACK PodIdentityAssociation CRD is missing; enable the EKS ACK capability: %w", err)
		}
		return false, err
	}
	association := &unstructured.Unstructured{}
	association.SetGroupVersionKind(podIdentityGVK)
	association.SetName("formica-" + agent.Name)
	association.SetNamespace(agent.Namespace)
	_, err := controllerutil.CreateOrUpdate(ctx, r.Client, association, func() error {
		association.SetLabels(labels(agent))
		spec := map[string]any{
			"clusterName":    r.PodIdentity.ClusterName,
			"namespace":      agent.Namespace,
			"serviceAccount": serviceAccount,
			"roleARN":        role,
		}
		if err := unstructured.SetNestedField(association.Object, spec, "spec"); err != nil {
			return err
		}
		return controllerutil.SetControllerReference(agent, association, r.Scheme)
	})
	if err != nil {
		return false, fmt.Errorf("pod identity association: %w", err)
	}
	id, _, _ := unstructured.NestedString(association.Object, "status", "associationID")
	return id != "", nil
}

func (r *AgentReconciler) kedaInstalled() (bool, error) {
	_, err := r.RESTMapper().RESTMapping(scaledObjectGVK.GroupKind(), scaledObjectGVK.Version)
	if meta.IsNoMatchError(err) {
		return false, nil
	}
	return err == nil, err
}

// reconcileScaledObject は、その役割の Pod の数を KEDA に決めさせる ScaledObject を作る。数は Aurora の desired_replicas が、
// 仕事のある session と動いている session から決め、固定層の scaling の上限 (Bedrock の TPM、Aurora の接続、sandbox の数) で
// 抑える。増やすときは速く、減らすときは一分に一つずつ、五分続けて仕事が少ないときだけ減らし、仕事が無くなれば 0 にする。
// 止まる Pod は session を閉じて lease を手放し、別の Pod が続きから開く。
func (r *AgentReconciler) reconcileScaledObject(ctx context.Context, agent *formicav1alpha1.Agent, deployment string, stopped bool) error {
	scaled := &unstructured.Unstructured{}
	scaled.SetGroupVersionKind(scaledObjectGVK)
	scaled.SetName("formica-" + agent.Name)
	scaled.SetNamespace(agent.Namespace)
	_, err := controllerutil.CreateOrUpdate(ctx, r.Client, scaled, func() error {
		scaled.SetLabels(labels(agent))
		// 止めている間は、KEDA に Pod を増やさせない。外すと KEDA がまた数を決める。人が自分で止めた pause は、停止スイッチを
		// 外しても残す。operator が付けた pause だけを印で見分けて外す。
		annotations := scaled.GetAnnotations()
		if annotations == nil {
			annotations = map[string]string{}
		}
		if stopped {
			if _, paused := annotations[kedaPausedReplicas]; !paused {
				annotations[kedaPausedReplicas] = "0"
				annotations[pausedByStop] = "true"
			}
		} else if annotations[pausedByStop] == "true" {
			delete(annotations, kedaPausedReplicas)
			delete(annotations, pausedByStop)
		}
		scaled.SetAnnotations(annotations)
		spec := map[string]any{
			"scaleTargetRef":  map[string]any{"name": deployment},
			"minReplicaCount": int64(replicasOf(agent).Min),
			"maxReplicaCount": int64(replicasOf(agent).Max),
			"pollingInterval": int64(15),
			"cooldownPeriod":  int64(300),
			"advanced": map[string]any{
				"horizontalPodAutoscalerConfig": map[string]any{
					"behavior": map[string]any{
						"scaleUp": map[string]any{
							"stabilizationWindowSeconds": int64(0),
							"policies":                   []any{map[string]any{"type": "Pods", "value": int64(4), "periodSeconds": int64(30)}},
						},
						"scaleDown": map[string]any{
							"stabilizationWindowSeconds": int64(300),
							"policies":                   []any{map[string]any{"type": "Pods", "value": int64(1), "periodSeconds": int64(60)}},
						},
					},
				},
			},
			"triggers": []any{map[string]any{
				"type": "postgresql",
				"metadata": map[string]any{
					"query": desiredReplicasQuery(agent),
					// 値は Pod の数そのものなので、一つの Pod あたり 1 を目標にする。0 なら 0 まで縮め、1 以上で 0 から起こす。
					"targetQueryValue":           "1",
					"activationTargetQueryValue": "0",
				},
				"authenticationRef": map[string]any{"name": "formica-database"},
			}},
		}
		if err := unstructured.SetNestedField(scaled.Object, spec, "spec"); err != nil {
			return err
		}
		return controllerutil.SetControllerReference(agent, scaled, r.Scheme)
	})
	if err != nil {
		return fmt.Errorf("scaled object: %w", err)
	}
	return nil
}

// temporalPermissionsConfigMap は、Temporal の server の ClaimMapper が読む、ServiceAccount と namespace の権限の対応。
const temporalPermissionsConfigMap = "formica-temporal-permissions"

// reconcileTemporalPermissions は、Agent から Temporal の権限の対応を作る。役割の ServiceAccount は自分の役割の namespace の
// writer、dispatcher と運用者の ServiceAccount はすべての役割の namespace の writer。運用者の操作 (探す、止める、続ける、
// まとめて操作する、やり直す) はどれも namespace の writer で足りるので、admin は誰にも与えない。
// Temporal の既定の authorizer は権限を大小で比べ、activity の poll と worker の heartbeat に writer を求めるので、役割にも
// 自分の namespace の writer を与える。ほかの役割の namespace には何も与えない。Agent を足せば、その役割の namespace と権限も Agent の YAML から決まる。
func (r *AgentReconciler) reconcileTemporalPermissions(ctx context.Context, namespace string) error {
	if r.Temporal.Address == "" || r.Temporal.PermissionsNamespace == "" {
		return nil
	}
	owners, agents, err := r.roleOwners(ctx, namespace)
	if err != nil {
		return err
	}
	permissions := map[string]map[string]string{}
	all := map[string]string{}
	for _, agent := range agents {
		// 役割を受け持たない Agent は何も作らないので、権限も足さない。
		if owners[agent.Spec.Role] != agent.Name {
			continue
		}
		temporalNamespace := r.Temporal.NamespacePrefix + "-" + agent.Spec.Role
		permissions[namespace+"/"+serviceAccountName(&agent)] = map[string]string{temporalNamespace: "writer"}
		all[temporalNamespace] = "writer"
	}
	permissions[namespace+"/formica-dispatcher"] = all
	permissions[namespace+"/formica-ops"] = all
	data, err := json.Marshal(permissions)
	if err != nil {
		return err
	}
	writer := r.Direct
	if writer == nil {
		writer = r.Client
	}
	configMap := &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: temporalPermissionsConfigMap, Namespace: r.Temporal.PermissionsNamespace}}
	_, err = controllerutil.CreateOrUpdate(ctx, writer, configMap, func() error {
		configMap.Labels = map[string]string{"app.kubernetes.io/managed-by": "formica-operator"}
		configMap.Data = map[string]string{"permissions.json": string(data)}
		return nil
	})
	if err != nil {
		return fmt.Errorf("temporal permissions: %w", err)
	}
	return nil
}

// schedulesConfigMap は、namespace のすべての Agent の schedules を集めた ConfigMap の名前。dispatcher がこれを読む。
const schedulesConfigMap = "formica-schedules"

// reconcileSchedules は、namespace のすべての Agent の schedules を一つの ConfigMap に集める。Agent を足しても消しても、
// 定期実行は Agent の YAML から決まる。
func (r *AgentReconciler) reconcileSchedules(ctx context.Context, namespace string) error {
	owners, agents, err := r.roleOwners(ctx, namespace)
	if err != nil {
		return err
	}
	type entry struct {
		Role string `json:"role"`
		Name string `json:"name"`
		Cron string `json:"cron"`
		Task string `json:"task"`
	}
	entries := []entry{}
	for _, agent := range agents {
		// 役割を受け持たない Agent の定期実行は集めない。同じ名前の Schedule を二つの Agent が奪い合わないようにする。
		if owners[agent.Spec.Role] != agent.Name {
			continue
		}
		for _, schedule := range agent.Spec.Schedules {
			// 前の版で content だけを書いた Agent は task を持たない。種類の無い定期実行は集めず、空の依頼を書かせない。
			if schedule.Task == "" {
				continue
			}
			entries = append(entries, entry{Role: agent.Spec.Role, Name: agent.Spec.Role + "-" + schedule.Name, Cron: schedule.Cron, Task: schedule.Task})
		}
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name < entries[j].Name })
	data, err := json.Marshal(entries)
	if err != nil {
		return err
	}
	configMap := &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: schedulesConfigMap, Namespace: namespace}}
	_, err = controllerutil.CreateOrUpdate(ctx, r.Client, configMap, func() error {
		configMap.Labels = map[string]string{"app.kubernetes.io/managed-by": "formica-operator"}
		configMap.Data = map[string]string{"schedules.json": string(data)}
		return nil
	})
	if err != nil {
		return fmt.Errorf("schedules: %w", err)
	}
	return nil
}

// agentConfig は harness が /etc/formica/agent.json として読む設定。秘密は入れない。
func agentConfig(agent *formicav1alpha1.Agent) (string, error) {
	config := map[string]any{"role": agent.Spec.Role, "model": modelOf(agent)}
	if agent.Spec.SmallModel != nil {
		config["smallModel"] = agent.Spec.SmallModel
	}
	if agent.Spec.ContextWindow != nil {
		config["contextWindow"] = *agent.Spec.ContextWindow
	}
	if agent.Spec.ExtensionSettings != nil {
		config["extensionSettings"] = agent.Spec.ExtensionSettings
	}
	if agent.Spec.ThinkingLevel != "" {
		config["thinkingLevel"] = agent.Spec.ThinkingLevel
	}
	if agent.Spec.Extensions != nil {
		config["extensions"] = agent.Spec.Extensions
	}
	if len(agent.Spec.LSP) > 0 {
		config["lsp"] = agent.Spec.LSP
	}
	if len(agent.Spec.MCP) > 0 {
		config["mcp"] = agent.Spec.MCP
	}
	if agent.Spec.Sandbox != nil {
		config["sandbox"] = agent.Spec.Sandbox
	}
	// skills は、書かなかったときと空の list を書いたときを分けて渡す。書かなければ役割の既定、空なら skill を入れない。
	if agent.Spec.Skills != nil {
		skills := make([]map[string]string, 0, len(agent.Spec.Skills))
		for _, skill := range agent.Spec.Skills {
			entry := map[string]string{"name": skill.Name}
			if skill.ConfigMap != nil {
				entry["path"] = skillsMountPath + "/" + skill.Name + "/SKILL.md"
			}
			if skill.Sha256 != "" {
				entry["sha256"] = skill.Sha256
			}
			skills = append(skills, entry)
		}
		config["skills"] = skills
	}
	if agent.Spec.MaxTurns != nil {
		config["maxTurns"] = *agent.Spec.MaxTurns
	}
	if agent.Spec.Harness != nil {
		config["harness"] = agent.Spec.Harness
	}
	out, err := json.Marshal(config)
	return string(out), err
}

// roleOwners は、namespace の役割ごとに、その役割を受け持つ Agent の名前。役割の ServiceAccount をすでに持つ Agent を先に選ぶ。
// 作った時刻は一秒の細かさしかないので、同じ秒に作った二つの Agent の名前の順で選ぶと、先に ServiceAccount を作った Agent が
// あとから DuplicateRole になり、選ばれた Agent は ServiceAccount を持てずに止まる。ServiceAccount がまだ無ければ、先に作った
// Agent を選び、同じ時刻なら名前の順で先のものにする。
func (r *AgentReconciler) roleOwners(ctx context.Context, namespace string) (map[string]string, []formicav1alpha1.Agent, error) {
	var agents formicav1alpha1.AgentList
	if err := r.List(ctx, &agents, client.InNamespace(namespace)); err != nil {
		return nil, nil, fmt.Errorf("agents: %w", err)
	}
	live := []formicav1alpha1.Agent{}
	for _, agent := range agents.Items {
		if agent.DeletionTimestamp.IsZero() {
			live = append(live, agent)
		}
	}
	owners := map[string]string{}
	chosen := map[string]*formicav1alpha1.Agent{}
	for i := range live {
		agent := &live[i]
		role := agent.Spec.Role
		if _, ok := owners[role]; ok && chosen[role] == nil {
			continue
		}
		if _, ok := owners[role]; !ok {
			var account corev1.ServiceAccount
			err := r.Get(ctx, types.NamespacedName{Namespace: namespace, Name: serviceAccountName(agent)}, &account)
			if err != nil && !apierrors.IsNotFound(err) {
				return nil, nil, fmt.Errorf("service account: %w", err)
			}
			if controller := metav1.GetControllerOf(&account); err == nil && controller != nil && controller.Kind == "Agent" {
				for k := range live {
					if live[k].Name == controller.Name && live[k].Spec.Role == role {
						owners[role] = controller.Name
					}
				}
				if _, ok := owners[role]; ok {
					continue
				}
			}
		}
		current := chosen[role]
		if current == nil || agent.CreationTimestamp.Before(&current.CreationTimestamp) || (agent.CreationTimestamp.Equal(&current.CreationTimestamp) && agent.Name < current.Name) {
			chosen[role] = agent
			owners[role] = agent.Name
		}
	}
	return owners, live, nil
}

// roleOwner は、namespace の中で Agent の役割を受け持つ Agent の名前。
func (r *AgentReconciler) roleOwner(ctx context.Context, agent *formicav1alpha1.Agent) (string, error) {
	owners, _, err := r.roleOwners(ctx, agent.Namespace)
	if err != nil {
		return "", err
	}
	return owners[agent.Spec.Role], nil
}

func serviceAccountName(agent *formicav1alpha1.Agent) string {
	return "formica-" + agent.Spec.Role
}

func selector(agent *formicav1alpha1.Agent) map[string]string {
	return map[string]string{agentLabel: agent.Name}
}

func labels(agent *formicav1alpha1.Agent) map[string]string {
	return map[string]string{
		"app.kubernetes.io/name":       "formica",
		"app.kubernetes.io/component":  "harness",
		"app.kubernetes.io/managed-by": "formica-operator",
		roleLabel:                      agent.Spec.Role,
		agentLabel:                     agent.Name,
	}
}

// mutateDeployment は harness の Deployment の形を決める。状態を持たない Pod で、root で動かさず、
// 書き込めるのは一時ディレクトリだけにする。rolling update では一つずつ入れ替え、止まる Pod は lease を手放す。
func mutateDeployment(deployment *appsv1.Deployment, agent *formicav1alpha1.Agent, configMap string, keda bool, temporal TemporalConfig, stopped bool) {
	deployment.Labels = labels(agent)
	switch {
	case stopped:
		// 固定層の stop.all が入っていれば 0 にする。KEDA は paused-replicas で止める。
		deployment.Spec.Replicas = ptr.To(int32(0))
	case !keda || deployment.Spec.Replicas == nil:
		// KEDA が入っていれば Pod の数は KEDA が決める。無ければ min と 1 の大きい方で動かす。
		deployment.Spec.Replicas = ptr.To(max(replicasOf(agent).Min, 1))
	}
	deployment.Spec.Selector = &metav1.LabelSelector{MatchLabels: selector(agent)}
	deployment.Spec.Strategy = appsv1.DeploymentStrategy{
		Type: appsv1.RollingUpdateDeploymentStrategyType,
		RollingUpdate: &appsv1.RollingUpdateDeployment{
			MaxUnavailable: ptr.To(intstr.FromInt32(0)),
			MaxSurge:       ptr.To(intstr.FromInt32(1)),
		},
	}
	env := []corev1.EnvVar{
		{Name: "POD_NAME", ValueFrom: &corev1.EnvVarSource{FieldRef: &corev1.ObjectFieldSelector{FieldPath: "metadata.name"}}},
		{Name: "FORMICA_AGENT_FILE", Value: configMountPath + "/agent.json"},
		{Name: "FORMICA_SECRETS_DIR", Value: secretsMountPath},
		{Name: "DATABASE_URL_FILE", Value: secretsMountPath + "/database-url"},
		{Name: "HOME", Value: "/tmp"},
		// harness は、依る proxy がどれも答えるまで session を開かず、答えている間だけこのファイルを置く。
		{Name: "FORMICA_READY_FILE", Value: readyFile},
	}
	grace := gracePeriodOf(agent)
	env = append(env,
		corev1.EnvVar{Name: "FORMICA_CAPACITY", Value: fmt.Sprint(capacityOf(agent))},
		// 止まる Pod は、猶予が尽きる三十秒前までに session を閉じ終える。
		corev1.EnvVar{Name: "FORMICA_SHUTDOWN_GRACE_MS", Value: fmt.Sprint((grace - 30) * 1000)},
	)
	if temporal.Address != "" {
		env = append(env,
			corev1.EnvVar{Name: "FORMICA_TEMPORAL_ADDRESS", Value: temporal.Address},
			corev1.EnvVar{Name: "FORMICA_TEMPORAL_NAMESPACE_PREFIX", Value: temporal.NamespacePrefix},
			corev1.EnvVar{Name: "FORMICA_TEMPORAL_TOKEN_FILE", Value: "/var/run/secrets/formica-temporal/temporal-token"},
		)
	}
	env = append(env, agent.Spec.Env...)
	volumes := []corev1.Volume{
		{Name: "config", VolumeSource: corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{LocalObjectReference: corev1.LocalObjectReference{Name: configMap}}}},
		{Name: "tmp", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}},
	}
	mounts := []corev1.VolumeMount{
		{Name: "config", MountPath: configMountPath, ReadOnly: true},
		{Name: "tmp", MountPath: "/tmp"},
	}
	if secrets := secretNamesOf(agent); len(secrets) > 0 {
		sources := make([]corev1.VolumeProjection, 0, len(secrets))
		for _, name := range secrets {
			sources = append(sources, corev1.VolumeProjection{Secret: &corev1.SecretProjection{LocalObjectReference: corev1.LocalObjectReference{Name: name}}})
		}
		volumes = append(volumes, corev1.Volume{Name: "secrets", VolumeSource: corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{Sources: sources, DefaultMode: ptr.To[int32](0o400)}}})
		mounts = append(mounts, corev1.VolumeMount{Name: "secrets", MountPath: secretsMountPath, ReadOnly: true})
	}
	if slices.ContainsFunc(agent.Spec.MCP, func(server formicav1alpha1.MCPServer) bool { return server.Location == "harness" }) {
		// harness 側の proxy の後ろの MCP サーバーには、proxy 専用の audience の token で名乗る。upstream のトークンは proxy だけが持つ。
		volumes = append(volumes, corev1.Volume{Name: "mcp-token", VolumeSource: corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{
			Sources: []corev1.VolumeProjection{{ServiceAccountToken: &corev1.ServiceAccountTokenProjection{Audience: "formica-mcp-proxy", ExpirationSeconds: ptr.To[int64](3600), Path: "mcp-token"}}},
		}}})
		mounts = append(mounts, corev1.VolumeMount{Name: "mcp-token", MountPath: "/var/run/secrets/formica", ReadOnly: true})
	}
	// GitHub と Slack には、認証の proxy 専用の audience の token で名乗る。App の鍵と token は proxy だけが持つ。
	volumes = append(volumes, corev1.Volume{Name: "credentials-token", VolumeSource: corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{
		Sources: []corev1.VolumeProjection{{ServiceAccountToken: &corev1.ServiceAccountTokenProjection{Audience: "formica-credentials", ExpirationSeconds: ptr.To[int64](3600), Path: "token"}}},
	}}})
	mounts = append(mounts, corev1.VolumeMount{Name: "credentials-token", MountPath: "/var/run/secrets/formica-credentials", ReadOnly: true})
	if slices.Contains(rolesUsingWeb, agent.Spec.Role) {
		// AgentCore を呼ぶ権限は web の proxy だけが持つ。役割はこの token で proxy に名乗るだけで、AWS の権限は持たない。
		volumes = append(volumes, corev1.Volume{Name: "web-token", VolumeSource: corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{
			Sources: []corev1.VolumeProjection{{ServiceAccountToken: &corev1.ServiceAccountTokenProjection{Audience: "formica-web", ExpirationSeconds: ptr.To[int64](3600), Path: "web-token"}}},
		}}})
		mounts = append(mounts, corev1.VolumeMount{Name: "web-token", MountPath: "/var/run/secrets/formica-web", ReadOnly: true})
	}
	// ConfigMap の skill は、一つの読み取り専用の volume にまとめて <名前>/SKILL.md として置く。ConfigMap を書き換えれば、
	// Pod を作り直したときに新しい skill になる。
	var skillSources []corev1.VolumeProjection
	for _, skill := range agent.Spec.Skills {
		if skill.ConfigMap == nil {
			continue
		}
		key := skill.ConfigMap.Key
		if key == "" {
			key = "SKILL.md"
		}
		skillSources = append(skillSources, corev1.VolumeProjection{ConfigMap: &corev1.ConfigMapProjection{
			LocalObjectReference: corev1.LocalObjectReference{Name: skill.ConfigMap.Name},
			Items:                []corev1.KeyToPath{{Key: key, Path: skill.Name + "/SKILL.md"}},
		}})
	}
	if len(skillSources) > 0 {
		volumes = append(volumes, corev1.Volume{Name: "skills", VolumeSource: corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{Sources: skillSources}}})
		mounts = append(mounts, corev1.VolumeMount{Name: "skills", MountPath: skillsMountPath, ReadOnly: true})
	}
	if temporal.Address != "" {
		// Temporal の server は、この token を TokenReview で確かめ、役割の namespace の権限だけを与える。
		volumes = append(volumes, corev1.Volume{Name: "temporal-token", VolumeSource: corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{
			Sources: []corev1.VolumeProjection{{ServiceAccountToken: &corev1.ServiceAccountTokenProjection{Audience: "formica-temporal", ExpirationSeconds: ptr.To[int64](3600), Path: "temporal-token"}}},
		}}})
		mounts = append(mounts, corev1.VolumeMount{Name: "temporal-token", MountPath: "/var/run/secrets/formica-temporal", ReadOnly: true})
	}
	template := &deployment.Spec.Template
	template.Labels = labels(agent)
	// sandbox を動かす役割の Pod は、EKS Auto Mode が node を詰め直すために追い出さない。追い出されると、その Pod が動かしていた
	// sandbox も消え、続きを拾う Pod は sandbox を作り直して、setup からやり直すことになる。KEDA が Pod を減らすときは今までどおり
	// 止まる。
	if usesSandbox(agent) {
		if template.Annotations == nil {
			template.Annotations = map[string]string{}
		}
		template.Annotations[doNotDisrupt] = "true"
	} else {
		delete(template.Annotations, doNotDisrupt)
	}
	template.Spec.ServiceAccountName = serviceAccountName(agent)
	template.Spec.AutomountServiceAccountToken = ptr.To(usesKubernetes(agent))
	// 止まる Pod は session を閉じて lease を手放すので、別の Pod が期限を待たずに続きを拾える。
	template.Spec.TerminationGracePeriodSeconds = ptr.To(grace)
	template.Spec.SecurityContext = &corev1.PodSecurityContext{
		RunAsNonRoot:   ptr.To(true),
		RunAsUser:      ptr.To[int64](10001),
		FSGroup:        ptr.To[int64](10001),
		SeccompProfile: &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
	}
	template.Spec.Volumes = volumes
	template.Spec.Containers = []corev1.Container{{
		Name:  "harness",
		Image: agent.Spec.Image,
		Args:  []string{"worker"},
		// 役割の既定の設定は、instance が役割ごとに置く ConfigMap から読む。Agent の env は後ろに並び、同じ名前なら Agent の値が勝つ。
		EnvFrom:      []corev1.EnvFromSource{{ConfigMapRef: &corev1.ConfigMapEnvSource{LocalObjectReference: corev1.LocalObjectReference{Name: RoleDefaultsConfigMap(agent.Spec.Role)}, Optional: ptr.To(true)}}},
		Env:          env,
		Resources:    resourcesOf(agent),
		VolumeMounts: mounts,
		// 認証の proxy と、つないだ MCP と web の proxy が答えない間は NotReady にする。harness は口を開かないので、exec で印の
		// ファイルを見る。
		ReadinessProbe: &corev1.Probe{
			ProbeHandler:  corev1.ProbeHandler{Exec: &corev1.ExecAction{Command: []string{"test", "-f", readyFile}}},
			PeriodSeconds: 10,
		},
		SecurityContext: &corev1.SecurityContext{
			AllowPrivilegeEscalation: ptr.To(false),
			ReadOnlyRootFilesystem:   ptr.To(true),
			Capabilities:             &corev1.Capabilities{Drop: []corev1.Capability{"ALL"}},
		},
	}}
}

// SetupWithManager は Agent と、Agent が持つものの変化で Reconcile を呼ぶ。
func (r *AgentReconciler) SetupWithManager(mgr ctrl.Manager) error {
	// 集めた ConfigMap は Agent の変わり目にしか作り直さない。operator が止まっている間に最後の Agent が消えると、起きたあとも
	// 変わり目が来ないので、消えた定期実行と Temporal の権限が残る。起きたときに、集めた ConfigMap のある namespace を一度ずつ
	// 作り直す。
	if err := mgr.Add(manager.RunnableFunc(func(ctx context.Context) error {
		var maps corev1.ConfigMapList
		if err := mgr.GetClient().List(ctx, &maps); err != nil {
			return fmt.Errorf("list config maps: %w", err)
		}
		for _, cm := range maps.Items {
			if cm.Name != schedulesConfigMap {
				continue
			}
			if err := r.reconcileSchedules(ctx, cm.Namespace); err != nil {
				return err
			}
			if err := r.reconcileTemporalPermissions(ctx, cm.Namespace); err != nil {
				return err
			}
		}
		return nil
	})); err != nil {
		return err
	}
	builder := ctrl.NewControllerManagedBy(mgr)
	if r.Stop != nil {
		if err := mgr.Add(r.Stop); err != nil {
			return err
		}
		// 停止スイッチが変わったら、namespace のすべての Agent を見直す。
		all := handler.TypedEnqueueRequestsFromMapFunc(func(ctx context.Context, _ *formicav1alpha1.Agent) []reconcile.Request {
			var agents formicav1alpha1.AgentList
			if err := mgr.GetClient().List(ctx, &agents); err != nil {
				log.FromContext(ctx).Error(err, "could not list the Agents after the stop switch changed")
				return nil
			}
			requests := make([]reconcile.Request, 0, len(agents.Items))
			for _, a := range agents.Items {
				requests = append(requests, reconcile.Request{NamespacedName: types.NamespacedName{Namespace: a.Namespace, Name: a.Name}})
			}
			return requests
		})
		builder = builder.WatchesRawSource(source.Channel(r.Stop.changed, all))
	}
	return builder.
		For(&formicav1alpha1.Agent{}).
		Owns(&corev1.ConfigMap{}).
		Owns(&corev1.ServiceAccount{}).
		Owns(&appsv1.Deployment{}).
		Owns(&policyv1.PodDisruptionBudget{}).
		Named("agent").
		Complete(r)
}

// resourcesOf は harness の container の resources。Agent が requests を書かなければ、example の Agent と同じ requests を置く。
// requests の無い Pod は BestEffort になり、node のメモリが足りなくなると真っ先に追い出され、session を引き継ぐ猶予も効かない。
func resourcesOf(agent *formicav1alpha1.Agent) corev1.ResourceRequirements {
	resources := *agent.Spec.Resources.DeepCopy()
	if len(resources.Requests) == 0 {
		resources.Requests = corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("250m"), corev1.ResourceMemory: resource.MustParse("512Mi")}
		// limits だけを書いた Agent は、requests が limits と同じになる Kubernetes の既定に従わせる。
		for name, quantity := range resources.Limits {
			resources.Requests[name] = quantity
		}
	}
	return resources
}
