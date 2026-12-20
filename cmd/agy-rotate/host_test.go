package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/certs"
	"github.com/riba2534/agy-rotate/internal/model"
)

func TestBucketTextTreatsPassedResetAsFull(t *testing.T) {
	now := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	q := &model.Quota{Groups: []model.GroupQuota{{Group: model.GroupGemini, Buckets: []model.Bucket{
		{BucketID: "gemini-5h", Window: "5h", Remaining: 0.2, ResetTime: now.Add(-time.Minute)},
		{BucketID: "gemini-weekly", Window: "weekly", Remaining: 0.4, ResetTime: now.Add(time.Hour)},
	}}}}
	if got := bucketText(q, model.GroupGemini, "5h", now); got != "100%" {
		t.Fatalf("已过重置时间的窗口应显示 100%%，得到 %q", got)
	}
	if got := bucketText(q, model.GroupGemini, "weekly", now); got != "40%" {
		t.Fatalf("weekly = %q", got)
	}
	if got := bucketText(q, model.Group3P, "5h", now); got != "-" {
		t.Fatalf("缺少分组应显示 -，得到 %q", got)
	}
	if got := bucketText(nil, model.GroupGemini, "5h", now); got != "-" {
		t.Fatalf("额度未知应显示 -，得到 %q", got)
	}
}

func TestPathWithout(t *testing.T) {
	got := pathWithout("/a:/home/u/.local/bin:/b:/home/u/.local/bin/", "/home/u/.local/bin")
	if got != "/a:/b" {
		t.Fatalf("got %q", got)
	}
}

func TestEnvFileRoundTripEscapesComposeDollars(t *testing.T) {
	path := t.TempDir() + "/.env"
	want := map[string]string{
		"AGY_ROTATE_ADMIN_PASSWORD_HASH": "pbkdf2-sha256$120000$abc$def",
		"AGY_ROTATE_CLIENT_SECRET":       "secret$with$$dollars",
	}
	if err := writeEnvFile(path, want); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) == "" || !strings.Contains(string(raw), "pbkdf2-sha256$$120000$$abc$$def") {
		t.Fatalf("Compose 转义未写入：%s", raw)
	}
	got := readEnvFile(path)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("读回环境变量 = %#v，想要 %#v", got, want)
	}
}

func TestServiceURLsUseDeploymentEnvWhenShellIsUnset(t *testing.T) {
	t.Setenv("AGY_ROTATE_SERVER", "")
	t.Setenv("AGY_ROTATE_PROXY", "")
	home := t.TempDir()
	t.Setenv("HOME", home)
	dir := home + "/.config/agy-rotate-docker"
	path := dir + "/.env"
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("AGY_ROTATE_PUBLIC_URL=https://gateway.example.test\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dir+"/compose.yaml", []byte("      AGY_ROTATE_PROXY_LISTEN: 0.0.0.0:18131\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := serverURL(); got != "https://gateway.example.test" {
		t.Fatalf("serverURL() = %q", got)
	}
	if got := proxyAddr(); got != "127.0.0.1:18131" {
		t.Fatalf("proxyAddr() = %q", got)
	}
}

func TestFetchValidatedCAPEMRejectsForeignCA(t *testing.T) {
	ca, err := certs.LoadOrCreate(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: certs.CommonName},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageCertSign}
	der, _ := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	foreign := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})

	for _, c := range []struct {
		name    string
		body    []byte
		wantErr bool
	}{{"本工具生成的 CA", ca.CertPEM(), false}, {"无名称约束的同名 CA", foreign, true}} {
		t.Run(c.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(c.body) }))
			defer srv.Close()
			t.Setenv("AGY_ROTATE_SERVER", srv.URL)
			_, err := fetchValidatedCAPEM(context.Background())
			if (err != nil) != c.wantErr {
				t.Fatalf("err = %v, wantErr %v", err, c.wantErr)
			}
		})
	}
}

func TestFirstCertPEMDropsTrailingCerts(t *testing.T) {
	a, _ := certs.LoadOrCreate(t.TempDir())
	b, _ := certs.LoadOrCreate(t.TempDir())
	both := append(append([]byte{}, a.CertPEM()...), b.CertPEM()...)
	got, err := firstCertPEM(both)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(a.CertPEM()) {
		t.Fatalf("应只保留第一张证书，得到 %d 字节（第一张 %d 字节）", len(got), len(a.CertPEM()))
	}
	if _, err := firstCertPEM([]byte("-----BEGIN EC PRIVATE KEY-----\nAA==\n-----END EC PRIVATE KEY-----\n")); err == nil {
		t.Fatal("非证书 PEM 应报错")
	}
}
