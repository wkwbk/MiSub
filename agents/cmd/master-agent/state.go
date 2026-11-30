package main

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/misub/agents/internal/certmgr"
	"github.com/misub/agents/internal/protocol"
	"github.com/misub/agents/internal/singboxcfg"
	"github.com/misub/agents/internal/xraycfg"
)

type cloudflareState struct {
	APIToken string `json:"apiToken,omitempty"`
}

type managedCertRecord struct {
	Domain          string   `json:"domain"`
	Email           string   `json:"email,omitempty"`
	Method          string   `json:"method,omitempty"`
	UpdatedAt       string   `json:"updatedAt,omitempty"`
	TargetWorkerIDs []string `json:"targetWorkerIds,omitempty"`
}

type persistedState struct {
	Workers      map[string]*protocol.WorkerInfo       `json:"workers"`
	Inbounds     map[string]*protocol.InboundSpec      `json:"inbounds"`
	Versions     map[string]int64                      `json:"versions"`
	Outbounds    map[string][]protocol.OutboundSpec    `json:"outbounds,omitempty"`
	Rules        map[string][]protocol.RoutingRuleSpec `json:"rules,omitempty"`
	Cloudflare   *cloudflareState                      `json:"cloudflare,omitempty"`
	ManagedCerts map[string]*managedCertRecord         `json:"managedCerts,omitempty"`
}

// MasterServer holds the single source of truth for Workers, Inbounds, Outbounds, Routing, and telemetry.
type MasterServer struct {
	mu              sync.RWMutex
	startedAt       time.Time
	adminToken      string
	workerToken     string
	probeCoreBin    string
	cfBaseURL       string
	statePath       string
	certMgr         *certmgr.Manager
	state           persistedState
	activeSnapshot  map[string]string                   // workerID -> active client signature for expiry detection
	workerLogs      map[string][]string                 // workerID -> latest up to 50 log lines
	pendingCommands map[string][]protocol.WorkerCommand // workerID -> queued remote commands
}

func NewMasterServer(adminToken, workerToken, probeCoreBin, dataDir string) (*MasterServer, error) {
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nil, err
	}
	s := &MasterServer{
		startedAt:       time.Now(),
		adminToken:      adminToken,
		workerToken:     workerToken,
		probeCoreBin:    strings.TrimSpace(probeCoreBin),
		statePath:       filepath.Join(dataDir, "master-state.json"),
		certMgr:         certmgr.NewManager(filepath.Join(dataDir, "certs"), ""),
		activeSnapshot:  make(map[string]string),
		workerLogs:      make(map[string][]string),
		pendingCommands: make(map[string][]protocol.WorkerCommand),
		state: persistedState{
			Workers:      make(map[string]*protocol.WorkerInfo),
			Inbounds:     make(map[string]*protocol.InboundSpec),
			Versions:     make(map[string]int64),
			Outbounds:    make(map[string][]protocol.OutboundSpec),
			Rules:        make(map[string][]protocol.RoutingRuleSpec),
			ManagedCerts: make(map[string]*managedCertRecord),
		},
	}
	s.loadState()
	s.refreshAllSnapshotsLocked(time.Now().UnixMilli())
	return s, nil
}

func (s *MasterServer) loadState() {
	data, err := os.ReadFile(s.statePath)
	if err != nil {
		return
	}
	var loaded persistedState
	if err := json.Unmarshal(data, &loaded); err != nil {
		log.Printf("[master] warn: failed to parse state file: %v", err)
		return
	}
	if loaded.Workers != nil {
		s.state.Workers = loaded.Workers
	}
	if loaded.Inbounds != nil {
		s.state.Inbounds = loaded.Inbounds
	}
	if loaded.Versions != nil {
		s.state.Versions = loaded.Versions
	}
	if loaded.Outbounds != nil {
		s.state.Outbounds = loaded.Outbounds
	}
	if loaded.Rules != nil {
		s.state.Rules = loaded.Rules
	}
	if loaded.Cloudflare != nil {
		s.state.Cloudflare = loaded.Cloudflare
	}
	if loaded.ManagedCerts != nil {
		s.state.ManagedCerts = loaded.ManagedCerts
	}
	for _, ib := range s.state.Inbounds {
		if ib != nil {
			s.hydrateShareLinksLocked(ib)
		}
	}
}

func (s *MasterServer) saveStateLocked() {
	data, err := json.MarshalIndent(s.state, "", "  ")
	if err != nil {
		log.Printf("[master] warn: marshal state failed: %v", err)
		return
	}
	tmp := s.statePath + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		log.Printf("[master] warn: write state tmp failed: %v", err)
		return
	}
	if err := os.Rename(tmp, s.statePath); err != nil {
		log.Printf("[master] warn: rename state failed: %v", err)
	}
}

func (s *MasterServer) workerActiveSignatureLocked(workerID string, nowMs int64) string {
	parts := make([]string, 0)
	for _, ib := range s.state.Inbounds {
		if ib.WorkerID != workerID || !ib.Enabled {
			continue
		}
		for _, c := range xraycfg.ActiveClients(*ib, nowMs) {
			parts = append(parts, ib.ID+":"+c.ID)
		}
	}
	sort.Strings(parts)
	return strings.Join(parts, ",")
}

func (s *MasterServer) refreshAllSnapshotsLocked(nowMs int64) {
	for id := range s.state.Workers {
		s.activeSnapshot[id] = s.workerActiveSignatureLocked(id, nowMs)
	}
}

// StartExpiryWatcher runs every minute, auto-disables expired clients, and bumps worker configVersion.
func (s *MasterServer) StartExpiryWatcher() {
	ticker := time.NewTicker(1 * time.Minute)
	go func() {
		defer ticker.Stop()
		for range ticker.C {
			nowMs := time.Now().UnixMilli()
			s.mu.Lock()
			changed := false
			for workerID := range s.state.Workers {
				workerBumped := false
				for _, ib := range s.state.Inbounds {
					if ib.WorkerID != workerID {
						continue
					}
					for i := range ib.Clients {
						c := &ib.Clients[i]
						if c.Enable && c.ExpiryTime > 0 && c.ExpiryTime <= nowMs {
							c.Enable = false
							workerBumped = true
							log.Printf("[master] auto-disabled expired client %s on worker %s", c.Email, workerID)
						}
					}
				}
				sig := s.workerActiveSignatureLocked(workerID, nowMs)
				prev, existed := s.activeSnapshot[workerID]
				if workerBumped || (existed && prev != sig) {
					s.state.Versions[workerID]++
					changed = true
					log.Printf("[master] client state changed on worker %s -> configVersion=%d", workerID, s.state.Versions[workerID])
				}
				s.activeSnapshot[workerID] = sig
			}
			if changed {
				s.saveStateLocked()
			}
			s.mu.Unlock()
		}
	}()
}

func (s *MasterServer) hydrateShareLinksLocked(ib *protocol.InboundSpec) {
	publicHost := "127.0.0.1"
	if wk, ok := s.state.Workers[ib.WorkerID]; ok && strings.TrimSpace(wk.PublicHost) != "" {
		publicHost = wk.PublicHost
	}
	firstLink := ""
	useSingbox := singboxcfg.IsSingboxProtocol(ib.Protocol)
	for i := range ib.Clients {
		if useSingbox {
			ib.Clients[i].ShareLink = singboxcfg.BuildClientShareLink(*ib, ib.Clients[i], publicHost)
		} else {
			ib.Clients[i].ShareLink = xraycfg.BuildClientShareLink(*ib, ib.Clients[i], publicHost)
		}
		if firstLink == "" && ib.Clients[i].Enable && ib.Clients[i].ShareLink != "" {
			firstLink = ib.Clients[i].ShareLink
		}
	}
	if firstLink == "" && len(ib.Clients) > 0 {
		firstLink = ib.Clients[0].ShareLink
	}
	ib.ShareLink = firstLink
}

func (s *MasterServer) ensureDefaultOutboundsLocked(workerID string) []protocol.OutboundSpec {
	list := s.state.Outbounds[workerID]
	if len(list) == 0 {
		list = []protocol.OutboundSpec{
			{ID: "ob-direct", Tag: "direct", Remark: "直连 (Freedom)", Protocol: "freedom", IsDefault: true},
			{ID: "ob-blocked", Tag: "blocked", Remark: "黑洞拦截 (Blackhole)", Protocol: "blackhole"},
		}
		s.state.Outbounds[workerID] = list
	}
	return list
}

func normalizeInboundSpec(req protocol.UpsertInboundRequest, existing *protocol.InboundSpec, workerName string) (*protocol.InboundSpec, error) {
	protoName := strings.ToLower(strings.TrimSpace(req.Protocol))
	if protoName == "" && existing != nil {
		protoName = existing.Protocol
	}
	if protoName == "" {
		protoName = "vless"
	}
	switch protoName {
	case "vless", "vmess", "trojan", "shadowsocks", "hysteria2", "tuic":
	default:
		return nil, fmt.Errorf("unsupported protocol %q (use vless, vmess, trojan, shadowsocks, hysteria2, tuic)", protoName)
	}

	if req.Port < 1 || req.Port > 65535 {
		return nil, fmt.Errorf("port must be between 1 and 65535")
	}
	if req.SharePort < 0 || req.SharePort > 65535 {
		return nil, fmt.Errorf("sharePort must be between 0 and 65535")
	}

	var id, createdAt string
	if existing != nil {
		id = existing.ID
		createdAt = existing.CreatedAt
	} else {
		rawID, err := xraycfg.GenerateUUIDv4()
		if err != nil {
			return nil, err
		}
		id = "ib-" + rawID[:8]
		createdAt = time.Now().UTC().Format(time.RFC3339)
	}

	listen := strings.TrimSpace(req.Listen)
	if listen == "" {
		listen = "0.0.0.0"
	}
	remark := strings.TrimSpace(req.Remark)
	if remark == "" {
		remark = fmt.Sprintf("%s-%s-%d", workerName, protoName, req.Port)
	}
	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	} else if existing != nil {
		enabled = existing.Enabled
	}

	var stream protocol.StreamSettings
	if req.StreamSettings != nil {
		stream = *req.StreamSettings
	} else if existing != nil {
		stream = existing.StreamSettings
	}
	if stream.Network == "" {
		stream.Network = "tcp"
	}
	stream.Network = strings.ToLower(strings.TrimSpace(stream.Network))
	if stream.Security == "" {
		if protoName == "vless" && req.StreamSettings == nil {
			stream.Security = "reality"
		} else {
			stream.Security = "none"
		}
	}
	stream.Security = strings.ToLower(strings.TrimSpace(stream.Security))

	if protoName == "shadowsocks" {
		stream.Network = "tcp"
		stream.Security = "none"
	} else if singboxcfg.IsSingboxProtocol(protoName) {
		stream.Network = "udp"
		stream.Security = "tls"
	}

	switch stream.Network {
	case "ws":
		if stream.WSSettings == nil {
			stream.WSSettings = &protocol.WSSettings{Path: "/"}
		}
		if stream.WSSettings.Path == "" {
			stream.WSSettings.Path = "/"
		}
	case "grpc":
		if stream.GRPCSettings == nil {
			stream.GRPCSettings = &protocol.GRPCSettings{ServiceName: "grpc"}
		}
	case "xhttp":
		if stream.XHTTPSettings == nil {
			stream.XHTTPSettings = &protocol.XHTTPSettings{Path: "/", Mode: "auto"}
		}
		if stream.XHTTPSettings.Path == "" {
			stream.XHTTPSettings.Path = "/"
		}
		if stream.XHTTPSettings.Mode == "" {
			stream.XHTTPSettings.Mode = "auto"
		}
	case "httpupgrade":
		if stream.HTTPUpgradeSettings == nil {
			stream.HTTPUpgradeSettings = &protocol.HTTPUpgradeSettings{Path: "/"}
		}
		if stream.HTTPUpgradeSettings.Path == "" {
			stream.HTTPUpgradeSettings.Path = "/"
		}
	}

	switch stream.Security {
	case "reality":
		if stream.RealitySettings == nil {
			stream.RealitySettings = &protocol.RealitySettings{}
		}
		r := stream.RealitySettings
		if len(r.ServerNames) == 0 {
			r.ServerNames = []string{"www.microsoft.com"}
		}
		if strings.TrimSpace(r.Dest) == "" {
			r.Dest = r.ServerNames[0] + ":443"
		}
		if strings.TrimSpace(r.PrivateKey) == "" || strings.TrimSpace(r.PublicKey) == "" {
			priv, pub, err := xraycfg.GenerateRealityKeyPair()
			if err != nil {
				return nil, err
			}
			r.PrivateKey = priv
			r.PublicKey = pub
		}
		if len(r.ShortIds) == 0 {
			sid, err := xraycfg.GenerateShortID()
			if err != nil {
				return nil, err
			}
			r.ShortIds = []string{sid}
		}
		if strings.TrimSpace(r.Fingerprint) == "" {
			r.Fingerprint = "chrome"
		}
	case "tls":
		if stream.TLSSettings == nil {
			alpn := []string{"h2", "http/1.1"}
			allowInsecure := false
			if singboxcfg.IsSingboxProtocol(protoName) {
				alpn = []string{"h3"}
				allowInsecure = true
			}
			stream.TLSSettings = &protocol.TLSSettings{
				ServerName:    "bing.com",
				ALPN:          alpn,
				AllowInsecure: allowInsecure,
			}
		} else if singboxcfg.IsSingboxProtocol(protoName) {
			if len(stream.TLSSettings.ALPN) == 0 {
				stream.TLSSettings.ALPN = []string{"h3"}
			}
			if (strings.TrimSpace(stream.TLSSettings.CertFile) == "" || strings.TrimSpace(stream.TLSSettings.KeyFile) == "") &&
				strings.TrimSpace(stream.TLSSettings.ServerName) == "" {
				stream.TLSSettings.ServerName = "bing.com"
			}
		}
	}

	var hy2Settings *protocol.Hysteria2Settings
	if protoName == "hysteria2" {
		if req.Hysteria2Settings != nil {
			cp := *req.Hysteria2Settings
			hy2Settings = &cp
		} else if existing != nil && existing.Hysteria2Settings != nil {
			cp := *existing.Hysteria2Settings
			hy2Settings = &cp
		} else {
			hy2Settings = &protocol.Hysteria2Settings{}
		}
	}

	var tuicSettings *protocol.TuicSettings
	if protoName == "tuic" {
		if req.TuicSettings != nil {
			cp := *req.TuicSettings
			tuicSettings = &cp
		} else if existing != nil && existing.TuicSettings != nil {
			cp := *existing.TuicSettings
			tuicSettings = &cp
		} else {
			tuicSettings = &protocol.TuicSettings{CongestionControl: "bbr"}
		}
		if strings.TrimSpace(tuicSettings.CongestionControl) == "" {
			tuicSettings.CongestionControl = "bbr"
		}
	}

	sniffing := protocol.SniffingSettings{
		Enabled:      true,
		DestOverride: xraycfg.DefaultSniffingDestOverride,
	}
	if req.Sniffing != nil {
		sniffing = *req.Sniffing
		if len(sniffing.DestOverride) == 0 {
			sniffing.DestOverride = xraycfg.DefaultSniffingDestOverride
		}
	}

	method := strings.TrimSpace(req.Method)
	serverPass := strings.TrimSpace(req.Password)
	if protoName == "shadowsocks" {
		if method == "" {
			method = "2022-blake3-aes-128-gcm"
		}
		if serverPass == "" {
			if existing != nil && existing.Password != "" && existing.Method == method {
				serverPass = existing.Password
			} else {
				var err error
				serverPass, err = xraycfg.GenerateSSPassword(method)
				if err != nil {
					return nil, err
				}
			}
		}
	}

	clients := req.Clients
	if len(clients) == 0 {
		if existing != nil && len(existing.Clients) > 0 {
			clients = existing.Clients
		} else {
			clients = []protocol.ClientSpec{
				{
					Email:   remark,
					Enable:  true,
					SubSync: true,
				},
			}
		}
	}

	existingClientsByID := make(map[string]protocol.ClientSpec)
	if existing != nil {
		for _, ec := range existing.Clients {
			if ec.ID != "" {
				existingClientsByID[ec.ID] = ec
			}
		}
	}

	normalizedClients := make([]protocol.ClientSpec, 0, len(clients))
	for idx, c := range clients {
		nc, err := normalizeClientSpec(c, protoName, method, stream, fmt.Sprintf("%s-%d", remark, idx+1))
		if err != nil {
			return nil, err
		}
		if prev, ok := existingClientsByID[nc.ID]; ok {
			nc.Up = prev.Up
			nc.Down = prev.Down
		}
		normalizedClients = append(normalizedClients, nc)
	}

	var prevUp, prevDown int64
	var prevRelayLandingID string
	if existing != nil {
		prevUp = existing.Up
		prevDown = existing.Down
		prevRelayLandingID = existing.RelayLandingInboundID
	}

	return &protocol.InboundSpec{
		ID:                    id,
		WorkerID:              req.WorkerID,
		Tag:                   fmt.Sprintf("%s-%d", protoName, req.Port),
		Remark:                remark,
		Protocol:              protoName,
		Listen:                listen,
		Port:                  req.Port,
		ShareHost:             strings.TrimSpace(req.ShareHost),
		SharePort:             req.SharePort,
		Enabled:               enabled,
		Method:                method,
		Password:              serverPass,
		TotalGB:               req.TotalGB,
		ExpiryTime:            req.ExpiryTime,
		StreamSettings:        stream,
		Sniffing:              sniffing,
		Hysteria2Settings:     hy2Settings,
		TuicSettings:          tuicSettings,
		Clients:               normalizedClients,
		Up:                    prevUp,
		Down:                  prevDown,
		RelayLandingInboundID: prevRelayLandingID,
		CreatedAt:             createdAt,
		UpdatedAt:             time.Now().UTC().Format(time.RFC3339),
	}, nil
}

func normalizeClientSpec(
	c protocol.ClientSpec,
	protoName string,
	ssMethod string,
	stream protocol.StreamSettings,
	fallbackEmail string,
) (protocol.ClientSpec, error) {
	if strings.TrimSpace(c.ID) == "" {
		rawID, err := xraycfg.GenerateUUIDv4()
		if err != nil {
			return c, err
		}
		c.ID = "cl-" + rawID[:8]
	}
	c.Email = strings.TrimSpace(c.Email)
	if c.Email == "" {
		c.Email = fallbackEmail
	}

	switch protoName {
	case "vless", "vmess":
		if strings.TrimSpace(c.UUID) == "" {
			u, err := xraycfg.GenerateUUIDv4()
			if err != nil {
				return c, err
			}
			c.UUID = u
		}
		if protoName == "vless" && stream.Network == "tcp" && stream.Security == "reality" && strings.TrimSpace(c.Flow) == "" {
			c.Flow = "xtls-rprx-vision"
		}
	case "trojan", "hysteria2":
		if strings.TrimSpace(c.Password) == "" {
			p, err := xraycfg.GenerateUUIDv4()
			if err != nil {
				return c, err
			}
			c.Password = p
		}
	case "tuic":
		if strings.TrimSpace(c.UUID) == "" {
			u, err := xraycfg.GenerateUUIDv4()
			if err != nil {
				return c, err
			}
			c.UUID = u
		}
		if strings.TrimSpace(c.Password) == "" {
			p, err := xraycfg.GenerateUUIDv4()
			if err != nil {
				return c, err
			}
			c.Password = p
		}
	case "shadowsocks":
		if strings.TrimSpace(c.Password) == "" {
			p, err := xraycfg.GenerateSSPassword(ssMethod)
			if err != nil {
				return c, err
			}
			c.Password = p
		}
	}
	return c, nil
}

func (s *MasterServer) handleStateExport(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}

	s.mu.RLock()
	rawState, err := json.Marshal(s.state)
	s.mu.RUnlock()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	var snapshot persistedState
	if err := json.Unmarshal(rawState, &snapshot); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if snapshot.Workers == nil {
		snapshot.Workers = make(map[string]*protocol.WorkerInfo)
	}
	if snapshot.Inbounds == nil {
		snapshot.Inbounds = make(map[string]*protocol.InboundSpec)
	}
	if snapshot.Versions == nil {
		snapshot.Versions = make(map[string]int64)
	}
	if snapshot.Outbounds == nil {
		snapshot.Outbounds = make(map[string][]protocol.OutboundSpec)
	}
	if snapshot.Rules == nil {
		snapshot.Rules = make(map[string][]protocol.RoutingRuleSpec)
	}
	if snapshot.ManagedCerts == nil {
		snapshot.ManagedCerts = make(map[string]*managedCertRecord)
	}
	// Never export plaintext Cloudflare API credentials outside Master local state.
	snapshot.Cloudflare = nil

	writeJSON(w, http.StatusOK, map[string]any{
		"success":    true,
		"version":    masterVersion,
		"exportedAt": time.Now().UTC().Format(time.RFC3339),
		"state":      snapshot,
	})
}

func (s *MasterServer) handleStateImport(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}

	var payload struct {
		State     *persistedState                     `json:"state"`
		Workers   map[string]*protocol.WorkerInfo     `json:"workers"`
		Inbounds  map[string]*protocol.InboundSpec    `json:"inbounds"`
		Versions  map[string]int64                    `json:"versions"`
		Outbounds map[string][]protocol.OutboundSpec  `json:"outbounds"`
		Rules     map[string][]protocol.RoutingRuleSpec `json:"rules"`
	}
	if !decodeJSON(w, r, &payload) {
		return
	}

	var imported persistedState
	if payload.State != nil {
		imported = *payload.State
	} else {
		imported = persistedState{
			Workers:   payload.Workers,
			Inbounds:  payload.Inbounds,
			Versions:  payload.Versions,
			Outbounds: payload.Outbounds,
			Rules:     payload.Rules,
		}
	}

	if imported.Workers == nil && imported.Inbounds == nil && imported.Outbounds == nil && imported.Rules == nil {
		writeError(w, http.StatusBadRequest, "invalid backup JSON: missing state fields")
		return
	}

	if imported.Workers == nil {
		imported.Workers = make(map[string]*protocol.WorkerInfo)
	}
	if imported.Inbounds == nil {
		imported.Inbounds = make(map[string]*protocol.InboundSpec)
	}
	if imported.Versions == nil {
		imported.Versions = make(map[string]int64)
	}
	if imported.Outbounds == nil {
		imported.Outbounds = make(map[string][]protocol.OutboundSpec)
	}
	if imported.Rules == nil {
		imported.Rules = make(map[string][]protocol.RoutingRuleSpec)
	}
	if imported.ManagedCerts == nil {
		imported.ManagedCerts = make(map[string]*managedCertRecord)
	}

	s.mu.Lock()
	if imported.Cloudflare == nil {
		imported.Cloudflare = s.state.Cloudflare
	}
	s.state = imported
	for _, ib := range s.state.Inbounds {
		if ib != nil {
			s.hydrateShareLinksLocked(ib)
		}
	}
	bumpedWorkers := make(map[string]struct{})
	for id := range s.state.Workers {
		bumpedWorkers[id] = struct{}{}
	}
	for _, ib := range s.state.Inbounds {
		if ib != nil && strings.TrimSpace(ib.WorkerID) != "" {
			bumpedWorkers[ib.WorkerID] = struct{}{}
		}
	}
	for id := range bumpedWorkers {
		s.state.Versions[id]++
	}
	s.refreshAllSnapshotsLocked(time.Now().UnixMilli())
	s.saveStateLocked()
	workersCount := len(s.state.Workers)
	inboundsCount := len(s.state.Inbounds)
	s.mu.Unlock()

	log.Printf("[master] imported state snapshot (workers=%d, inbounds=%d)", workersCount, inboundsCount)
	writeJSON(w, http.StatusOK, map[string]any{
		"success":       true,
		"workersCount":  workersCount,
		"inboundsCount": inboundsCount,
	})
}
