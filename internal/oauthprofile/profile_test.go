package oauthprofile

import (
	"bytes"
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

func TestDiscoverPrioritizesDefaultClientAndNearestSecret(t *testing.T) {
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

	// 模拟真实 agy 1.6.3 布局：多个非默认 client 在前，官方 DefaultClientID 与配对 secret 在最后；
	// 即使相邻候选之间等距（otherSecret3 在前、defaultSecret 在后），按字节间隙+优先后置配对也能一次命中。
	pad := strings.Repeat("\x00", 4096)
	payload := strings.Join([]string{
		otherID1, otherSecret1,
		otherID2, otherSecret2,
		otherID3, otherSecret3,
		DefaultClientID, defaultSecret,
	}, pad)
	bin := writeTestBin(t, payload)

	var probes atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		probes.Add(1)
		id, sec := r.FormValue("client_id"), r.FormValue("client_secret")
		// 非默认 client1 和官方 DefaultClientID 都是合法的 Google OAuth client，
		// Discover 必须优先命中 DefaultClientID，并且凭最近偏移在第一次探测即命中。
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

func TestDiscoverDefaultClientTriesAllSecretsWhenNearestWrong(t *testing.T) {
	t.Parallel()
	const (
		farSecret  = "GOCSPX-ffffffffffffffffffffffffffff"
		nearSecret = "GOCSPX-nnnnnnnnnnnnnnnnnnnnnnnnnnnn"
	)
	payload := farSecret + strings.Repeat("\x00", 8192) + DefaultClientID + " " + nearSecret
	bin := writeTestBin(t, payload)

	var mu sync.Mutex
	var tried []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sec := r.FormValue("client_secret")
		mu.Lock()
		tried = append(tried, sec)
		mu.Unlock()
		if r.FormValue("client_id") == DefaultClientID && sec == farSecret {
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
	if got.ClientID != DefaultClientID || got.ClientSecret != farSecret {
		t.Fatalf("got %#v", got)
	}
	mu.Lock()
	gotTried := slices.Clone(tried)
	mu.Unlock()
	if !slices.Equal(gotTried, []string{nearSecret, farSecret}) {
		t.Fatalf("tried = %v, want [%s %s]", gotTried, nearSecret, farSecret)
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

	// 覆盖多种块大小（含小于单个 secret/client ID 长度的小块）与跨块对齐，
	// 验证超过 scanOverlap(512) 之后的滑动窗口、client ID 数字串/内嵌数字段截断、
	// Read 同时返回 n>0 与 io.EOF（含精确整块与尾块），以及重复偏移记录。
	for _, chunk := range []int{16, 64} {
		for _, pad := range []int{0, 17, 50, 60, 61, 64, 505, 507, 511, 512, 570} {
			var buf bytes.Buffer
			buf.Write(bytes.Repeat([]byte{'x'}, pad))
			id1Off := int64(buf.Len())
			buf.WriteString(DefaultClientID)
			buf.Write(bytes.Repeat([]byte{'\x00'}, 23))
			sec1Off := int64(buf.Len())
			buf.WriteString(sec1)
			buf.Write(bytes.Repeat([]byte{'y'}, 111))
			id2Off := int64(buf.Len())
			buf.WriteString(otherID)
			buf.Write(bytes.Repeat([]byte{'z'}, 45))
			sec2Off := int64(buf.Len())
			buf.WriteString(sec2)
			buf.Write(bytes.Repeat([]byte{'\x00'}, 97))
			id1Off2 := int64(buf.Len())
			buf.WriteString(DefaultClientID)
			buf.WriteByte(' ')
			sec1Off2 := int64(buf.Len())
			buf.WriteString(sec1)

			payload := buf.Bytes()
			for _, tc := range []struct {
				name string
				r    io.Reader
			}{
				{name: "bytes", r: bytes.NewReader(payload)},
				{name: "data-err-eof", r: iotest.DataErrReader(bytes.NewReader(payload))},
			} {
				ids, secrets, err := scanCandidatesFromReader(context.Background(), tc.r, chunk, scanOverlap)
				if err != nil {
					t.Fatalf("chunk=%d pad=%d reader=%s: %v", chunk, pad, tc.name, err)
				}
				if len(ids) != 2 || ids[0].value != DefaultClientID || ids[1].value != otherID ||
					!slices.Equal(ids[0].offsets, []int64{id1Off, id1Off2}) || !slices.Equal(ids[1].offsets, []int64{id2Off}) {
					t.Fatalf("chunk=%d pad=%d reader=%s: ids = %#v, want [%d %d] / [%d]", chunk, pad, tc.name, ids, id1Off, id1Off2, id2Off)
				}
				if len(secrets) != 2 || secrets[0].value != sec1 || secrets[1].value != sec2 ||
					!slices.Equal(secrets[0].offsets, []int64{sec1Off, sec1Off2}) || !slices.Equal(secrets[1].offsets, []int64{sec2Off}) {
					t.Fatalf("chunk=%d pad=%d reader=%s: secrets = %#v, want [%d %d] / [%d]", chunk, pad, tc.name, secrets, sec1Off, sec1Off2, sec2Off)
				}
			}
		}
	}

	t.Run("overlap=0 时区分被截断的数字前缀与合法起点", func(t *testing.T) {
		truncated := strings.Repeat("x", 125) + "123" + DefaultClientID
		if ids, _, err := scanCandidatesFromReader(context.Background(), strings.NewReader(truncated), 128, 0); err != nil || len(ids) != 0 {
			t.Fatalf("truncated: ids = %#v, err = %v; want empty", ids, err)
		}
		aligned := strings.Repeat("x", 128) + DefaultClientID
		if ids, _, err := scanCandidatesFromReader(context.Background(), strings.NewReader(aligned), 128, 0); err != nil || len(ids) != 1 || !slices.Equal(ids[0].offsets, []int64{128}) {
			t.Fatalf("aligned: ids = %#v, err = %v; want offset [128]", ids, err)
		}
	})

	t.Run("非法扫描参数防御校验", func(t *testing.T) {
		if _, _, err := scanCandidatesFromReader(context.Background(), bytes.NewReader(nil), 0, 16); err == nil {
			t.Fatal("chunkSize=0 应报错")
		}
		if _, _, err := scanCandidatesFromReader(context.Background(), bytes.NewReader(nil), 64, -1); err == nil {
			t.Fatal("overlap<0 应报错")
		}
	})

	t.Run("ctx 取消立即中止扫描", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if _, _, err := scanCandidatesFromReader(ctx, bytes.NewReader(make([]byte, 128)), 64, 16); !errors.Is(err, context.Canceled) {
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

func scanCandidatesFromString(t *testing.T, s string) ([]candidate, []candidate, error) {
	t.Helper()
	return scanCandidates(context.Background(), writeTestBin(t, strings.TrimSpace(s)))
}
