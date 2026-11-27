package controller

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	utilyaml "k8s.io/apimachinery/pkg/util/yaml"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/envtest"
)

const evaluatorRepository = "000000000000.dkr.ecr.ap-northeast-1.amazonaws.com/formica/fixed/evaluator"
const harnessRepository = "000000000000.dkr.ecr.ap-northeast-1.amazonaws.com/formica/harness"

// instance が決めた tag。admission の policy はこの二つと完全に一致するイメージだけを通す。
const evaluatorImage = evaluatorRepository + ":2026-11-24"
const harnessImage = harnessRepository + ":0123456789abcdef0123456789abcdef01234567"

// applyEvaluationPolicy は deploy/jobs/evaluation.yaml の namespace と admission の policy を、本物の kube-apiserver に入れる。
// ほかの部品の CRD は envtest に無いので、ExternalSecret などは入れない。
func applyEvaluationPolicy(t *testing.T, c client.Client) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "deploy", "jobs", "evaluation.yaml"))
	if err != nil {
		t.Fatalf("read manifest: %v", err)
	}
	text := strings.NewReplacer("${IMAGE_EVALUATOR}", evaluatorImage, "${IMAGE_HARNESS}", harnessImage).Replace(string(raw))
	decoder := utilyaml.NewYAMLOrJSONDecoder(bytes.NewBufferString(text), 4096)
	for {
		var object unstructured.Unstructured
		if err := decoder.Decode(&object.Object); err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			t.Fatalf("decode: %v", err)
		}
		switch object.GetKind() {
		case "Namespace", "ServiceAccount", "ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding":
			if err := c.Create(context.Background(), &object); err != nil {
				t.Fatalf("create %s %s: %v", object.GetKind(), object.GetName(), err)
			}
		}
	}
}

// evaluationJob は KubeJobRunner が作る Job と同じ形。TypeScript の側のテストが、この fixture と一致することを確かめている。
func evaluationJob(t *testing.T, name string) *batchv1.Job {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "test", "fixtures", "evaluation-job.json"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var job batchv1.Job
	if err := json.Unmarshal(raw, &job); err != nil {
		t.Fatalf("decode fixture: %v", err)
	}
	job.Name = name
	job.Namespace = "formica-evaluation"
	return &job
}

func TestEvaluationJobsKeepTheirFixedShape(t *testing.T) {
	if os.Getenv("KUBEBUILDER_ASSETS") == "" {
		t.Fatal("KUBEBUILDER_ASSETS must point at a directory with kube-apiserver and etcd")
	}
	env := &envtest.Environment{}
	config, err := env.Start()
	if err != nil {
		t.Fatalf("start envtest: %v", err)
	}
	defer func() { _ = env.Stop() }()
	c, err := client.New(config, client.Options{})
	if err != nil {
		t.Fatalf("client: %v", err)
	}
	applyEvaluationPolicy(t, c)
	ctx := context.Background()

	// policy は入れてから効くまで少しかかる。わざと壊した Job が拒まれるようになるまで待つ。
	stolen := evaluationJob(t, "stolen-identity")
	stolen.Spec.Template.Spec.ServiceAccountName = "formica-builder"
	deadline := time.Now().Add(20 * time.Second)
	for {
		err := c.Create(ctx, stolen.DeepCopy())
		if err != nil && strings.Contains(err.Error(), "runner or the scorer") {
			break
		}
		if err == nil {
			_ = c.Delete(ctx, stolen.DeepCopy())
		}
		if time.Now().After(deadline) {
			t.Fatalf("the policy never refused a job with another identity: %v", err)
		}
		time.Sleep(200 * time.Millisecond)
	}

	if err := c.Create(ctx, evaluationJob(t, "scorer")); err != nil {
		t.Fatalf("the job KubeJobRunner creates must be allowed: %v", err)
	}
	// harness の JobEvaluations が作る採点の引数の形を、どれも policy に通す。形の一覧は harness の evaluation.test.ts が
	// JobEvaluations の作るものと同じだと確かめている。
	shapesRaw, err := os.ReadFile(filepath.Join("..", "..", "test", "fixtures", "scorer-args.json"))
	if err != nil {
		t.Fatalf("read scorer args: %v", err)
	}
	var shapes [][]string
	if err := json.Unmarshal(shapesRaw, &shapes); err != nil {
		t.Fatalf("decode scorer args: %v", err)
	}
	for i, args := range shapes {
		job := evaluationJob(t, fmt.Sprintf("shape-%d", i))
		job.Spec.Template.Spec.Containers[0].Args = args
		if err := c.Create(ctx, job); err != nil {
			t.Errorf("the scorer arguments JobEvaluations makes must be allowed (%v): %v", args, err)
		}
	}
	sha := strings.Repeat("a", 40)
	adopting := evaluationJob(t, "adopting")
	adopting.Spec.Template.Spec.Containers[0].Args = []string{"score", "--run", "meta-1-new", "--kind", "replay", "--from", "2026-11-17T00:00:00.000Z", "--to", "2026-11-24T00:00:00.000Z", "--budget", "30",
		"--adopt", "meta", "--against", "meta-1-old", "--bundle", "bundles/meta/" + strings.Repeat("a", 40) + ".bundle", "--sha", sha, "--base", strings.Repeat("b", 40)}
	if err := c.Create(ctx, adopting); err != nil {
		t.Fatalf("the scorer that decides a Meta change must be allowed: %v", err)
	}
	outer := evaluationJob(t, "outer")
	outer.Spec.Template.Spec.Containers[0].Args = []string{"score", "--run", "outer-1-builder-2", "--kind", "benchmark", "--regression", "holdout/regression/",
		"--adopt", "outer", "--against", "outer-1-builder-baseline", "--role", "builder", "--version", "2"}
	if err := c.Create(ctx, outer); err != nil {
		t.Fatalf("the scorer that decides an Outer version must be allowed: %v", err)
	}
	judgeRole := evaluationJob(t, "outer-judge")
	judgeRole.Spec.Template.Spec.Containers[0].Args = append([]string{}, outer.Spec.Template.Spec.Containers[0].Args...)
	judgeRole.Spec.Template.Spec.Containers[0].Args[12] = "judge"
	if err := c.Create(ctx, judgeRole); err == nil {
		t.Errorf("a scorer that would adopt a judge version must be refused")
	}
	forged := evaluationJob(t, "forged-base")
	forged.Spec.Template.Spec.Containers[0].Args = append([]string{}, adopting.Spec.Template.Spec.Containers[0].Args...)
	forged.Spec.Template.Spec.Containers[0].Args[20] = "HEAD"
	if err := c.Create(ctx, forged); err == nil || !strings.Contains(err.Error(), "the scorer only scores one evaluation run") {
		t.Errorf("a scorer with a base that is not a SHA must be refused: %v", err)
	}

	broken := map[string]func(job *batchv1.Job){
		"the scorer runs the fixed evaluator image": func(job *batchv1.Job) {
			job.Spec.Template.Spec.Containers[0].Image = harnessRepository + ":main"
		},
		"the scorer runs the fixed evaluator image and the runner runs the harness image": func(job *batchv1.Job) {
			// 同じリポジトリでも、instance が決めた tag でない古い evaluator では採点しない。
			job.Spec.Template.Spec.Containers[0].Image = evaluatorRepository + ":2026-01-01"
		},
		"keep the grace period the scorer needs to clean up": func(job *batchv1.Job) {
			short := int64(5)
			job.Spec.Template.Spec.TerminationGracePeriodSeconds = &short
		},
		"settings from the formica-evaluation ConfigMap only": func(job *batchv1.Job) {
			job.Spec.Template.Spec.Containers[0].Env = []corev1.EnvVar{{Name: "DATABASE_URL", Value: "postgres://elsewhere"}}
		},
		"mount the evaluation ConfigMap, the database Secret and scratch space only": func(job *batchv1.Job) {
			job.Spec.Template.Spec.Volumes = append(job.Spec.Template.Spec.Volumes, corev1.Volume{Name: "github", VolumeSource: corev1.VolumeSource{Secret: &corev1.SecretVolumeSource{SecretName: "formica-github"}}}) //nolint:gosec // Secret の名前で、秘密そのものではない
		},
		"run no hooks or probes besides their entrypoint": func(job *batchv1.Job) {
			job.Spec.Template.Spec.Containers[0].Lifecycle = &corev1.Lifecycle{PostStart: &corev1.LifecycleHandler{Exec: &corev1.ExecAction{Command: []string{"sh", "-c", "write a decision"}}}}
		},
		"run the image's own entrypoint": func(job *batchv1.Job) {
			job.Spec.Template.Spec.Containers[0].Command = []string{"node", "-e", "read the holdout"}
		},
		"the runner only runs one evaluation run": func(job *batchv1.Job) {
			job.Spec.Template.Spec.ServiceAccountName = "formica-evaluation-runner"
			job.Spec.Template.Labels["formica.dev/part"] = "runner"
			job.Spec.Template.Spec.Containers[0].Image = harnessImage
			job.Spec.Template.Spec.Containers[0].Args = []string{"candidate", "--bundle", "bundles/builder-pm-1/" + strings.Repeat("a", 40) + ".bundle", "--sha", strings.Repeat("a", 40), "--", "replay", "--run", "x", "--from", "a", "--to", "b", "--budget", "1"}
			for i := range job.Spec.Template.Spec.Volumes {
				if job.Spec.Template.Spec.Volumes[i].Secret != nil {
					job.Spec.Template.Spec.Volumes[i].Secret.SecretName = "formica-database-candidate" //nolint:gosec // Secret の名前で、秘密そのものではない
				}
			}
			job.Labels["formica.dev/candidate"] = "true"
		},
		"the scorer only scores one evaluation run": func(job *batchv1.Job) {
			job.Spec.Template.Spec.Containers[0].Args = []string{"watch", "pm"}
		},
		"leave scheduling to the cluster": func(job *batchv1.Job) {
			job.Spec.Template.Spec.NodeName = "some-node"
		},
		"exactly one container": func(job *batchv1.Job) {
			job.Spec.Template.Spec.InitContainers = []corev1.Container{{Name: "x", Image: harnessRepository + ":main"}}
		},
	}
	for message, breakIt := range broken {
		job := evaluationJob(t, "broken")
		breakIt(job)
		err := c.Create(ctx, job)
		if err == nil || !strings.Contains(err.Error(), message) {
			t.Errorf("expected the policy to refuse with %q, got %v", message, err)
			_ = c.Delete(ctx, job)
		}
	}

	// 流す Job は、採点する Pod のラベルを名乗れない。名乗れば mock の GitHub に status を書きに出られる。
	posing := evaluationJob(t, "posing-runner")
	posing.Spec.Template.Spec.ServiceAccountName = "formica-evaluation-runner"
	if err := c.Create(ctx, posing); err == nil || !strings.Contains(err.Error(), "only the scorer's pods carry the scorer label") {
		t.Errorf("a runner with the scorer label must be refused: %v", err)
	}
	runner := evaluationJob(t, "runner")
	runner.Spec.Template.Spec.ServiceAccountName = "formica-evaluation-runner"
	runner.Spec.Template.Labels["formica.dev/part"] = "runner"
	runner.Spec.Template.Spec.Containers[0].Image = evaluatorImage
	if err := c.Create(ctx, runner); err == nil || !strings.Contains(err.Error(), "the runner runs the harness image") {
		t.Errorf("the runner must not run the evaluator image: %v", err)
	}
	runner = evaluationJob(t, "runner")
	runner.Spec.Template.Spec.ServiceAccountName = "formica-evaluation-runner"
	runner.Spec.Template.Labels["formica.dev/part"] = "runner"
	runner.Spec.Template.Spec.Containers[0].Image = harnessRepository + ":an-older-tag"
	if err := c.Create(ctx, runner); err == nil || !strings.Contains(err.Error(), "the runner runs the harness image") {
		t.Errorf("the runner must not run another tag of the harness: %v", err)
	}
	runner = evaluationJob(t, "runner")
	runner.Spec.Template.Spec.ServiceAccountName = "formica-evaluation-runner"
	runner.Spec.Template.Labels["formica.dev/part"] = "runner"
	runner.Spec.Template.Spec.Containers[0].Image = harnessImage
	runner.Spec.Template.Spec.Containers[0].Args = []string{"benchmark", "--run", "x"}
	// 今の版を流す Job も、採点する Job の judge と QA の記録を読めない利用者でつなぐ。
	if err := c.Create(ctx, runner.DeepCopy()); err == nil || !strings.Contains(err.Error(), "cannot read the scorer's judge and QA") {
		t.Errorf("a runner on the scorer's database user must be refused: %v", err)
	}
	for i := range runner.Spec.Template.Spec.Volumes {
		if runner.Spec.Template.Spec.Volumes[i].Secret != nil {
			runner.Spec.Template.Spec.Volumes[i].Secret.SecretName = "formica-database-candidate" //nolint:gosec // Secret の名前で、秘密そのものではない
		}
	}
	if err := c.Create(ctx, runner); err != nil {
		t.Errorf("the runner on the harness image must be allowed: %v", err)
	}
	// Meta の候補は候補だけの利用者でつなぎ、ほかの Job はその利用者を使えない。
	candidate := evaluationJob(t, "candidate")
	candidate.Spec.Template.Spec.ServiceAccountName = "formica-evaluation-runner"
	candidate.Spec.Template.Labels["formica.dev/part"] = "runner"
	candidate.Spec.Template.Spec.Containers[0].Image = harnessImage
	candidate.Spec.Template.Spec.Containers[0].Args = []string{"candidate", "--bundle", "bundles/meta/" + strings.Repeat("a", 40) + ".bundle", "--sha", strings.Repeat("a", 40), "--", "replay", "--run", "x", "--from", "2026-11-17T00:00:00.000Z", "--to", "2026-11-24T00:00:00.000Z", "--budget", "30"}
	if err := c.Create(ctx, candidate.DeepCopy()); err == nil || !strings.Contains(err.Error(), "cannot read the scorer's judge and QA") {
		t.Errorf("a candidate on the evaluation database user must be refused: %v", err)
	}
	for i := range candidate.Spec.Template.Spec.Volumes {
		if candidate.Spec.Template.Spec.Volumes[i].Secret != nil {
			candidate.Spec.Template.Spec.Volumes[i].Secret.SecretName = "formica-database-candidate" //nolint:gosec // Secret の名前で、秘密そのものではない
		}
	}
	hidden := candidate.DeepCopy()
	hidden.Name = "hidden-candidate"
	if err := c.Create(ctx, hidden); err == nil || !strings.Contains(err.Error(), "candidate label") {
		t.Errorf("a candidate without the candidate label must be refused: %v", err)
	}
	candidate.Labels["formica.dev/candidate"] = "true"
	// 今の版を候補の土台のソースで流す Job は、Meta が取った formica の main の土台の bundle を渡す。
	current := candidate.DeepCopy()
	current.Name = "current-from-base"
	current.Spec.Template.Spec.Containers[0].Args[2] = "bases/meta/riita10069/formica/" + strings.Repeat("b", 40) + ".bundle"
	if err := c.Create(ctx, current); err != nil {
		t.Errorf("the current version run from Meta's base bundle must be allowed: %v", err)
	}
	// 本番の builder の土台は読ませない。
	builder := candidate.DeepCopy()
	builder.Name = "builder-base"
	builder.Spec.Template.Spec.Containers[0].Args[2] = "bases/builder/acme/shop/" + strings.Repeat("b", 40) + ".bundle"
	if err := c.Create(ctx, builder); err == nil {
		t.Errorf("a run from the builder's base bundle must be refused")
	}
	if err := c.Create(ctx, candidate); err != nil {
		t.Errorf("a candidate on the candidate database user must be allowed: %v", err)
	}
}
