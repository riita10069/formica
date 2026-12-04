package controller

import (
	"context"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/log"
)

// harness の provider が claim に書く、最後に使った時刻の annotation。packages/sandbox/src/agent-sandbox-provider.ts の
// LAST_USED_ANNOTATION と同じ名前にする。
const lastUsedAnnotation = "formica.dev/last-used"

// SandboxNamespaces は、formica の役割と評価の Job が claim を作る sandbox の namespace。deploy の Role と RoleBinding も同じ並び。
var SandboxNamespaces = []string{"formica-sandbox", "formica-judge-sandbox", "formica-meta-sandbox", "formica-evaluation-sandbox", "formica-scorer-sandbox"}

var sandboxClaimList = schema.GroupVersionKind{Group: "extensions.agents.x-k8s.io", Version: "v1beta1", Kind: "SandboxClaimList"}

// +kubebuilder:rbac:groups=extensions.agents.x-k8s.io,resources=sandboxclaims,verbs=list;delete,namespace=formica-sandbox
// +kubebuilder:rbac:groups=extensions.agents.x-k8s.io,resources=sandboxclaims,verbs=list;delete,namespace=formica-judge-sandbox
// +kubebuilder:rbac:groups=extensions.agents.x-k8s.io,resources=sandboxclaims,verbs=list;delete,namespace=formica-meta-sandbox
// +kubebuilder:rbac:groups=extensions.agents.x-k8s.io,resources=sandboxclaims,verbs=list;delete,namespace=formica-evaluation-sandbox
// +kubebuilder:rbac:groups=extensions.agents.x-k8s.io,resources=sandboxclaims,verbs=list;delete,namespace=formica-scorer-sandbox

// SandboxClaimCollector は、長く使われていない SandboxClaim を消す。harness の Pod が SIGKILL で落ちたり、session が閉じられないまま
// 忘れられたりすると、claim と作業領域の EBS が残り続け、ResourceQuota の枠と EBS の料金を食う。harness は claim を取ったときと
// 眠らせたときに使った時刻を書くので、その時刻から MaxAge を越えた claim は、どの session も持っていないとみなす。消しても、
// 次にその session が sandbox を求めたときは、新しい sandbox に git bundle から作業ツリーを戻すので、作業は失われない。
type SandboxClaimCollector struct {
	// Reader は cache を通さずに読む。operator の cache は formica の namespace しか見ない。
	Reader     client.Reader
	Writer     client.Writer
	Namespaces []string
	MaxAge     time.Duration
	Interval   time.Duration
	Now        func() time.Time
}

// Start は manager の Runnable。leader の operator だけで動く。
func (c *SandboxClaimCollector) Start(ctx context.Context) error {
	ticker := time.NewTicker(c.Interval)
	defer ticker.Stop()
	for {
		if _, err := c.Collect(ctx); err != nil {
			log.FromContext(ctx).Error(err, "could not collect stale sandbox claims")
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
	}
}

// Collect は古い claim を消し、消した claim の namespace/name を返す。一つの namespace で失敗しても、ほかの namespace は続ける。
func (c *SandboxClaimCollector) Collect(ctx context.Context) ([]string, error) {
	now := time.Now()
	if c.Now != nil {
		now = c.Now()
	}
	var deleted []string
	var first error
	for _, namespace := range c.Namespaces {
		list := &unstructured.UnstructuredList{}
		list.SetGroupVersionKind(sandboxClaimList)
		// formica の provider が作った claim だけを見る。人や別の道具が作った claim には触れない。
		if err := c.Reader.List(ctx, list, client.InNamespace(namespace), client.MatchingLabels{"app.kubernetes.io/managed-by": "formica"}); err != nil {
			if first == nil {
				first = err
			}
			continue
		}
		for i := range list.Items {
			claim := &list.Items[i]
			if claim.GetDeletionTimestamp() != nil || now.Sub(lastUsed(claim, now)) <= c.MaxAge {
				continue
			}
			// 読んでから消すまでに harness が使った時刻を書き直したら、消さない。resourceVersion が変わり、削除は conflict で断られる。
			uid, version := claim.GetUID(), claim.GetResourceVersion()
			err := c.Writer.Delete(ctx, claim, client.Preconditions{UID: &uid, ResourceVersion: &version})
			if apierrors.IsNotFound(err) || apierrors.IsConflict(err) {
				continue
			}
			if err != nil {
				if first == nil {
					first = err
				}
				continue
			}
			log.FromContext(ctx).Info("deleted a stale sandbox claim", "namespace", namespace, "name", claim.GetName())
			deleted = append(deleted, namespace+"/"+claim.GetName())
		}
	}
	return deleted, first
}

// lastUsed は claim を最後に使った時刻。annotation が無いか読めないときと、未来の時刻のときは、作った時刻を使う。sandbox の中の
// コードが claim を書き換えられるわけではないが、未来の時刻を信じると、その claim は二度と消されない。
func lastUsed(claim metav1.Object, now time.Time) time.Time {
	created := claim.GetCreationTimestamp().Time
	value, ok := claim.GetAnnotations()[lastUsedAnnotation]
	if !ok {
		return created
	}
	used, err := time.Parse(time.RFC3339Nano, value)
	if err != nil || used.After(now) || used.Before(created) {
		return created
	}
	return used
}
