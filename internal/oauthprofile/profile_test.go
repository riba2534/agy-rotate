package oauthprofile

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/iotest"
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

func TestDiscoverPrioritizesDefaultClient(t *testing.T) {
	t.Parallel()
	const (
		otherID1      = "1111111-first-client.apps.googleusercontent.com"
		otherSecret1  = "GOCSPX-1111111111111111111111111111"
		otherID2      = "2222222-second-client.apps.googleusercontent.com"
		otherSecret2  = "GOCSPX-2222222222222222222222222222"
		otherID3      = "3333333-third-client.apps.googleusercontent.com"
		otherSecret3  = "GOCSPX-3333333333333333333333333333"
		defaultSecret = "GOCSPX-dddddddddddddddddddddddddddd"
	)

	// 按真实 agy 1.6.3 的排列：secret 全部在 client ID 前面，默认 client 排最后。
	pad := strings.Repeat("\x00", 4096)
	payload := strings.Join([]string{
		defaultSecret, otherSecret1, otherSecret2, otherSecret3,
		otherID1, otherID2, otherID3, DefaultClientID,
	}, pad)
	bin := writeTestBin(t, payload)

	var probes atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		probes.Add(1)
		id, sec := r.FormValue("client_id"), r.FormValue("client_secret")
		// client1 和默认 client 都有效，必须先选默认的。
		if (id == otherID1 && sec == otherSecret1) || (id == DefaultClientID && sec == defaultSecret) {
			http.Error(w, `{"error":"invalid_grant"}`, 400)
			return
		}
		http.Error(w, `{"error":"invalid_client"}`, 401)
	}))
	defer srv.Close()

	got, err := Discover(context.Background(), srv.Client(), srv.URL, bin)
	if err != nil {
		t.Fatal(err)
	}
	if got.ClientID != DefaultClientID || got.ClientSecret != defaultSecret {
		t.Fatalf("got (%s, %s), want (%s, %s)", got.ClientID, got.ClientSecret, DefaultClientID, defaultSecret)
	}
	if n := probes.Load(); n != 1 {
		t.Fatalf("probes = %d, want 1", n)
	}
}

func TestDiscoverFallbackWhenDefaultInvalidOrAbsent(t *testing.T) {
	t.Parallel()
	const (
		altID     = "7654321-alt-client.apps.googleusercontent.com"
		altSecret = "GOCSPX-aaaaaaaaaaaaaaaaaaaaaaaaaaaa"
		badSecret = "GOCSPX-bbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	)

	t.Run("DefaultClientID 返回 invalid_client 时回退到其它已发现 client", func(t *testing.T) {
		payload := altID + " " + altSecret + strings.Repeat("\x00", 4096) + DefaultClientID + " " + badSecret
		bin := filepath.Join(t.TempDir(), "agy")
		if err := os.WriteFile(bin, []byte(payload), 0o700); err != nil {
			t.Fatal(err)
		}

		var mu sync.Mutex
		var triedIDs []string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			id, sec := r.FormValue("client_id"), r.FormValue("client_secret")
			mu.Lock()
			triedIDs = append(triedIDs, id)
			mu.Unlock()
			if id == altID && sec == altSecret {
				http.Error(w, `{"error":"invalid_grant"}`, 400)
				return
			}
			http.Error(w, `{"error":"invalid_client"}`, 401)
		}))
		defer srv.Close()

		got, err := Discover(context.Background(), srv.Client(), srv.URL, bin)
		if err != nil {
			t.Fatal(err)
		}
		if got.ClientID != altID || got.ClientSecret != altSecret {
			t.Fatalf("got %#v", got)
		}
		mu.Lock()
		gotTriedIDs := slices.Clone(triedIDs)
		mu.Unlock()
		if len(gotTriedIDs) == 0 || gotTriedIDs[0] != DefaultClientID {
			t.Fatalf("first tried id = %v, want %s first", gotTriedIDs, DefaultClientID)
		}
	})

	t.Run("二进制中不含 DefaultClientID 时使用发现的 client", func(t *testing.T) {
		bin := writeTestBin(t, altID+"\x00"+altSecret)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.FormValue("client_id") == altID && r.FormValue("client_secret") == altSecret {
				http.Error(w, `{"error":"invalid_grant"}`, 400)
				return
			}
			http.Error(w, `{"error":"invalid_client"}`, 401)
		}))
		defer srv.Close()

		got, err := Discover(context.Background(), srv.Client(), srv.URL, bin)
		if err != nil {
			t.Fatal(err)
		}
		if got.ClientID != altID || got.ClientSecret != altSecret {
			t.Fatalf("got %#v", got)
		}
	})

	t.Run("二进制中不含任何 client ID 时回退到 DefaultClientID", func(t *testing.T) {
		bin := writeTestBin(t, "prefix "+altSecret+" suffix")
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.FormValue("client_id") == DefaultClientID && r.FormValue("client_secret") == altSecret {
				http.Error(w, `{"error":"invalid_grant"}`, 400)
				return
			}
			http.Error(w, `{"error":"invalid_client"}`, 401)
		}))
		defer srv.Close()

		got, err := Discover(context.Background(), srv.Client(), srv.URL, bin)
		if err != nil {
			t.Fatal(err)
		}
		if got.ClientID != DefaultClientID || got.ClientSecret != altSecret {
			t.Fatalf("got %#v", got)
		}
	})
}

func TestScanCandidatesStreamingBoundaries(t *testing.T) {
	t.Parallel()
	const (
		otherID = "9876543210-abc123456-other.apps.googleusercontent.com"
		sec1    = "GOCSPX-1111111111111111111111111111"
		sec2    = "GOCSPX-2222222222222222222222222222"
	)

	// 块小于单个候选、候选落在块边界和重叠区边界、Read 同时返回数据和 EOF 时，结果都一样。
	for _, chunk := range []int{16, 64} {
		for _, pad := range []int{0, 17, 50, 60, 61, 64, 505, 507, 511, 512, 570} {
			payload := strings.Join([]string{
				strings.Repeat("x", pad), DefaultClientID, strings.Repeat("\x00", 23), sec1,
				strings.Repeat("\x00", 111), otherID, strings.Repeat("z", 45), sec2,
				strings.Repeat("\x00", 600), DefaultClientID, " ", sec1,
			}, "")
			for name, r := range map[string]io.Reader{
				"bytes":        strings.NewReader(payload),
				"data-err-eof": iotest.DataErrReader(strings.NewReader(payload)),
			} {
				ids, secrets, err := scanCandidatesFromReader(context.Background(), r, chunk)
				if err != nil {
					t.Fatalf("chunk=%d pad=%d reader=%s: %v", chunk, pad, name, err)
				}
				if !slices.Equal(ids, []string{DefaultClientID, otherID}) || !slices.Equal(secrets, []string{sec1, sec2}) {
					t.Fatalf("chunk=%d pad=%d reader=%s: ids=%v secrets=%v", chunk, pad, name, ids, secrets)
				}
			}
		}
	}

	t.Run("ctx 取消立即中止扫描", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if _, _, err := scanCandidatesFromReader(ctx, strings.NewReader("x"), 64); !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
	})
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
	ids, secrets, err := scanCandidatesFromString(t, "GOCSPX-abcdefghijklmnopqrstuvwxyz12")
	if err != nil || len(ids) != 0 || len(secrets) != 1 {
		t.Fatalf("%v %v %v", ids, secrets, err)
	}
}

func writeTestBin(t *testing.T, payload string) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "agy")
	if err := os.WriteFile(bin, []byte(payload), 0o700); err != nil {
		t.Fatal(err)
	}
	return bin
}

func scanCandidatesFromString(t *testing.T, s string) ([]string, []string, error) {
	t.Helper()
	return scanCandidates(context.Background(), writeTestBin(t, strings.TrimSpace(s)))
}
