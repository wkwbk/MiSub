package main

import (
	"crypto/subtle"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/misub/agents/internal/probe"
	"github.com/misub/agents/internal/protocol"
	"github.com/misub/agents/internal/xraycfg"
)

const masterVersion = "0.3.0-mvp"

type persistedState struct {
	Workers   map[string]*protocol.WorkerInfo        `json:"workers"`
	Inbounds  map[string]*protocol.InboundSpec       `json:"inbounds"`
	Versions  map[string]int64                       `json:"versions"`
	Outbounds map[string][]protocol.OutboundSpec     `json:"outbounds,omitempty"`
	Rules     map[string][]protocol.RoutingRuleSpec  `json:"rules,omitempty"`
}

type MasterServer struct {
	mu             sync.RWMutex
	startedAt      time.Time
	adminToken     string
	workerToken    string
	probeCoreBin   string
	statePath      string
	state          persistedState
	activeSnapshot map[string]string // workerID -> active client signature for expiry detection
}

func NewMasterServer(adminToken, workerToken, probeCoreBin, dataDir string) (*MasterServer, error) {
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nil, err
	}
	s := &MasterServer{
		startedAt:      time.Now(),
		adminToken:     adminToken,
		workerToken:    workerToken,
		probeCoreBin:   strings.TrimSpace(probeCoreBin),
		statePath:      filepath.Join(dataDir, "master-state.json"),
		activeSnapshot: make(map[string]string),
		state: persistedState{
			Workers:   make(map[string]*protocol.WorkerInfo),
			Inbounds:  make(map[string]*protocol.InboundSpec),
			Versions:  make(map[string]int64),
			Outbounds: make(map[string][]protocol.OutboundSpec),
			Rules:     make(map[string][]protocol.RoutingRuleSpec),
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

	// Auto-migrate v0.1 flat inbound records (e.g. protocol: "vless-reality", top-level uuid/keys, empty clients)
	var rawState struct {
		Inbounds map[string]struct {
			Protocol   string `json:"protocol"`
			UUID       string `json:"uuid"`
			Password   string `json:"password"`
			Flow       string `json:"flow"`
			ServerName string `json:"serverName"`
			Dest       string `json:"dest"`
			PublicKey  string `json:"publicKey"`
			PrivateKey string `json:"privateKey"`
			ShortID    string `json:"shortId"`
		} `json:"inbounds"`
	}
	_ = json.Unmarshal(data, &rawState)

	migrated := false
	for id, ib := range s.state.Inbounds {
		if ib == nil {
			continue
		}
		legacy := rawState.Inbounds[id]
		isLegacyReality := strings.EqualFold(ib.Protocol, "vless-reality")
		if isLegacyReality {
			ib.Protocol = "vless"
			migrated = true
		}
		if ib.StreamSettings.Network == "" {
			ib.StreamSettings.Network = "tcp"
			migrated = true
		}
		if ib.StreamSettings.Security == "" {
			if isLegacyReality || legacy.PublicKey != "" || legacy.PrivateKey != "" {
				ib.StreamSettings.Security = "reality"
			} else {
				ib.StreamSettings.Security = "none"
			}
			migrated = true
		}
		if ib.StreamSettings.Security == "reality" && ib.StreamSettings.RealitySettings == nil {
			sni := strings.TrimSpace(legacy.ServerName)
			if sni == "" {
				sni = "www.microsoft.com"
			}
			dest := strings.TrimSpace(legacy.Dest)
			if dest == "" {
				dest = sni + ":443"
			}
			priv, pub := legacy.PrivateKey, legacy.PublicKey
			if priv == "" || pub == "" {
				priv, pub, _ = xraycfg.GenerateRealityKeyPair()
			}
			sid := legacy.ShortID
			if sid == "" {
				sid, _ = xraycfg.GenerateShortID()
			}
			ib.StreamSettings.RealitySettings = &protocol.RealitySettings{
				Dest:        dest,
				ServerNames: []string{sni},
				PrivateKey:  priv,
				PublicKey:   pub,
				ShortIds:    []string{sid},
				Fingerprint: "chrome",
			}
			migrated = true
		}
		if len(ib.Sniffing.DestOverride) == 0 {
			ib.Sniffing = protocol.SniffingSettings{
				Enabled:      true,
				DestOverride: xraycfg.DefaultSniffingDestOverride,
			}
			migrated = true
		}
		if len(ib.Clients) == 0 {
			email := strings.TrimSpace(ib.Remark)
			if email == "" {
				email = ib.Tag
			}
			c := protocol.ClientSpec{
				ID:      "cl-migrated",
				Email:   email,
				UUID:    legacy.UUID,
				Password: legacy.Password,
				Flow:    legacy.Flow,
				Enable:  true,
				SubSync: true,
			}
			if nc, err := normalizeClientSpec(c, ib.Protocol, ib.Method, ib.StreamSettings, email); err == nil {
				ib.Clients = []protocol.ClientSpec{nc}
				migrated = true
			}
		}
		s.hydrateShareLinksLocked(ib)
	}
	if migrated {
		s.saveStateLocked()
		log.Printf("[master] migrated legacy v0.1 inbound records in %s", s.statePath)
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
	for i := range ib.Clients {
		ib.Clients[i].ShareLink = xraycfg.BuildClientShareLink(*ib, ib.Clients[i], publicHost)
		if firstLink == "" && ib.Clients[i].Enable && ib.Clients[i].ShareLink != "" {
			firstLink = ib.Clients[i].ShareLink
		}
	}
	if firstLink == "" && len(ib.Clients) > 0 {
		firstLink = ib.Clients[0].ShareLink
	}
	ib.ShareLink = firstLink
}

func normalizeInboundSpec(req protocol.UpsertInboundRequest, existing *protocol.InboundSpec, workerName string) (*protocol.InboundSpec, error) {
	protoName := strings.ToLower(strings.TrimSpace(req.Protocol))
	legacyReality := false
	if protoName == "vless-reality" {
		protoName = "vless"
		legacyReality = true
	}
	if protoName == "" && existing != nil {
		protoName = existing.Protocol
	}
	if protoName == "" {
		protoName = "vless"
	}
	switch protoName {
	case "vless", "vmess", "trojan", "shadowsocks":
	default:
		return nil, fmt.Errorf("unsupported protocol %q (use vless, vmess, trojan, shadowsocks)", protoName)
	}

	if req.Port < 1 || req.Port > 65535 {
		return nil, fmt.Errorf("port must be between 1 and 65535")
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

	// Stream settings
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
	if legacyReality && stream.Security == "" {
		stream.Security = "reality"
	}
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
	}

	// Ensure transport sub-structs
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
	}

	// Ensure security sub-structs & auto-generate REALITY keys when missing
	switch stream.Security {
	case "reality":
		if stream.RealitySettings == nil {
			stream.RealitySettings = &protocol.RealitySettings{}
		}
		r := stream.RealitySettings
		if len(r.ServerNames) == 0 {
			sni := strings.TrimSpace(req.ServerName)
			if sni == "" {
				sni = "www.microsoft.com"
			}
			r.ServerNames = []string{sni}
		}
		if strings.TrimSpace(r.Dest) == "" {
			if strings.TrimSpace(req.Dest) != "" {
				r.Dest = strings.TrimSpace(req.Dest)
			} else {
				r.Dest = r.ServerNames[0] + ":443"
			}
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
			stream.TLSSettings = &protocol.TLSSettings{
				ServerName: strings.TrimSpace(req.ServerName),
				ALPN:       []string{"h2", "http/1.1"},
			}
		}
	}

	// Sniffing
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

	// Shadowsocks method & server password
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

	// Clients normalization (default to 1 client if omitted on create)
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
	if existing != nil {
		prevUp = existing.Up
		prevDown = existing.Down
	}

	ib := &protocol.InboundSpec{
		ID:             id,
		WorkerID:       req.WorkerID,
		Tag:            fmt.Sprintf("%s-%d", protoName, req.Port),
		Remark:         remark,
		Protocol:       protoName,
		Listen:         listen,
		Port:           req.Port,
		Enabled:        enabled,
		Method:         method,
		Password:       serverPass,
		StreamSettings: stream,
		Sniffing:       sniffing,
		Clients:        normalizedClients,
		Up:             prevUp,
		Down:           prevDown,
		CreatedAt:      createdAt,
		UpdatedAt:      time.Now().UTC().Format(time.RFC3339),
	}
	return ib, nil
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
	case "trojan":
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

func (s *MasterServer) authMiddleware(expected string, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		setCORS(w)
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if expected != "" {
			got := extractBearer(r)
			if len(got) != len(expected) || subtle.ConstantTimeCompare([]byte(got), []byte(expected)) != 1 {
				writeJSON(w, http.StatusUnauthorized, map[string]any{"success": false, "error": "unauthorized"})
				return
			}
		}
		next(w, r)
	}
}

func (s *MasterServer) handleHealth(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	totalWorkers := len(s.state.Workers)
	onlineWorkers := 0
	now := time.Now()
	for _, wk := range s.state.Workers {
		if now.Sub(wk.LastSeen) <= 30*time.Second {
			onlineWorkers++
		}
	}
	totalInbounds := len(s.state.Inbounds)
	s.mu.RUnlock()

	core := probe.DetectCore(s.probeCoreBin)

	writeJSON(w, http.StatusOK, map[string]any{
		"success":       true,
		"version":       masterVersion,
		"uptimeSeconds": int64(time.Since(s.startedAt).Seconds()),
		"workersTotal":  totalWorkers,
		"workersOnline": onlineWorkers,
		"inboundsTotal": totalInbounds,
		"probeCore":     core.Engine,
		"probeCorePath": core.Path,
		"timestamp":     time.Now().UTC().Format(time.RFC3339),
	})
}

func (s *MasterServer) handleWorkers(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"success": false, "error": "method not allowed"})
		return
	}

	s.mu.RLock()
	now := time.Now()
	counts := make(map[string]int)
	for _, ib := range s.state.Inbounds {
		counts[ib.WorkerID]++
	}
	list := make([]protocol.WorkerInfo, 0, len(s.state.Workers))
	for _, wk := range s.state.Workers {
		cp := *wk
		cp.Online = now.Sub(wk.LastSeen) <= 30*time.Second
		cp.ConfigVersion = s.state.Versions[wk.ID]
		cp.InboundsCount = counts[wk.ID]
		list = append(list, cp)
	}
	s.mu.RUnlock()

	sort.Slice(list, func(i, j int) bool { return list[i].Name < list[j].Name })
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "workers": list})
}

func (s *MasterServer) handleInbounds(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		s.mu.RLock()
		list := make([]protocol.InboundSpec, 0, len(s.state.Inbounds))
		for _, ib := range s.state.Inbounds {
			cp := *ib
			cp.Clients = append([]protocol.ClientSpec(nil), ib.Clients...)
			s.hydrateShareLinksLocked(&cp)
			list = append(list, cp)
		}
		s.mu.RUnlock()
		sort.Slice(list, func(i, j int) bool { return list[i].CreatedAt > list[j].CreatedAt })
		writeJSON(w, http.StatusOK, map[string]any{"success": true, "inbounds": list})

	case http.MethodPost:
		var req protocol.UpsertInboundRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "invalid JSON body"})
			return
		}
		if strings.TrimSpace(req.WorkerID) == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "workerId is required"})
			return
		}

		s.mu.Lock()
		wk, exists := s.state.Workers[req.WorkerID]
		if !exists {
			s.mu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]any{"success": false, "error": "worker not found"})
			return
		}

		ib, err := normalizeInboundSpec(req, nil, wk.Name)
		if err != nil {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": err.Error()})
			return
		}

		s.hydrateShareLinksLocked(ib)
		s.state.Inbounds[ib.ID] = ib
		s.state.Versions[wk.ID]++
		ver := s.state.Versions[wk.ID]
		s.activeSnapshot[wk.ID] = s.workerActiveSignatureLocked(wk.ID, time.Now().UnixMilli())
		s.saveStateLocked()
		s.mu.Unlock()

		log.Printf("[master] created inbound %s (%s/%s/%s :%d, clients=%d) on worker %s (v%d)",
			ib.ID, ib.Protocol, ib.StreamSettings.Network, ib.StreamSettings.Security, ib.Port, len(ib.Clients), wk.ID, ver)
		writeJSON(w, http.StatusCreated, map[string]any{
			"success":       true,
			"inbound":       ib,
			"configVersion": ver,
		})

	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"success": false, "error": "method not allowed"})
	}
}

func (s *MasterServer) handleInboundSubroutes(w http.ResponseWriter, r *http.Request) {
	rel := strings.TrimPrefix(r.URL.Path, "/api/v1/inbounds/")
	parts := strings.Split(strings.Trim(rel, "/"), "/")
	if len(parts) == 0 || parts[0] == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "missing inbound id"})
		return
	}
	inboundID := parts[0]

	// /api/v1/inbounds/{id}/reset-traffic
	if len(parts) == 2 && parts[1] == "reset-traffic" {
		s.handleResetInboundTraffic(w, r, inboundID)
		return
	}

	// /api/v1/inbounds/{id}/clients[/{clientId}[/reset-traffic]]
	if len(parts) >= 2 && parts[1] == "clients" {
		clientID := ""
		if len(parts) >= 3 {
			clientID = parts[2]
		}
		if len(parts) == 4 && parts[3] == "reset-traffic" {
			s.handleResetClientTraffic(w, r, inboundID, clientID)
			return
		}
		s.handleInboundClientOp(w, r, inboundID, clientID)
		return
	}

	switch r.Method {
	case http.MethodGet:
		s.mu.RLock()
		ib, exists := s.state.Inbounds[inboundID]
		if !exists {
			s.mu.RUnlock()
			writeJSON(w, http.StatusNotFound, map[string]any{"success": false, "error": "inbound not found"})
			return
		}
		cp := *ib
		cp.Clients = append([]protocol.ClientSpec(nil), ib.Clients...)
		s.hydrateShareLinksLocked(&cp)
		s.mu.RUnlock()
		writeJSON(w, http.StatusOK, map[string]any{"success": true, "inbound": cp})

	case http.MethodPut:
		var req protocol.UpsertInboundRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "invalid JSON body"})
			return
		}
		s.mu.Lock()
		existing, exists := s.state.Inbounds[inboundID]
		if !exists {
			s.mu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]any{"success": false, "error": "inbound not found"})
			return
		}
		if strings.TrimSpace(req.WorkerID) == "" {
			req.WorkerID = existing.WorkerID
		}
		wk, wkOk := s.state.Workers[req.WorkerID]
		if !wkOk {
			s.mu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]any{"success": false, "error": "worker not found"})
			return
		}
		oldWorkerID := existing.WorkerID
		updated, err := normalizeInboundSpec(req, existing, wk.Name)
		if err != nil {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": err.Error()})
			return
		}
		s.hydrateShareLinksLocked(updated)
		s.state.Inbounds[inboundID] = updated
		s.state.Versions[wk.ID]++
		ver := s.state.Versions[wk.ID]
		nowMs := time.Now().UnixMilli()
		s.activeSnapshot[wk.ID] = s.workerActiveSignatureLocked(wk.ID, nowMs)
		if oldWorkerID != wk.ID {
			s.state.Versions[oldWorkerID]++
			s.activeSnapshot[oldWorkerID] = s.workerActiveSignatureLocked(oldWorkerID, nowMs)
		}
		s.saveStateLocked()
		s.mu.Unlock()

		log.Printf("[master] updated inbound %s on worker %s (v%d)", inboundID, wk.ID, ver)
		writeJSON(w, http.StatusOK, map[string]any{
			"success":       true,
			"inbound":       updated,
			"configVersion": ver,
		})

	case http.MethodDelete:
		s.mu.Lock()
		ib, exists := s.state.Inbounds[inboundID]
		if !exists {
			s.mu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]any{"success": false, "error": "inbound not found"})
			return
		}
		deletedClients := append([]protocol.ClientSpec(nil), ib.Clients...)
		delete(s.state.Inbounds, inboundID)
		s.state.Versions[ib.WorkerID]++
		ver := s.state.Versions[ib.WorkerID]
		s.activeSnapshot[ib.WorkerID] = s.workerActiveSignatureLocked(ib.WorkerID, time.Now().UnixMilli())
		s.saveStateLocked()
		s.mu.Unlock()

		log.Printf("[master] deleted inbound %s from worker %s (v%d)", inboundID, ib.WorkerID, ver)
		writeJSON(w, http.StatusOK, map[string]any{
			"success":        true,
			"deletedId":      inboundID,
			"deletedClients": deletedClients,
			"configVersion":  ver,
		})

	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"success": false, "error": "method not allowed"})
	}
}

func (s *MasterServer) handleInboundClientOp(w http.ResponseWriter, r *http.Request, inboundID, clientID string) {
	s.mu.Lock()
	ib, exists := s.state.Inbounds[inboundID]
	if !exists {
		s.mu.Unlock()
		writeJSON(w, http.StatusNotFound, map[string]any{"success": false, "error": "inbound not found"})
		return
	}

	switch r.Method {
	case http.MethodPost:
		var req protocol.ClientSpec
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "invalid JSON body"})
			return
		}
		nc, err := normalizeClientSpec(req, ib.Protocol, ib.Method, ib.StreamSettings, fmt.Sprintf("%s-%d", ib.Remark, len(ib.Clients)+1))
		if err != nil {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": err.Error()})
			return
		}
		ib.Clients = append(ib.Clients, nc)
		ib.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
		s.hydrateShareLinksLocked(ib)
		s.state.Versions[ib.WorkerID]++
		ver := s.state.Versions[ib.WorkerID]
		s.activeSnapshot[ib.WorkerID] = s.workerActiveSignatureLocked(ib.WorkerID, time.Now().UnixMilli())
		s.saveStateLocked()
		s.mu.Unlock()

		writeJSON(w, http.StatusCreated, map[string]any{
			"success":       true,
			"inbound":       ib,
			"client":        ib.Clients[len(ib.Clients)-1],
			"configVersion": ver,
		})

	case http.MethodPut:
		if clientID == "" {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "missing client id"})
			return
		}
		var req protocol.ClientSpec
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "invalid JSON body"})
			return
		}
		foundIdx := -1
		for i := range ib.Clients {
			if ib.Clients[i].ID == clientID {
				foundIdx = i
				break
			}
		}
		if foundIdx == -1 {
			s.mu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]any{"success": false, "error": "client not found"})
			return
		}
		req.ID = clientID
		nc, err := normalizeClientSpec(req, ib.Protocol, ib.Method, ib.StreamSettings, ib.Clients[foundIdx].Email)
		if err != nil {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": err.Error()})
			return
		}
		nc.Up = ib.Clients[foundIdx].Up
		nc.Down = ib.Clients[foundIdx].Down
		ib.Clients[foundIdx] = nc
		ib.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
		s.hydrateShareLinksLocked(ib)
		s.state.Versions[ib.WorkerID]++
		ver := s.state.Versions[ib.WorkerID]
		s.activeSnapshot[ib.WorkerID] = s.workerActiveSignatureLocked(ib.WorkerID, time.Now().UnixMilli())
		s.saveStateLocked()
		s.mu.Unlock()

		writeJSON(w, http.StatusOK, map[string]any{
			"success":       true,
			"inbound":       ib,
			"client":        ib.Clients[foundIdx],
			"configVersion": ver,
		})

	case http.MethodDelete:
		if clientID == "" {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "missing client id"})
			return
		}
		foundIdx := -1
		for i := range ib.Clients {
			if ib.Clients[i].ID == clientID {
				foundIdx = i
				break
			}
		}
		if foundIdx == -1 {
			s.mu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]any{"success": false, "error": "client not found"})
			return
		}
		ib.Clients = append(ib.Clients[:foundIdx], ib.Clients[foundIdx+1:]...)
		ib.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
		s.hydrateShareLinksLocked(ib)
		s.state.Versions[ib.WorkerID]++
		ver := s.state.Versions[ib.WorkerID]
		s.activeSnapshot[ib.WorkerID] = s.workerActiveSignatureLocked(ib.WorkerID, time.Now().UnixMilli())
		s.saveStateLocked()
		s.mu.Unlock()

		writeJSON(w, http.StatusOK, map[string]any{
			"success":         true,
			"inbound":         ib,
			"deletedClientId": clientID,
			"configVersion":   ver,
		})

	default:
		s.mu.Unlock()
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"success": false, "error": "method not allowed"})
	}
}

func (s *MasterServer) handleResetInboundTraffic(w http.ResponseWriter, r *http.Request, inboundID string) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"success": false, "error": "method not allowed"})
		return
	}
	s.mu.Lock()
	ib, exists := s.state.Inbounds[inboundID]
	if !exists {
		s.mu.Unlock()
		writeJSON(w, http.StatusNotFound, map[string]any{"success": false, "error": "inbound not found"})
		return
	}
	ib.Up = 0
	ib.Down = 0
	for i := range ib.Clients {
		ib.Clients[i].Up = 0
		ib.Clients[i].Down = 0
	}
	ib.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	s.hydrateShareLinksLocked(ib)
	s.saveStateLocked()
	s.mu.Unlock()

	log.Printf("[master] reset traffic for inbound %s", inboundID)
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "inbound": ib})
}

func (s *MasterServer) handleResetClientTraffic(w http.ResponseWriter, r *http.Request, inboundID, clientID string) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"success": false, "error": "method not allowed"})
		return
	}
	var body struct {
		ReEnable bool `json:"reEnable"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)

	s.mu.Lock()
	ib, exists := s.state.Inbounds[inboundID]
	if !exists {
		s.mu.Unlock()
		writeJSON(w, http.StatusNotFound, map[string]any{"success": false, "error": "inbound not found"})
		return
	}
	foundIdx := -1
	for i := range ib.Clients {
		if ib.Clients[i].ID == clientID {
			foundIdx = i
			break
		}
	}
	if foundIdx == -1 {
		s.mu.Unlock()
		writeJSON(w, http.StatusNotFound, map[string]any{"success": false, "error": "client not found"})
		return
	}

	c := &ib.Clients[foundIdx]
	c.Up = 0
	c.Down = 0
	nowMs := time.Now().UnixMilli()
	bumped := false
	if body.ReEnable && !c.Enable && (c.ExpiryTime == 0 || c.ExpiryTime > nowMs) {
		c.Enable = true
		s.state.Versions[ib.WorkerID]++
		s.activeSnapshot[ib.WorkerID] = s.workerActiveSignatureLocked(ib.WorkerID, nowMs)
		bumped = true
	}
	ib.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	s.hydrateShareLinksLocked(ib)
	s.saveStateLocked()
	ver := s.state.Versions[ib.WorkerID]
	s.mu.Unlock()

	log.Printf("[master] reset traffic for client %s in inbound %s (reEnabled=%v)", c.Email, inboundID, bumped)
	writeJSON(w, http.StatusOK, map[string]any{
		"success":       true,
		"inbound":       ib,
		"client":        ib.Clients[foundIdx],
		"configVersion": ver,
	})
}

func (s *MasterServer) handleRealityKeyPair(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost && r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"success": false, "error": "method not allowed"})
		return
	}
	priv, pub, err := xraycfg.GenerateRealityKeyPair()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"success": false, "error": err.Error()})
		return
	}
	sid, _ := xraycfg.GenerateShortID()
	writeJSON(w, http.StatusOK, map[string]any{
		"success":    true,
		"privateKey": priv,
		"publicKey":  pub,
		"shortId":    sid,
	})
}

func (s *MasterServer) handleUUID(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"success": false, "error": "method not allowed"})
		return
	}
	uuid, err := xraycfg.GenerateUUIDv4()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"success": false, "error": err.Error()})
		return
	}
	sid, _ := xraycfg.GenerateShortID()
	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"uuid":    uuid,
		"shortId": sid,
	})
}

func (s *MasterServer) handleProbe(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"success": false, "error": "method not allowed"})
		return
	}
	var req protocol.ProbeRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "invalid JSON body"})
		return
	}
	if len(req.Targets) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "targets cannot be empty"})
		return
	}
	if len(req.Targets) > 100 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "max 100 targets per probe"})
		return
	}
	timeout := time.Duration(req.TimeoutMs) * time.Millisecond
	core := probe.DetectCore(s.probeCoreBin)
	results := probe.RunWithOptions(r.Context(), req.Targets, probe.Options{
		CoreBin:     s.probeCoreBin,
		Mode:        req.Mode,
		TestURL:     req.TestURL,
		DownloadURL: req.DownloadURL,
		Timeout:     timeout,
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"success":   true,
		"probeCore": core.Engine,
		"results":   results,
	})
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

func (s *MasterServer) handleWorkerSubroutes(w http.ResponseWriter, r *http.Request) {
	rel := strings.TrimPrefix(r.URL.Path, "/api/v1/workers/")
	parts := strings.Split(strings.Trim(rel, "/"), "/")
	if len(parts) < 2 || parts[0] == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "invalid worker subroute"})
		return
	}
	workerID := parts[0]
	resource := parts[1]
	itemID := ""
	if len(parts) >= 3 {
		itemID = parts[2]
	}

	switch resource {
	case "outbounds":
		s.handleWorkerOutbounds(w, r, workerID, itemID)
	case "routing":
		s.handleWorkerRouting(w, r, workerID, itemID)
	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"success": false, "error": "unknown worker resource"})
	}
}

func (s *MasterServer) handleWorkerOutbounds(w http.ResponseWriter, r *http.Request, workerID, outboundID string) {
	s.mu.Lock()
	if _, exists := s.state.Workers[workerID]; !exists {
		s.mu.Unlock()
		writeJSON(w, http.StatusNotFound, map[string]any{"success": false, "error": "worker not found"})
		return
	}
	list := s.ensureDefaultOutboundsLocked(workerID)

	switch r.Method {
	case http.MethodGet:
		cp := append([]protocol.OutboundSpec(nil), list...)
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"success": true, "outbounds": cp})

	case http.MethodPost:
		var req struct {
			Tag           string                   `json:"tag"`
			Remark        string                   `json:"remark"`
			Protocol      string                   `json:"protocol"`
			IsDefault     bool                     `json:"isDefault"`
			SourceURI     string                   `json:"sourceUri"`
			Settings      map[string]any           `json:"settings"`
			StreamSettings *protocol.StreamSettings `json:"streamSettings"`
			// WireGuard / WARP convenience fields
			SecretKey     string `json:"secretKey"`
			LocalAddress  string `json:"localAddress"`
			PeerPublicKey string `json:"peerPublicKey"`
			Endpoint      string `json:"endpoint"`
			Reserved      []int  `json:"reserved"`
			MTU           int    `json:"mtu"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "invalid JSON body"})
			return
		}

		var ob protocol.OutboundSpec
		if strings.TrimSpace(req.SourceURI) != "" {
			imported, err := xraycfg.ImportOutboundFromURI(req.SourceURI, req.Tag, req.Remark)
			if err != nil {
				s.mu.Unlock()
				writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": err.Error()})
				return
			}
			ob = *imported
			ob.IsDefault = req.IsDefault
		} else {
			proto := strings.ToLower(strings.TrimSpace(req.Protocol))
			if proto == "" {
				s.mu.Unlock()
				writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "protocol or sourceUri is required"})
				return
			}
			tag := strings.TrimSpace(req.Tag)
			if proto == "wireguard" && len(req.Settings) == 0 {
				ob = xraycfg.BuildWireGuardOutbound(tag, req.Remark, req.SecretKey, req.LocalAddress, req.PeerPublicKey, req.Endpoint, req.Reserved, req.MTU)
				ob.IsDefault = req.IsDefault
			} else {
				rawID, _ := xraycfg.GenerateUUIDv4()
				if tag == "" {
					tag = proto + "-" + rawID[:4]
				}
				ob = protocol.OutboundSpec{
					ID:             "ob-" + rawID[:8],
					Tag:            tag,
					Remark:         strings.TrimSpace(req.Remark),
					Protocol:       proto,
					IsDefault:      req.IsDefault,
					Settings:       req.Settings,
					StreamSettings: req.StreamSettings,
					CreatedAt:      time.Now().UTC().Format(time.RFC3339),
				}
			}
		}

		for _, existing := range list {
			if existing.Tag == ob.Tag {
				s.mu.Unlock()
				writeJSON(w, http.StatusConflict, map[string]any{"success": false, "error": fmt.Sprintf("outbound tag %q already exists", ob.Tag)})
				return
			}
		}

		if ob.IsDefault {
			for i := range list {
				list[i].IsDefault = false
			}
		}
		list = append(list, ob)
		s.state.Outbounds[workerID] = list
		s.state.Versions[workerID]++
		ver := s.state.Versions[workerID]
		s.saveStateLocked()
		s.mu.Unlock()

		log.Printf("[master] added outbound %s (%s) to worker %s (v%d)", ob.Tag, ob.Protocol, workerID, ver)
		writeJSON(w, http.StatusCreated, map[string]any{"success": true, "outbound": ob, "outbounds": list, "configVersion": ver})

	case http.MethodPut:
		if outboundID == "" {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "missing outbound id"})
			return
		}
		var req protocol.OutboundSpec
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "invalid JSON body"})
			return
		}
		idx := -1
		for i := range list {
			if list[i].ID == outboundID || list[i].Tag == outboundID {
				idx = i
				break
			}
		}
		if idx < 0 {
			s.mu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]any{"success": false, "error": "outbound not found"})
			return
		}
		if req.IsDefault {
			for i := range list {
				list[i].IsDefault = false
			}
			list[idx].IsDefault = true
		} else if req.Tag == "" && req.Remark == "" && req.Protocol == "" && req.Settings == nil {
			list[idx].IsDefault = req.IsDefault
		}
		if strings.TrimSpace(req.Tag) != "" {
			list[idx].Tag = strings.TrimSpace(req.Tag)
		}
		if strings.TrimSpace(req.Remark) != "" {
			list[idx].Remark = strings.TrimSpace(req.Remark)
		}
		if req.Settings != nil {
			list[idx].Settings = req.Settings
		}
		if req.StreamSettings != nil {
			list[idx].StreamSettings = req.StreamSettings
		}
		s.state.Outbounds[workerID] = list
		s.state.Versions[workerID]++
		ver := s.state.Versions[workerID]
		s.saveStateLocked()
		updated := list[idx]
		s.mu.Unlock()

		writeJSON(w, http.StatusOK, map[string]any{"success": true, "outbound": updated, "outbounds": list, "configVersion": ver})

	case http.MethodDelete:
		if outboundID == "" {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "missing outbound id"})
			return
		}
		idx := -1
		for i := range list {
			if list[i].ID == outboundID || list[i].Tag == outboundID {
				idx = i
				break
			}
		}
		if idx < 0 {
			s.mu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]any{"success": false, "error": "outbound not found"})
			return
		}
		if list[idx].Tag == "direct" || list[idx].Tag == "blocked" {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "cannot delete built-in direct/blocked outbound"})
			return
		}
		wasDefault := list[idx].IsDefault
		list = append(list[:idx], list[idx+1:]...)
		if wasDefault {
			for i := range list {
				if list[i].Tag == "direct" {
					list[i].IsDefault = true
					break
				}
			}
		}
		s.state.Outbounds[workerID] = list
		s.state.Versions[workerID]++
		ver := s.state.Versions[workerID]
		s.saveStateLocked()
		s.mu.Unlock()

		writeJSON(w, http.StatusOK, map[string]any{"success": true, "outbounds": list, "configVersion": ver})

	default:
		s.mu.Unlock()
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"success": false, "error": "method not allowed"})
	}
}

func (s *MasterServer) handleWorkerRouting(w http.ResponseWriter, r *http.Request, workerID, ruleID string) {
	s.mu.Lock()
	if _, exists := s.state.Workers[workerID]; !exists {
		s.mu.Unlock()
		writeJSON(w, http.StatusNotFound, map[string]any{"success": false, "error": "worker not found"})
		return
	}
	rules := s.state.Rules[workerID]

	switch r.Method {
	case http.MethodGet:
		cp := append([]protocol.RoutingRuleSpec(nil), rules...)
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"success": true, "rules": cp})

	case http.MethodPost:
		var req struct {
			Preset      string   `json:"preset"`
			Remark      string   `json:"remark"`
			Enabled     *bool    `json:"enabled"`
			InboundTag  []string `json:"inboundTag"`
			Domain      []string `json:"domain"`
			IP          []string `json:"ip"`
			Protocol    []string `json:"protocol"`
			OutboundTag string   `json:"outboundTag"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "invalid JSON body"})
			return
		}

		var toAdd []protocol.RoutingRuleSpec
		newID := func(prefix string) string {
			u, _ := xraycfg.GenerateUUIDv4()
			if len(u) >= 8 {
				return prefix + "-" + u[:8]
			}
			return prefix
		}

		switch strings.TrimSpace(req.Preset) {
		case "block-bt-ads":
			toAdd = append(toAdd,
				protocol.RoutingRuleSpec{
					ID: newID("rt"), Remark: "屏蔽 BT 下载", Enabled: true, Type: "field",
					Protocol: []string{"bittorrent"}, OutboundTag: "blocked",
				},
				protocol.RoutingRuleSpec{
					ID: newID("rt"), Remark: "屏蔽广告域名", Enabled: true, Type: "field",
					Domain: []string{"geosite:category-ads-all"}, OutboundTag: "blocked",
				},
			)
		case "inbound-chain":
			if len(req.InboundTag) == 0 || strings.TrimSpace(req.OutboundTag) == "" {
				s.mu.Unlock()
				writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "inboundTag and outboundTag are required for inbound-chain preset"})
				return
			}
			toAdd = append(toAdd, protocol.RoutingRuleSpec{
				ID: newID("rt"), Remark: fmt.Sprintf("入站 %s 走落地 %s", strings.Join(req.InboundTag, ","), req.OutboundTag),
				Enabled: true, Type: "field", InboundTag: req.InboundTag, OutboundTag: req.OutboundTag,
			})
		case "ai-streaming":
			outTag := strings.TrimSpace(req.OutboundTag)
			if outTag == "" {
				outTag = "direct"
			}
			toAdd = append(toAdd, protocol.RoutingRuleSpec{
				ID: newID("rt"), Remark: fmt.Sprintf("AI / 流媒体分流 -> %s", outTag),
				Enabled: true, Type: "field",
				Domain:      []string{"geosite:openai", "geosite:anthropic", "geosite:netflix", "geosite:disney", "geosite:youtube"},
				OutboundTag: outTag,
			})
		case "":
			if strings.TrimSpace(req.OutboundTag) == "" {
				s.mu.Unlock()
				writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "outboundTag is required"})
				return
			}
			enabled := true
			if req.Enabled != nil {
				enabled = *req.Enabled
			}
			toAdd = append(toAdd, protocol.RoutingRuleSpec{
				ID:          newID("rt"),
				Remark:      strings.TrimSpace(req.Remark),
				Enabled:     enabled,
				Type:        "field",
				InboundTag:  req.InboundTag,
				Domain:      req.Domain,
				IP:          req.IP,
				Protocol:    req.Protocol,
				OutboundTag: strings.TrimSpace(req.OutboundTag),
			})
		default:
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "unknown routing preset"})
			return
		}

		rules = append(rules, toAdd...)
		s.state.Rules[workerID] = rules
		s.state.Versions[workerID]++
		ver := s.state.Versions[workerID]
		s.saveStateLocked()
		s.mu.Unlock()

		log.Printf("[master] added %d routing rule(s) on worker %s (v%d)", len(toAdd), workerID, ver)
		writeJSON(w, http.StatusCreated, map[string]any{"success": true, "rules": rules, "configVersion": ver})

	case http.MethodPut:
		var req struct {
			Rules []protocol.RoutingRuleSpec `json:"rules"`
			Rule  *protocol.RoutingRuleSpec  `json:"rule"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "invalid JSON body"})
			return
		}
		if req.Rules != nil {
			rules = req.Rules
		} else if req.Rule != nil {
			targetID := ruleID
			if targetID == "" {
				targetID = req.Rule.ID
			}
			for i := range rules {
				if rules[i].ID == targetID {
					rules[i] = *req.Rule
					rules[i].ID = targetID
					break
				}
			}
		}
		s.state.Rules[workerID] = rules
		s.state.Versions[workerID]++
		ver := s.state.Versions[workerID]
		s.saveStateLocked()
		s.mu.Unlock()

		writeJSON(w, http.StatusOK, map[string]any{"success": true, "rules": rules, "configVersion": ver})

	case http.MethodDelete:
		if ruleID == "" {
			s.mu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "missing rule id"})
			return
		}
		idx := -1
		for i := range rules {
			if rules[i].ID == ruleID {
				idx = i
				break
			}
		}
		if idx < 0 {
			s.mu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]any{"success": false, "error": "rule not found"})
			return
		}
		rules = append(rules[:idx], rules[idx+1:]...)
		s.state.Rules[workerID] = rules
		s.state.Versions[workerID]++
		ver := s.state.Versions[workerID]
		s.saveStateLocked()
		s.mu.Unlock()

		writeJSON(w, http.StatusOK, map[string]any{"success": true, "rules": rules, "configVersion": ver})

	default:
		s.mu.Unlock()
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"success": false, "error": "method not allowed"})
	}
}

func (s *MasterServer) handleWorkerRegister(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"success": false, "error": "method not allowed"})
		return
	}
	var req protocol.WorkerRegisterRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "invalid JSON body"})
		return
	}
	if strings.TrimSpace(req.ID) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "worker id is required"})
		return
	}

	s.mu.Lock()
	wk := s.state.Workers[req.ID]
	if wk == nil {
		wk = &protocol.WorkerInfo{ID: req.ID}
		s.state.Workers[req.ID] = wk
	}
	wk.Name = req.Name
	if wk.Name == "" {
		wk.Name = req.ID
	}
	wk.Region = req.Region
	wk.PublicHost = req.PublicHost
	wk.OS = req.OS
	wk.Arch = req.Arch
	wk.Version = req.Version
	wk.XrayInstalled = req.XrayInstalled
	wk.XrayVersion = req.XrayVersion
	wk.DryRun = req.DryRun
	wk.Online = true
	wk.LastSeen = time.Now()
	if s.state.Versions[req.ID] == 0 {
		s.state.Versions[req.ID] = 1
	}
	ver := s.state.Versions[req.ID]
	s.activeSnapshot[req.ID] = s.workerActiveSignatureLocked(req.ID, time.Now().UnixMilli())
	s.saveStateLocked()
	s.mu.Unlock()

	log.Printf("[master] worker registered: id=%s name=%s host=%s xray=%v dryRun=%v", wk.ID, wk.Name, wk.PublicHost, wk.XrayInstalled, wk.DryRun)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "configVersion": ver})
}

func (s *MasterServer) handleWorkerHeartbeat(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"success": false, "error": "method not allowed"})
		return
	}
	var req protocol.WorkerHeartbeatRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"success": false, "error": "invalid JSON body"})
		return
	}

	s.mu.Lock()
	wk, exists := s.state.Workers[req.ID]
	if !exists {
		s.mu.Unlock()
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "worker not registered"})
		return
	}
	wk.LastSeen = time.Now()
	wk.Online = true
	wk.AppliedVersion = req.AppliedVersion
	wk.XrayInstalled = req.XrayInstalled
	wk.XrayRunning = req.XrayRunning
	wk.XrayVersion = req.XrayVersion
	wk.DryRun = req.DryRun
	wk.LastError = req.LastError

	// Accumulate traffic deltas and enforce per-client quota / expiry auto-disable
	nowMs := time.Now().UnixMilli()
	stateDirty := false
	if req.Traffic != nil {
		hasInboundMap := len(req.Traffic.Inbounds) > 0
		for _, ib := range s.state.Inbounds {
			if ib.WorkerID != req.ID {
				continue
			}
			if hasInboundMap {
				if ibDelta, ok := req.Traffic.Inbounds[ib.Tag]; ok && (ibDelta.Up > 0 || ibDelta.Down > 0) {
					ib.Up += ibDelta.Up
					ib.Down += ibDelta.Down
					stateDirty = true
				}
			}
			for i := range ib.Clients {
				c := &ib.Clients[i]
				if uDelta, ok := req.Traffic.Users[c.Email]; ok && (uDelta.Up > 0 || uDelta.Down > 0) {
					c.Up += uDelta.Up
					c.Down += uDelta.Down
					if !hasInboundMap {
						ib.Up += uDelta.Up
						ib.Down += uDelta.Down
					}
					stateDirty = true
				}
				quotaExceeded := c.TotalGB > 0 && (c.Up+c.Down) >= c.TotalGB
				expired := c.ExpiryTime > 0 && c.ExpiryTime <= nowMs
				if c.Enable && (quotaExceeded || expired) {
					c.Enable = false
					s.state.Versions[req.ID]++
					stateDirty = true
					log.Printf("[master] auto-disabled client %s on worker %s (quotaExceeded=%v expired=%v, used=%d/%d)",
						c.Email, req.ID, quotaExceeded, expired, c.Up+c.Down, c.TotalGB)
				}
			}
		}
		if stateDirty {
			s.activeSnapshot[req.ID] = s.workerActiveSignatureLocked(req.ID, nowMs)
			s.saveStateLocked()
		}
	}

	desiredVer := s.state.Versions[req.ID]
	needsUpdate := req.AppliedVersion < desiredVer
	var renderedConfig string
	if needsUpdate {
		inbounds := make([]protocol.InboundSpec, 0)
		for _, ib := range s.state.Inbounds {
			if ib.WorkerID == req.ID {
				inbounds = append(inbounds, *ib)
			}
		}
		outbounds := s.ensureDefaultOutboundsLocked(req.ID)
		cfg, err := xraycfg.RenderXrayConfig(inbounds, outbounds, s.state.Rules[req.ID])
		if err != nil {
			s.mu.Unlock()
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		renderedConfig = cfg
	}
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, protocol.WorkerHeartbeatResponse{
		OK:            true,
		ConfigVersion: desiredVer,
		NeedsUpdate:   needsUpdate,
		XrayConfig:    renderedConfig,
	})
}

func setCORS(w http.ResponseWriter) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
}

func extractBearer(r *http.Request) string {
	h := strings.TrimSpace(r.Header.Get("Authorization"))
	if strings.HasPrefix(strings.ToLower(h), "bearer ") {
		return strings.TrimSpace(h[7:])
	}
	return ""
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func envOrDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func main() {
	listen := flag.String("listen", envOrDefault("MISUB_MASTER_LISTEN", "127.0.0.1:18080"), "HTTP listen address")
	adminToken := flag.String("token", envOrDefault("MISUB_MASTER_TOKEN", "dev-master-token"), "Bearer token for MiSub Panel")
	workerToken := flag.String("worker-token", envOrDefault("MISUB_WORKER_TOKEN", ""), "Bearer token for Worker Agents (defaults to --token)")
	coreBin := flag.String("core-bin", envOrDefault("MISUB_PROBE_CORE_BIN", ""), "Optional path to sing-box or mihomo binary for real multi-protocol probing")
	dataDir := flag.String("data-dir", envOrDefault("MISUB_MASTER_DATA", "./data/master"), "Directory for persisted master state")
	flag.Parse()

	wToken := strings.TrimSpace(*workerToken)
	if wToken == "" {
		wToken = *adminToken
	}

	srv, err := NewMasterServer(*adminToken, wToken, *coreBin, *dataDir)
	if err != nil {
		log.Fatalf("[master] init failed: %v", err)
	}
	srv.StartExpiryWatcher()

	mux := http.NewServeMux()
	// Panel-facing routes
	mux.HandleFunc("/api/v1/health", srv.authMiddleware(srv.adminToken, srv.handleHealth))
	mux.HandleFunc("/api/v1/workers", srv.authMiddleware(srv.adminToken, srv.handleWorkers))
	mux.HandleFunc("/api/v1/workers/", srv.authMiddleware(srv.adminToken, srv.handleWorkerSubroutes))
	mux.HandleFunc("/api/v1/inbounds", srv.authMiddleware(srv.adminToken, srv.handleInbounds))
	mux.HandleFunc("/api/v1/inbounds/", srv.authMiddleware(srv.adminToken, srv.handleInboundSubroutes))
	mux.HandleFunc("/api/v1/xray/reality-keypair", srv.authMiddleware(srv.adminToken, srv.handleRealityKeyPair))
	mux.HandleFunc("/api/v1/xray/uuid", srv.authMiddleware(srv.adminToken, srv.handleUUID))
	mux.HandleFunc("/api/v1/probe", srv.authMiddleware(srv.adminToken, srv.handleProbe))

	// Worker-facing routes (workers connect outbound to master)
	mux.HandleFunc("/api/v1/worker/register", srv.authMiddleware(srv.workerToken, srv.handleWorkerRegister))
	mux.HandleFunc("/api/v1/worker/heartbeat", srv.authMiddleware(srv.workerToken, srv.handleWorkerHeartbeat))

	log.Printf("[master] MiSub Master Agent %s listening on http://%s (dataDir=%s)", masterVersion, *listen, *dataDir)
	if err := http.ListenAndServe(*listen, mux); err != nil {
		log.Fatalf("[master] server exited: %v", err)
	}
}
