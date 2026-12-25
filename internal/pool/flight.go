package pool

import (
	"context"
	"sync"
	"time"
)

// opTimeout 是一次令牌刷新或额度检查的总时限。
const opTimeout = 2 * time.Minute

// flight 合并同一 key 的并发调用：执行期间到达的调用等待并共享同一个结果。
type flight[T any] struct {
	mu    sync.Mutex
	calls map[string]*flightCall[T]
}

type flightCall[T any] struct {
	done chan struct{}
	val  T
	err  error
}

// do 执行 fn 或等待正在执行的同 key 调用。fn 拿到的 ctx 不随调用方取消（结果对其他等待者仍有用），
// 只受 opTimeout 限制；调用方 ctx 已取消时不启动新调用，等待者自己的 ctx 取消时提前返回。
func (f *flight[T]) do(ctx context.Context, key string, fn func(context.Context) (T, error)) (T, error) {
	if err := ctx.Err(); err != nil {
		var zero T
		return zero, err
	}
	f.mu.Lock()
	if c, ok := f.calls[key]; ok {
		f.mu.Unlock()
		select {
		case <-c.done:
			return c.val, c.err
		case <-ctx.Done():
			var zero T
			return zero, ctx.Err()
		}
	}
	c := &flightCall[T]{done: make(chan struct{})}
	if f.calls == nil {
		f.calls = make(map[string]*flightCall[T])
	}
	f.calls[key] = c
	f.mu.Unlock()

	defer func() {
		f.mu.Lock()
		delete(f.calls, key)
		f.mu.Unlock()
		close(c.done)
	}()
	cctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), opTimeout)
	defer cancel()
	c.val, c.err = fn(cctx)
	return c.val, c.err
}
