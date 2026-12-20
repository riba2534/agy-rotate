package model

import "time"

// Machine 是允许远程 agent 访问中心网关的客户端机器。
type Machine struct {
	ID            string    `json:"id"`
	Name          string    `json:"name"`
	TokenHash     string    `json:"-"`
	TokenPrefix   string    `json:"tokenPrefix,omitempty"`
	Enabled       bool      `json:"enabled"`
	CreatedAt     time.Time `json:"createdAt,omitzero"`
	LastSeenAt    time.Time `json:"lastSeenAt,omitzero"`
	LastIP        string    `json:"lastIp,omitempty"`
	ClientVersion string    `json:"clientVersion,omitempty"`
	Note          string    `json:"note,omitempty"`
}

// GatewaySession 是一个远程 agent 的会话租约记录。
type GatewaySession struct {
	MachineID    string    `json:"machineId"`
	SessionID    string    `json:"sessionId"`
	Group        Group     `json:"group"`
	Email        string    `json:"email"`
	CreatedAt    time.Time `json:"createdAt,omitzero"`
	LastSeenAt   time.Time `json:"lastSeenAt,omitzero"`
	RequestCount int64     `json:"requestCount"`
	ReleasedAt   time.Time `json:"releasedAt,omitzero"`
}

// GatewayRequest 是远程请求审计记录，不包含请求体和 token。
type GatewayRequest struct {
	ID         int64         `json:"id"`
	Time       time.Time     `json:"time"`
	MachineID  string        `json:"machineId"`
	SessionID  string        `json:"sessionId"`
	Email      string        `json:"email,omitempty"`
	Group      Group         `json:"group,omitempty"`
	Model      string        `json:"model,omitempty"`
	Method     string        `json:"method"`
	Status     int           `json:"status"`
	Duration   time.Duration `json:"duration"`
	RetryCount int           `json:"retryCount"`
	RequestID  string        `json:"requestId,omitempty"`
	ErrorKind  string        `json:"errorKind,omitempty"`
}

// AuditEvent 是管理和机器操作的审计记录。
type AuditEvent struct {
	ID        int64     `json:"id"`
	Time      time.Time `json:"time"`
	Actor     string    `json:"actor"`
	Kind      string    `json:"kind"`
	MachineID string    `json:"machineId,omitempty"`
	Detail    string    `json:"detail"`
}
