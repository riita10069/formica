package controller

import (
	"encoding/json"
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	"k8s.io/utils/ptr"

	formicav1alpha1 "github.com/riita10069/formica/operator/api/v1alpha1"
)

// Agent の YAML で宣言した skill、turn の上限、Harness の設定は、そのまま agent.json に入り、ConfigMap の skill は Pod に
// mount される。書かなかったものは agent.json に入れず、harness が役割ごとの既定を使う。
func TestAgentDeclaresSkillsAndHarnessSettings(t *testing.T) {
	agent := agent("builder", "builder")
	plain, err := agentConfig(agent)
	if err != nil {
		t.Fatal(err)
	}
	var defaults map[string]any
	if err := json.Unmarshal([]byte(plain), &defaults); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"skills", "maxTurns", "harness"} {
		if _, ok := defaults[key]; ok {
			t.Fatalf("%s is in agent.json although the Agent does not set it: %s", key, plain)
		}
	}

	agent.Spec.Skills = []formicav1alpha1.AgentSkill{
		{Name: "karpathy-guidelines"},
		{Name: "house-style", ConfigMap: &formicav1alpha1.SkillConfigMap{Name: "acme-skills", Key: "house.md"}, Sha256: strings.Repeat("a", 64)},
	}
	agent.Spec.MaxTurns = ptr.To[int32](80)
	agent.Spec.Harness = &formicav1alpha1.HarnessSettings{Retries: ptr.To[int32](5), CacheRetention: "short"}
	text, err := agentConfig(agent)
	if err != nil {
		t.Fatal(err)
	}
	var parsed struct {
		Skills   []map[string]string `json:"skills"`
		MaxTurns int                 `json:"maxTurns"`
		Harness  map[string]any      `json:"harness"`
	}
	if err := json.Unmarshal([]byte(text), &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.Skills) != 2 || parsed.Skills[0]["name"] != "karpathy-guidelines" || parsed.Skills[0]["path"] != "" || parsed.Skills[1]["path"] != skillsMountPath+"/house-style/SKILL.md" || parsed.Skills[1]["sha256"] != strings.Repeat("a", 64) || parsed.Skills[0]["sha256"] != "" {
		t.Fatalf("skills = %v", parsed.Skills)
	}
	if parsed.MaxTurns != 80 || parsed.Harness["retries"] != float64(5) || parsed.Harness["cacheRetention"] != "short" {
		t.Fatalf("agent.json = %s", text)
	}

	// extension の中の設定も、Agent に書いたものだけを agent.json に渡す。
	agent.Spec.ExtensionSettings = &formicav1alpha1.ExtensionSettings{Ralph: &formicav1alpha1.RalphSettings{MaxContinues: ptr.To[int32](9)}, Prune: &formicav1alpha1.PruneSettings{ProtectedChars: ptr.To[int32](80000)}}
	tuned, err := agentConfig(agent)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(tuned, `"extensionSettings":{"prune":{"protectedChars":80000},"ralph":{"maxContinues":9}}`) {
		t.Fatalf("extension settings = %s", tuned)
	}
	agent.Spec.ExtensionSettings = nil

	// 空の list は、skill を入れないという宣言として agent.json に残す。
	agent.Spec.Skills = []formicav1alpha1.AgentSkill{}
	none, _ := agentConfig(agent)
	var off map[string]any
	_ = json.Unmarshal([]byte(none), &off)
	if skills, ok := off["skills"].([]any); !ok || len(skills) != 0 {
		t.Fatalf("an empty skills list was dropped: %s", none)
	}

	// ConfigMap の skill だけを、Pod に読み取り専用で mount する。
	agent.Spec.Skills = []formicav1alpha1.AgentSkill{{Name: "karpathy-guidelines"}, {Name: "house-style", ConfigMap: &formicav1alpha1.SkillConfigMap{Name: "acme-skills"}}}
	deployment := &appsv1.Deployment{}
	mutateDeployment(deployment, agent, "formica-builder", false, TemporalConfig{}, false)
	var found bool
	for _, volume := range deployment.Spec.Template.Spec.Volumes {
		if volume.Name != "skills" {
			continue
		}
		found = true
		sources := volume.Projected.Sources
		if len(sources) != 1 || sources[0].ConfigMap.Name != "acme-skills" || sources[0].ConfigMap.Items[0].Key != "SKILL.md" || sources[0].ConfigMap.Items[0].Path != "house-style/SKILL.md" {
			t.Fatalf("skills volume = %+v", sources)
		}
	}
	if !found {
		t.Fatal("the ConfigMap skill is not mounted")
	}
	var mounted bool
	for _, mount := range deployment.Spec.Template.Spec.Containers[0].VolumeMounts {
		if mount.Name == "skills" && mount.MountPath == skillsMountPath && mount.ReadOnly {
			mounted = true
		}
	}
	if !mounted {
		t.Fatal("the skills volume is not mounted read-only in the harness")
	}
}
