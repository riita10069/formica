package main

import (
	"context"
	"errors"
	"testing"
	"time"

	"go.temporal.io/server/common/authorization"
)

type fakeReviewer map[string]string

func (f fakeReviewer) Review(_ context.Context, token string) (string, error) {
	if token == "broken" {
		return "", errors.New("the API server did not answer")
	}
	return f[token], nil
}

func TestEachRoleGetsOnlyItsOwnNamespace(t *testing.T) {
	permissions := Permissions{
		"formica/formica-builder":    {"formica-builder": "worker"},
		"formica/formica-dispatcher": {"formica-builder": "writer", "formica-judge": "writer"},
	}
	m := &tokenClaimMapper{reviewer: fakeReviewer{"b": "formica/formica-builder", "d": "formica/formica-dispatcher", "x": ""}, permissions: func() Permissions { return permissions }, cache: map[string]cached{}, now: time.Now}
	builder, err := m.GetClaims(&authorization.AuthInfo{AuthToken: "Bearer b"})
	if err != nil || builder.Subject != "formica/formica-builder" || len(builder.Namespaces) != 1 || builder.Namespaces["formica-builder"] != authorization.RoleWorker|authorization.RoleReader {
		t.Fatalf("builder = %+v, %v", builder, err)
	}
	if _, ok := builder.Namespaces["formica-judge"]; ok {
		t.Fatal("the builder may touch the judge's namespace")
	}
	dispatcher, _ := m.GetClaims(&authorization.AuthInfo{AuthToken: "Bearer d"})
	if dispatcher.Namespaces["formica-judge"] != authorization.RoleWriter {
		t.Fatalf("dispatcher = %+v", dispatcher)
	}
	// 確かめられない token と、token の無い要求には何も与えない。
	for _, token := range []string{"Bearer x", ""} {
		claims, err := m.GetClaims(&authorization.AuthInfo{AuthToken: token})
		if err != nil || len(claims.Namespaces) != 0 || claims.System != authorization.RoleUndefined {
			t.Fatalf("%q = %+v, %v", token, claims, err)
		}
	}
	if _, err := m.GetClaims(&authorization.AuthInfo{AuthToken: "Bearer broken"}); err == nil {
		t.Fatal("a failed review was accepted")
	}
}

func TestOnlyServiceAccountTokensWithTheTemporalAudienceCount(t *testing.T) {
	cases := []struct {
		authenticated bool
		audiences     []string
		username      string
		want          string
	}{
		{true, []string{"formica-temporal"}, "system:serviceaccount:formica:formica-pm", "formica/formica-pm"},
		{true, []string{"formica-web"}, "system:serviceaccount:formica:formica-pm", ""},
		{false, []string{"formica-temporal"}, "system:serviceaccount:formica:formica-pm", ""},
		{true, []string{"formica-temporal"}, "alice", ""},
	}
	for _, c := range cases {
		if got := subjectOf(c.authenticated, c.audiences, c.username, "formica-temporal"); got != c.want {
			t.Fatalf("%+v = %q", c, got)
		}
	}
}
