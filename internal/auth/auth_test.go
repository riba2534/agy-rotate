package auth

import (
	"crypto/pbkdf2"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const (
	// 由重构前手写 pbkdf2 实现生成的黄金测试向量（验证迁移至 stdlib crypto/pbkdf2 后字节级一致）。
	goldenSecretHash     = "pbkdf2-sha256$120000$MDEyMzQ1Njc4OWFiY2RlZg$eL4jr4pIchBxw2Ci6gLaQVXVpzY-8cFDbE31si8Zc6c"
	goldenUTF8Hash       = "pbkdf2-sha256$10000$ABEiM0RVZneImaq7zN3u_w$8ad_p_LfZCb5XkDinmDugLTCllfreLqW2A3IsfNDJbo"
	goldenMultiBlockHash = "pbkdf2-sha256$10000$ZmVkY2JhOTg3NjU0MzIxMA$n7St6TxMzwQdjXlGrOvkz79HSWZlcFDkPr8vTsa2VrQ0IxGRLaGmEYvGwpklEMzO"
)

func testFastManager(t *testing.T, password string) *Manager {
	t.Helper()
	salt := []byte("0123456789abcdef")
	dk, err := pbkdf2.Key(sha256.New, password, salt, minIterations, keyBytes)
	if err != nil {
		t.Fatal(err)
	}
	m, err := New(fmt.Sprintf("%s$%d$%s$%s", hashPrefix, minIterations, enc(salt), enc(dk)))
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func postLogin(m *Manager, remoteAddr, password string, cookies ...*http.Cookie) (*httptest.ResponseRecorder, string, bool) {
	r := httptest.NewRequest(http.MethodPost, "/api/auth/login", nil)
	r.RemoteAddr = remoteAddr
	for _, c := range cookies {
		r.AddCookie(c)
	}
	w := httptest.NewRecorder()
	csrf, ok := m.Login(w, r, password)
	return w, csrf, ok
}

func mustLogin(t *testing.T, m *Manager, remoteAddr, password string, cookies ...*http.Cookie) ([]*http.Cookie, string) {
	t.Helper()
	w, csrf, ok := postLogin(m, remoteAddr, password, cookies...)
	if !ok {
		t.Fatalf("login from %s failed", remoteAddr)
	}
	return w.Result().Cookies(), csrf
}

func authedReq(cookies []*http.Cookie, csrf string) *http.Request {
	r := httptest.NewRequest(http.MethodGet, "/api/state", nil)
	for _, c := range cookies {
		r.AddCookie(c)
	}
	if csrf != "" {
		r.Header.Set("X-Agy-CSRF", csrf)
	}
	return r
}

func cookieValue(cookies []*http.Cookie, name string) string {
	for _, c := range cookies {
		if c.Name == name {
			return c.Value
		}
	}
	return ""
}

func recv[T any](t *testing.T, ch <-chan T, desc string) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for %s", desc)
		var zero T
		return zero
	}
}

func TestPasswordAndLogin(t *testing.T) {
	h, err := HashPassword("secret-password")
	if err != nil {
		t.Fatal(err)
	}
	m, err := New(h)
	if err != nil {
		t.Fatal(err)
	}
	if !m.CheckPassword("secret-password") || m.CheckPassword("wrong") {
		t.Fatal("password check")
	}

	cookies1, csrf1 := mustLogin(t, m, "127.0.0.1:1000", "secret-password")
	if len(cookies1) != 2 || csrf1 == "" || csrf1 != cookieValue(cookies1, csrfName) {
		t.Fatalf("cookies=%d csrf=%q cookie=%q", len(cookies1), csrf1, cookieValue(cookies1, csrfName))
	}
	r1 := authedReq(cookies1, csrf1)
	if !m.Authorized(r1) || !m.CSRFOK(r1) {
		t.Fatal("initial session not valid")
	}

	// 携带旧会话重新登录应淘汰旧会话并返回新 CSRF。
	cookies2, csrf2 := mustLogin(t, m, "127.0.0.1:1000", "secret-password", cookies1...)
	if csrf2 == "" || csrf2 == csrf1 || csrf2 != cookieValue(cookies2, csrfName) {
		t.Fatalf("re-login csrf=%q old=%q cookie=%q", csrf2, csrf1, cookieValue(cookies2, csrfName))
	}
	if m.Authorized(r1) {
		t.Fatal("old session should be invalidated after re-login")
	}
	r2 := authedReq(cookies2, csrf2)
	if !m.Authorized(r2) || !m.CSRFOK(r2) {
		t.Fatal("new session not valid")
	}
}

func TestGoldenPBKDF2Compatibility(t *testing.T) {
	for _, tc := range []struct{ name, hash, password string }{
		{"120k ASCII", goldenSecretHash, "secret-password"},
		{"10k UTF-8", goldenUTF8Hash, "管理员密码-P@ssw0rd!"},
		{"10k 多块摘要", goldenMultiBlockHash, "multi-block-key"},
		{"前后空白被裁剪", "  " + goldenUTF8Hash + "\n", "管理员密码-P@ssw0rd!"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, err := New(tc.hash)
			if err != nil {
				t.Fatalf("New(%q): %v", tc.hash, err)
			}
			if !m.CheckPassword(tc.password) || m.CheckPassword(tc.password+"x") {
				t.Fatalf("golden vector check failed for %q", tc.name)
			}
		})
	}
}

func TestNewRejectsMalformedHashes(t *testing.T) {
	const (
		validSalt = "MDEyMzQ1Njc4OWFiY2RlZg"
		validHash = "eL4jr4pIchBxw2Ci6gLaQVXVpzY-8cFDbE31si8Zc6c"
	)
	for _, tc := range []struct{ name, hash string }{
		{"空或纯空白", "   \t\n"},
		{"不支持算法", "bcrypt$120000$" + validSalt + "$" + validHash},
		{"Docker展开缺段", "pbkdf2-sha256$120000"},
		{"多余分段", "pbkdf2-sha256$120000$" + validSalt + "$" + validHash + "$extra"},
		{"Docker展开空salt与hash", "pbkdf2-sha256$120000$$"},
		{"迭代次数尾随垃圾", "pbkdf2-sha256$120000abc$" + validSalt + "$" + validHash},
		{"迭代次数带加号", "pbkdf2-sha256$+120000$" + validSalt + "$" + validHash},
		{"迭代次数为负", "pbkdf2-sha256$-10000$" + validSalt + "$" + validHash},
		{"迭代次数低于下限", "pbkdf2-sha256$9999$" + validSalt + "$" + validHash},
		{"迭代次数高于上限", "pbkdf2-sha256$10000001$" + validSalt + "$" + validHash},
		{"空salt", "pbkdf2-sha256$120000$$" + validHash},
		{"空hash", "pbkdf2-sha256$120000$" + validSalt + "$"},
		{"salt带填充等号", "pbkdf2-sha256$120000$" + validSalt + "==$" + validHash},
		{"salt非规范尾位", "pbkdf2-sha256$120000$MDEyMzQ1Njc4OWFiY2RlZh$" + validHash},
		{"hash含换行", "pbkdf2-sha256$120000$" + validSalt + "$eL4j\r\nr4pI"},
		{"hash非法base64", "pbkdf2-sha256$120000$" + validSalt + "$***bad***"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := New(tc.hash); err == nil {
				t.Fatalf("New(%q) expected error", tc.hash)
			}
		})
	}
	if _, err := New(fmt.Sprintf("pbkdf2-sha256$%d$%s$%s", maxIterations, validSalt, validHash)); err != nil {
		t.Fatalf("New at maxIterations failed: %v", err)
	}
}

func TestClientIPAndIPv6RateLimitIsolation(t *testing.T) {
	for _, tc := range []struct{ raw, want string }{
		{"[::1]:54321", "::1"},
		{"[::1]", "::1"},
		{"::1", "::1"},
		{"[2001:db8::1]:443", "2001:db8::1"},
		{"[2001:db8::2]:443", "2001:db8::2"},
		{"[fe80::1%eth0]:443", "fe80::1%eth0"},
		{"[fe80::1%eth0]", "fe80::1%eth0"},
		{"fe80::1%eth0", "fe80::1%eth0"},
		{"127.0.0.1:1234", "127.0.0.1"},
		{"127.0.0.1", "127.0.0.1"},
		{"  [2001:db8::1]:8080  ", "2001:db8::1"},
		{"", ""},
	} {
		r := httptest.NewRequest(http.MethodPost, "/api/auth/login", nil)
		r.RemoteAddr = tc.raw
		if got := clientIP(r); got != tc.want {
			t.Errorf("clientIP(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}

	m := testFastManager(t, "secret")
	now := time.Date(2026, 12, 24, 10, 0, 0, 0, time.UTC)
	m.now = func() time.Time { return now }

	var verifyCalls atomic.Int32
	m.checkPassword = func(pw string) bool {
		verifyCalls.Add(1)
		return m.CheckPassword(pw)
	}
	for i := range attemptLimit {
		if _, csrf, ok := postLogin(m, "[2001:db8::1]:1111", "wrong"); ok || csrf != "" {
			t.Fatalf("attempt %d unexpectedly succeeded", i+1)
		}
	}

	// 同 IPv6 不同端口应被锁定，且 Lock 1 直接返回不触发 PBKDF2。
	verifyCalls.Store(0)
	if w, csrf, ok := postLogin(m, "[2001:db8::1]:2222", "secret"); ok || csrf != "" || len(w.Result().Cookies()) != 0 {
		t.Fatal("same IPv6 on different port should be locked out without cookies")
	}
	if got := verifyCalls.Load(); got != 0 {
		t.Fatalf("locked out login invoked PBKDF2 %d times, want 0", got)
	}

	// 其他 IPv6 和 IPv4 地址互不影响；锁定期满后原 IPv6 恢复。
	for _, addr := range []string{"[2001:db8::2]:3333", "[::1]:4444", "127.0.0.1:5555"} {
		if _, csrf, ok := postLogin(m, addr, "secret"); !ok || csrf == "" {
			t.Fatalf("login from %s failed while only 2001:db8::1 is locked out", addr)
		}
	}
	now = now.Add(attemptLock + time.Second)
	if _, csrf, ok := postLogin(m, "[2001:db8::1]:2222", "secret"); !ok || csrf == "" {
		t.Fatal("login should recover after lockout expires")
	}
}

func TestOffLockPBKDF2Concurrency(t *testing.T) {
	t.Run("AuthorizedAndCSRFOKNotBlockedByLogin", func(t *testing.T) {
		m := testFastManager(t, "secret")
		cookies, csrf := mustLogin(t, m, "127.0.0.1:1000", "secret")
		req := authedReq(cookies, csrf)

		const workers = 4
		entered, release := make(chan struct{}, workers), make(chan struct{})
		var releaseOnce sync.Once
		releaseAll := func() { releaseOnce.Do(func() { close(release) }) }
		m.checkPassword = func(pw string) bool {
			entered <- struct{}{}
			<-release
			return m.CheckPassword(pw)
		}

		var wg sync.WaitGroup
		t.Cleanup(func() { releaseAll(); wg.Wait() })

		results := make(chan bool, workers)
		for i := range workers {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				_, gotCSRF, ok := postLogin(m, fmt.Sprintf("[2001:db8::%x]:5000", idx+10), "secret")
				results <- ok && gotCSRF != ""
			}(i)
		}
		for range workers {
			recv(t, entered, "concurrent Login worker entering checkPassword")
		}

		// 锁外校验时，Authorized/CSRFOK 应立即完成而非阻塞超时。
		checkErr := make(chan error, 1)
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 50 {
				if !m.Authorized(req) || !m.CSRFOK(req) {
					checkErr <- fmt.Errorf("Authorized/CSRFOK failed while Login in progress")
					return
				}
			}
			checkErr <- nil
		}()
		if err := recv(t, checkErr, "Authorized/CSRFOK during in-flight Login"); err != nil {
			t.Fatal(err)
		}

		releaseAll()
		wg.Wait()
		close(results)
		for ok := range results {
			if !ok {
				t.Fatal("concurrent login failed")
			}
		}
	})

	t.Run("ConcurrentBurstLockoutRecheckInLock2", func(t *testing.T) {
		m := testFastManager(t, "secret")
		baseNow := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
		var nowNanos atomic.Int64
		nowNanos.Store(baseNow.UnixNano())
		m.now = func() time.Time { return time.Unix(0, nowNanos.Load()).UTC() }

		for range attemptLimit - 1 {
			postLogin(m, "[2001:db8::9]:1000", "wrong")
		}

		goodPaused, goodRelease := make(chan struct{}), make(chan struct{})
		extraPaused, extraRelease := make(chan struct{}), make(chan struct{})
		var goodOnce, extraOnce sync.Once
		releaseGood := func() { goodOnce.Do(func() { close(goodRelease) }) }
		releaseExtra := func() { extraOnce.Do(func() { close(extraRelease) }) }
		m.checkPassword = func(pw string) bool {
			ok := m.CheckPassword(pw)
			switch pw {
			case "secret":
				close(goodPaused)
				<-goodRelease
			case "extra-wrong":
				close(extraPaused)
				<-extraRelease
			}
			return ok
		}

		var wg sync.WaitGroup
		t.Cleanup(func() { releaseGood(); releaseExtra(); wg.Wait() })

		type outcome struct {
			cookies int
			ok      bool
		}
		spawn := func(addr, pw string) <-chan outcome {
			ch := make(chan outcome, 1)
			wg.Add(1)
			go func() {
				defer wg.Done()
				w, gotCSRF, ok := postLogin(m, addr, pw)
				ch <- outcome{cookies: len(w.Result().Cookies()), ok: ok || gotCSRF != ""}
			}()
			return ch
		}
		goodRes := spawn("[2001:db8::9]:2000", "secret")
		extraRes := spawn("[2001:db8::9]:2001", "extra-wrong")
		recv(t, goodPaused, "good login pausing before Lock 2")
		recv(t, extraPaused, "extra-wrong login pausing before Lock 2")

		// 第 5 次失败先进入 Lock 2 触发锁定。
		if _, _, ok := postLogin(m, "[2001:db8::9]:2002", "trigger-wrong"); ok {
			t.Fatal("5th wrong attempt should fail")
		}
		m.mu.Lock()
		wantUntil := m.attempts["2001:db8::9"].until
		m.mu.Unlock()
		if !wantUntil.Equal(baseNow.Add(attemptLock)) {
			t.Fatalf("lockout until = %v, want %v", wantUntil, baseNow.Add(attemptLock))
		}

		// 锁定期内：已校验为 true 的请求必须在 Lock 2 被拒，额外失败请求不得覆盖 until。
		nowNanos.Store(baseNow.Add(5 * time.Second).UnixNano())
		releaseGood()
		if out := recv(t, goodRes, "good login result"); out.ok || out.cookies != 0 {
			t.Fatalf("concurrent valid login bypassed lockout: %+v", out)
		}
		releaseExtra()
		if out := recv(t, extraRes, "extra-wrong login result"); out.ok {
			t.Fatal("concurrent invalid login should fail")
		}

		m.mu.Lock()
		gotAttempt, sessionCount := m.attempts["2001:db8::9"], len(m.sessions)
		m.mu.Unlock()
		if !gotAttempt.until.Equal(wantUntil) || gotAttempt.count != 0 || sessionCount != 0 {
			t.Fatalf("post-lockout state = (%+v, sessions=%d), want until=%v count=0 sessions=0", gotAttempt, sessionCount, wantUntil)
		}
	})
}

func TestAttemptDecayWindowAndOpportunisticPruning(t *testing.T) {
	t.Run("FailureWindowDecayEvenBetweenGlobalPrunes", func(t *testing.T) {
		m := testFastManager(t, "secret")
		now := time.Date(2026, 12, 24, 14, 0, 0, 0, time.UTC)
		m.now = func() time.Time { return now }

		for range attemptLimit - 1 {
			postLogin(m, "198.51.100.1:1000", "wrong")
		}
		// T0+10m 由其他 IP 触发全局清理并把 nextPrune 推到 T0+11m；
		// IP A 在 T0+10m5s（全局清理节流窗口内）仍应通过 attemptExpired 立即衰减。
		now = now.Add(attemptWindow)
		mustLogin(t, m, "198.51.100.99:1000", "secret")

		now = now.Add(5 * time.Second)
		postLogin(m, "198.51.100.1:1001", "wrong")
		m.mu.Lock()
		a := m.attempts["198.51.100.1"]
		m.mu.Unlock()
		if a.count != 1 || !a.until.IsZero() {
			t.Fatalf("after decay window, attempt = %+v, want count=1 until=zero", a)
		}
		mustLogin(t, m, "198.51.100.1:1001", "secret")

		// 在 attemptWindow 内累积第 5 次失败仍应触发锁定。
		for range attemptLimit - 1 {
			postLogin(m, "198.51.100.2:1000", "wrong")
		}
		now = now.Add(attemptWindow - time.Second)
		postLogin(m, "198.51.100.2:1001", "wrong")
		if _, _, ok := postLogin(m, "198.51.100.2:1001", "secret"); ok {
			t.Fatal("IP B should be locked out on 5th failure within attemptWindow")
		}
	})

	t.Run("ThrottledGlobalPruningOnLogin", func(t *testing.T) {
		m := testFastManager(t, "secret")
		m.TTL = time.Hour
		now := time.Date(2026, 12, 24, 15, 0, 0, 0, time.UTC)
		m.now = func() time.Time { return now }

		c1, _ := mustLogin(t, m, "10.0.0.1:1000", "secret")
		sid1 := cookieValue(c1, cookieName)

		now = now.Add(50 * time.Minute)
		c2, _ := mustLogin(t, m, "10.0.0.10:1000", "secret")
		sid2 := cookieValue(c2, cookieName)
		for range 3 {
			postLogin(m, "10.0.0.2:1000", "wrong")
		}

		// T0+59m30s：触发全局清理并设 nextPrune=T0+60m30s，同时锁定 10.0.0.3 至 T0+60m30s。
		now = now.Add(9*time.Minute + 30*time.Second)
		for range attemptLimit {
			postLogin(m, "10.0.0.3:1000", "wrong")
		}

		// T0+60m05s：未到 nextPrune 时全局清理被节流，并写入活跃的 10.0.0.4/10.0.0.5。
		now = now.Add(35 * time.Second)
		for range 2 {
			postLogin(m, "10.0.0.4:1000", "wrong")
		}
		for range attemptLimit {
			postLogin(m, "10.0.0.5:1000", "wrong")
		}
		m.mu.Lock()
		_, s1Present := m.sessions[sid1]
		_, a2Present := m.attempts["10.0.0.2"]
		m.mu.Unlock()
		if !s1Present || !a2Present {
			t.Fatalf("expected global prune throttled before nextPrune (s1=%v, a2=%v)", s1Present, a2Present)
		}

		// T0+60m35s：超过 nextPrune，新登录触发全局清理。
		now = now.Add(30 * time.Second)
		c3, _ := mustLogin(t, m, "10.0.0.6:1000", "secret")
		sid3 := cookieValue(c3, cookieName)

		m.mu.Lock()
		defer m.mu.Unlock()
		if _, ok := m.sessions[sid1]; ok {
			t.Fatal("expired session s1 should have been pruned")
		}
		if _, ok := m.sessions[sid2]; !ok || m.sessions[sid3].csrf == "" {
			t.Fatal("active sessions s2/s3 should exist")
		}
		if _, ok := m.attempts["10.0.0.2"]; ok {
			t.Fatal("stale failure attempt 10.0.0.2 should have been pruned")
		}
		if _, ok := m.attempts["10.0.0.3"]; ok {
			t.Fatal("expired lockout attempt 10.0.0.3 should have been pruned")
		}
		if a, ok := m.attempts["10.0.0.4"]; !ok || a.count != 2 {
			t.Fatalf("active attempt 10.0.0.4 = (%+v, %v), want count=2", a, ok)
		}
		if a, ok := m.attempts["10.0.0.5"]; !ok || !now.Before(a.until) {
			t.Fatalf("active lockout 10.0.0.5 = (%+v, %v), want active until", a, ok)
		}
	})
}

func TestConcurrentWrongLoginsBoundPBKDF2(t *testing.T) {
	m := testFastManager(t, "secret")
	var calls, running, peak atomic.Int32
	m.checkPassword = func(string) bool {
		calls.Add(1)
		n := running.Add(1)
		defer running.Add(-1)
		for old := peak.Load(); n > old && !peak.CompareAndSwap(old, n); old = peak.Load() {
		}
		time.Sleep(5 * time.Millisecond)
		return false
	}
	var wg sync.WaitGroup
	for range 100 {
		wg.Go(func() { postLogin(m, "192.0.2.1:1000", "wrong") })
	}
	wg.Wait()
	if got := peak.Load(); got > maxVerifying {
		t.Errorf("同时计算 %d 次，上限 %d", got, maxVerifying)
	}
	// 第 5 次失败落账时，其他名额里最多还有 maxVerifying-1 个正在计算。
	if got, limit := calls.Load(), int32(attemptLimit+maxVerifying-1); got > limit {
		t.Errorf("同一地址锁定前计算了 %d 次，上限 %d", got, limit)
	}
}
