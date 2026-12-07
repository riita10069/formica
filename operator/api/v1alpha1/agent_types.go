package v1alpha1

import (
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// ModelRef は pi-ai の provider とモデルの ID。
type ModelRef struct {
	// +kubebuilder:validation:MinLength=1
	Provider string `json:"provider"`
	// +kubebuilder:validation:MinLength=1
	ModelID string `json:"modelId"`
}

// LSPServer は sandbox の中で動かす LSP サーバー。
type LSPServer struct {
	// +kubebuilder:validation:MinLength=1
	Language string `json:"language"`
	// +kubebuilder:validation:MinItems=1
	Command []string `json:"command"`
	// +kubebuilder:validation:MinItems=1
	FileExtensions []string `json:"fileExtensions"`
}

// MCPServer は MCP サーバー。認証情報が要らないものは sandbox の中で、要るものは harness 側の proxy の後ろで動かす。
// +kubebuilder:validation:XValidation:rule="self.location == 'sandbox' ? has(self.command) && !has(self.url) : has(self.url) && !has(self.command)",message="sandbox servers need command, harness servers need url"
type MCPServer struct {
	// +kubebuilder:validation:Pattern=`^[a-z][a-z0-9-]*$`
	Name string `json:"name"`
	// +kubebuilder:validation:Enum=sandbox;harness
	Location string `json:"location"`
	// +optional
	Command []string `json:"command,omitempty"`
	// proxy の URL。proxy はクラスタの中の ClusterIP の Service で、harness はトークンを持たずにつなぐ。
	// +optional
	// +kubebuilder:validation:Pattern=`^http://[a-z0-9.-]+(:[0-9]+)?/`
	URL string `json:"url,omitempty"`
	// Cedar のポリシーでこのサーバーの道具を許す束の名前。
	// +kubebuilder:validation:MinLength=1
	Group string `json:"group"`
}

// SandboxSpec は重い sandbox の取り方。
type SandboxSpec struct {
	// SandboxWarmPool の名前。
	// +kubebuilder:validation:Pattern=`^[a-z0-9-]+$`
	Pool string `json:"pool"`
	// これより長く使われていない重い sandbox は pause する。
	// +optional
	// +kubebuilder:validation:Minimum=60
	IdleSeconds *int32 `json:"idleSeconds,omitempty"`
}

// ReplicaSpec は harness の Pod の数。仕事が無ければ min まで縮める。
// +kubebuilder:validation:XValidation:rule="self.min <= self.max",message="min must not exceed max"
type ReplicaSpec struct {
	// 省けば 0。仕事が無ければ Pod を残さない。
	// +optional
	// +kubebuilder:default=0
	// +kubebuilder:validation:Minimum=0
	Min int32 `json:"min"`
	// 省けば 10。実際の数は Aurora の desired_replicas が固定層の上限で抑える。
	// +optional
	// +kubebuilder:default=10
	// +kubebuilder:validation:Minimum=1
	Max int32 `json:"max,omitempty"`
}

// AgentSchedule は一つの定期実行。
type AgentSchedule struct {
	// +kubebuilder:validation:Pattern=`^[a-z0-9][a-z0-9-]{0,62}$`
	Name string `json:"name"`
	// UTC の cron の式。五つの欄か、@daily のような決まった書き方。欄の中身は Temporal が確かめ、作れなければ dispatcher が
	// 前の式のまま残す。
	// +kubebuilder:validation:Pattern=`^(@(yearly|annually|monthly|weekly|daily|midnight|hourly)|[0-9A-Za-z*/,?#-]+( [0-9A-Za-z*/,?#-]+){4})$`
	Cron string `json:"cron"`
	// 回ごとに役割に頼む仕事の種類。依頼の文は formica のコードが決め、YAML に書いた人の文章は役割の会話に入れない。tenets は
	// 人間がエージェントの context に直接書き込む経路を作らないので、人が頼む中身は GitHub と Slack に書く。
	// +kubebuilder:validation:Enum=patrol
	Task string `json:"task"`
}

// AgentSkill は役割の system prompt に入れる skill。名前だけを書けば harness のイメージに入っている skill を使い、configMap を
// 書けば、その ConfigMap の SKILL.md を使う。どちらも Agent の YAML を書き換えるだけで付けたり外したりできる。
type AgentSkill struct {
	// +kubebuilder:validation:Pattern=`^[a-z0-9][a-z0-9-]{0,62}$`
	Name string `json:"name"`
	// +optional
	ConfigMap *SkillConfigMap `json:"configMap,omitempty"`
	// SKILL.md の中身の sha256。書けば、harness は読んだ中身がこの hash と違うときに起動しない。
	// +optional
	// +kubebuilder:validation:Pattern=`^[0-9a-f]{64}$`
	Sha256 string `json:"sha256,omitempty"`
}

// SkillConfigMap は skill の本文を持つ、Agent と同じ namespace の ConfigMap。
type SkillConfigMap struct {
	// +kubebuilder:validation:Pattern=`^[a-z0-9][a-z0-9.-]{0,252}$`
	Name string `json:"name"`
	// 省けば SKILL.md。
	// +optional
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9._-]{1,253}$`
	Key string `json:"key,omitempty"`
}

// ExtensionSettings は extension の中の設定。省いたものは extension の既定を使う。モデルが替われば、YAML を書き換えて合わせる。
type ExtensionSettings struct {
	// +optional
	Prune *PruneSettings `json:"prune,omitempty"`
	// +optional
	Steady *SteadySettings `json:"steady,omitempty"`
	// +optional
	Todo *TodoSettings `json:"todo,omitempty"`
	// +optional
	Ralph *RalphSettings `json:"ralph,omitempty"`
}

// PruneSettings は、要らない道具の結果を外すときに守る新しい文字数と、まとめて外す幅。既定は 160000 と 20000。
type PruneSettings struct {
	// +optional
	// +kubebuilder:validation:Minimum=1
	ProtectedChars *int32 `json:"protectedChars,omitempty"`
	// +optional
	// +kubebuilder:validation:Minimum=1
	BatchChars *int32 `json:"batchChars,omitempty"`
}

// SteadySettings は、一つの結果の文字数の上限と、同じ呼び出しと誤りが続いたときに割り込む回数。既定は 40000、3、4。
type SteadySettings struct {
	// +optional
	// +kubebuilder:validation:Minimum=1
	MaxResultChars *int32 `json:"maxResultChars,omitempty"`
	// +optional
	// +kubebuilder:validation:Minimum=1
	RepeatLimit *int32 `json:"repeatLimit,omitempty"`
	// +optional
	// +kubebuilder:validation:Minimum=1
	ErrorStreakLimit *int32 `json:"errorStreakLimit,omitempty"`
}

// TodoSettings は、todo が残ったまま終わろうとした run を戻す回数。既定は 3。
type TodoSettings struct {
	// +optional
	// +kubebuilder:validation:Minimum=1
	NudgeLimit *int32 `json:"nudgeLimit,omitempty"`
}

// RalphSettings は、一件の run を確かめが通るまで戻す回数。Outer が採った設定の版があればそちらを使い、これは版が無いときの既定になる。書かなければ 6。
type RalphSettings struct {
	// +optional
	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:validation:Maximum=20
	MaxContinues *int32 `json:"maxContinues,omitempty"`
}

// HarnessSettings は Pi Durable の Harness の設定の上書き。省いたものは formica が役割ごとに決めた既定を使う。
type HarnessSettings struct {
	// 落ちたモデルの呼び出しを試し直す回数。既定は 3。
	// +optional
	// +kubebuilder:validation:Minimum=0
	// +kubebuilder:validation:Maximum=10
	Retries *int32 `json:"retries,omitempty"`
	// 会話を要約して縮めるときに残しておく token の数。既定は 8192。
	// +optional
	// +kubebuilder:validation:Minimum=1024
	CompactionReserveTokens *int32 `json:"compactionReserveTokens,omitempty"`
	// provider の prompt cache を残す長さ。既定は long。常駐の会話は間が空くので、短くすると頭から読み直す。
	// +optional
	// +kubebuilder:validation:Enum=none;short;long
	CacheRetention string `json:"cacheRetention,omitempty"`
}

// AgentSpec は一つの役割のエージェント。operator はこれを読んで、Pi Durable の harness の Deployment を作る。
type AgentSpec struct {
	// 役割は作ったあとに変えられない。ServiceAccount、IAM の関連付け、Temporal の namespace は役割ごとに一つなので、変えると
	// 前の役割の資源が古い設定のまま残り、同じ役割を待つ Agent が ServiceAccount を引き継げなくなる。変えるときは Agent を作り直す。
	// +kubebuilder:validation:Enum=triage;pm;qa;planner;builder;judge;outer;meta;secretary
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="the role of an Agent cannot be changed; create a new Agent instead"
	Role string `json:"role"`
	// 役割の会話のモデル。省けば formica が役割ごとに選んだ既定のモデルを使う。
	// +optional
	Model *ModelRef `json:"model,omitempty"`
	// +optional
	SmallModel *ModelRef `json:"smallModel,omitempty"`
	// 省けば、operator が起動の引数で受けた formica の今の版のイメージを使う。qa と judge は固定層の evaluator のイメージ、
	// ほかの役割は harness のイメージ。
	// +optional
	// +kubebuilder:validation:MinLength=1
	Image string `json:"image,omitempty"`
	// harness.md の表の extension のうち、この役割で使うもの。guard は選ばなくても必ず入る。
	// +optional
	// +kubebuilder:validation:items:Enum=coding;lsp;mcp;subagent;memory;context;review;ralph;provision;web;prune;rules;todo;browser
	// ralph は、review の所見と browser で歩いた charter の記録が揃うまで run を終わらせないので、二つの道具が無いと run が通らない。
	// +kubebuilder:validation:MaxItems=14
	// +kubebuilder:validation:XValidation:rule="!('ralph' in self) || ('review' in self && 'browser' in self)",message="ralph needs the review and browser extensions"
	Extensions []string `json:"extensions,omitempty"`
	// 役割の skill。省けば役割の既定の skill (builder と meta に karpathy-guidelines) を使い、空の list を書けば skill を入れない。
	// +optional
	// +listType=map
	// +listMapKey=name
	Skills []AgentSkill `json:"skills,omitempty"`
	// 会話ごとの turn の上限。省けば formica が会話ごとに決めた既定を使う。
	// +optional
	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:validation:Maximum=1000
	MaxTurns *int32 `json:"maxTurns,omitempty"`
	// +optional
	Harness *HarnessSettings `json:"harness,omitempty"`
	// extension の中の設定。省いたものは extension の既定を使う。
	// +optional
	ExtensionSettings *ExtensionSettings `json:"extensionSettings,omitempty"`
	// +optional
	LSP []LSPServer `json:"lsp,omitempty"`
	// +optional
	MCP []MCPServer `json:"mcp,omitempty"`
	// +optional
	Sandbox *SandboxSpec `json:"sandbox,omitempty"`
	// +optional
	// +kubebuilder:validation:Minimum=8192
	ContextWindow *int32 `json:"contextWindow,omitempty"`
	// 考える深さ。省けば harness が役割ごとの既定を使う。Pi Durable の既定の off のままにはしない。
	// +optional
	// +kubebuilder:validation:Enum=off;minimal;low;medium;high;xhigh;max
	ThinkingLevel string `json:"thinkingLevel,omitempty"`
	// 省けば役割の既定。bus の SQS を読む triage は 1 から 10、ほかの役割は 0 から 10 で、KEDA が仕事の量で決める。
	// +optional
	Replicas *ReplicaSpec `json:"replicas,omitempty"`
	// 一つの Pod が同時に動かす session の数。KEDA はこの数で仕事のある session を割って Pod の数を決める。省けば 8。
	// +optional
	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:validation:Maximum=64
	Capacity *int32 `json:"capacity,omitempty"`
	// 定期実行。cron の時刻に、task の種類の依頼を役割の会話の mailbox に書く。依頼の文は formica のコードが決める。コントローラが formica-schedules の ConfigMap に集め、
	// dispatcher が Temporal の Schedule にそろえる。
	// +optional
	// +listType=map
	// +listMapKey=name
	Schedules []AgentSchedule `json:"schedules,omitempty"`
	// +optional
	Resources corev1.ResourceRequirements `json:"resources,omitempty"`
	// 秘密ではない設定。場所や URL を渡す。
	// +optional
	Env []corev1.EnvVar `json:"env,omitempty"`
	// /var/run/formica/secrets に読み取り専用でつなぐ Secret の名前。External Secrets Operator が Secrets Manager から作る。
	// +optional
	SecretNames []string `json:"secretNames,omitempty"`
}

// AgentStatus は Agent の今の状態。
type AgentStatus struct {
	// +optional
	ObservedGeneration int64 `json:"observedGeneration,omitempty"`
	// +optional
	ReadyReplicas int32 `json:"readyReplicas,omitempty"`
	// +optional
	// +listType=map
	// +listMapKey=type
	Conditions []metav1.Condition `json:"conditions,omitempty"`
}

// Agent は formica の一つの役割のエージェント。エージェントの定義はすべて Kubernetes の YAML で表す。
// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:printcolumn:name="Role",type=string,JSONPath=`.spec.role`
// +kubebuilder:printcolumn:name="Ready",type=integer,JSONPath=`.status.readyReplicas`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`
type Agent struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	Spec   AgentSpec   `json:"spec,omitempty"`
	Status AgentStatus `json:"status,omitempty"`
}

// AgentList は Agent の一覧。
// +kubebuilder:object:root=true
type AgentList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []Agent `json:"items"`
}
