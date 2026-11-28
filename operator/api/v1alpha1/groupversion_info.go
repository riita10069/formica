// Package v1alpha1 は formica の Agent の API を定義する。
// +kubebuilder:object:generate=true
// +groupName=formica.dev
package v1alpha1

import (
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

var (
	// GroupVersion は formica の API の group と version。
	GroupVersion = schema.GroupVersion{Group: "formica.dev", Version: "v1alpha1"}

	// SchemeBuilder は型を scheme に登録する。API の package が apimachinery だけに依存するよう、controller-runtime の helper は使わない。
	SchemeBuilder = runtime.NewSchemeBuilder(addKnownTypes)

	// AddToScheme は operator の scheme に formica の型を足す。
	AddToScheme = SchemeBuilder.AddToScheme
)

func addKnownTypes(scheme *runtime.Scheme) error {
	scheme.AddKnownTypes(GroupVersion, &Agent{}, &AgentList{})
	metav1.AddToGroupVersion(scheme, GroupVersion)
	return nil
}
