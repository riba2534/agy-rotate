package oauthprofile

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDiscoverValidPair(t *testing.T) {
	const id = "1234567-new-client.apps.googleusercontent.com"
	const secret = "GOCSPX-abcdefghijklmnopqrstuvwxyz12"
	bin := t.TempDir() + "/agy"
	if err := os.WriteFile(bin, []byte("junk "+id+" junk GOCSPX-wrongwrongwrongwrongwrong12 "+secret), 0o700); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.FormValue("client_id") != id {
			http.Error(w, `{"error":"invalid_client"}`, 401)
			return
		}
		if r.FormValue("client_secret") != secret {
			http.Error(w, `{"error":"invalid_client"}`, 401)
			return
		}
		http.Error(w, `{"error":"invalid_grant"}`, 400)
	}))
	defer srv.Close()
	got, err := Discover(context.Background(), srv.Client(), srv.URL, bin)
	if err != nil {
		t.Fatal(err)
	}
	if got.ClientID != id || got.ClientSecret != secret {
		t.Fatalf("got %#v", got)
	}
}

func TestFindAgyScript(t *testing.T) {
	dir := t.TempDir()
	target := dir + "/real"
	script := dir + "/agy"
	if err := os.WriteFile(target, []byte("binary"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(script, []byte("#!/bin/sh\nexec \""+target+"\"\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	old := os.Getenv("PATH")
	t.Setenv("PATH", dir+":"+old)
	got, err := FindAgyBinary()
	if err != nil {
		t.Fatal(err)
	}
	resolved, _ := filepath.EvalSymlinks(target)
	if got != resolved {
		t.Fatalf("got %s want %s", got, resolved)
	}
}

func TestScanDefaultsClientID(t *testing.T) {
	ids, secrets, err := scanCandidatesFromString("GOCSPX-abcdefghijklmnopqrstuvwxyz12")
	if err != nil || len(ids) != 0 || len(secrets) != 1 {
		t.Fatalf("%v %v %v", ids, secrets, err)
	}
}

func scanCandidatesFromString(s string) ([]string, []string, error) {
	dir := os.TempDir() + "/agy-profile-test"
	_ = os.MkdirAll(dir, 0o700)
	f := dir + "/binary"
	if err := os.WriteFile(f, []byte(strings.TrimSpace(s)), 0o700); err != nil {
		return nil, nil, err
	}
	return scanCandidates(f)
}
