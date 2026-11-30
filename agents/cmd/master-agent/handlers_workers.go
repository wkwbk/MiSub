package main

import (
	"fmt"
	"log"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/misub/agents/internal/certmgr"
	"github.com/misub/agents/internal/probe"
	"github.com/misub/agents/internal/protocol"
	"github.com/misub/agents/internal/singboxcfg"
	"github.com/misub/agents/internal/xraycfg"
)

func (s *MasterServer) handleHealth(w http.ResponseWriter, _ *http.Request) {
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
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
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

func (s *MasterServer) handleWorkerDelete(w http.ResponseWriter, _ *http.Request, workerID string) {
	s.mu.Lock()
	wk, exists := s.state.Workers[workerID]
	if !exists {
		s.mu.Unlock()
		writeError(w, http.StatusNotFound, "worker not found")
		return
	}

	deletedInboundIDs := make([]string, 0)
	for id, ib := range s.state.Inbounds {
		if ib.WorkerID == workerID {
			deletedInboundIDs = append(deletedInboundIDs, id)
			delete(s.state.Inbounds, id)
			continue
		}
		if ib.RelayTargetWorkerID == workerID {
			ib.RelayTargetWorkerID = ""
			ib.RelayLandingInboundID = ""
			s.removeRelayRuleLocked(ib.WorkerID, ib.ID)
			s.state.Versions[ib.WorkerID]++
		}
	}
	sort.Strings(deletedInboundIDs)

	delete(s.state.Workers, workerID)
	delete(s.state.Outbounds, workerID)
	delete(s.state.Rules, workerID)
	delete(s.state.Versions, workerID)
	delete(s.activeSnapshot, workerID)
	delete(s.workerLogs, workerID)
	delete(s.pendingCommands, workerID)

	s.saveStateLocked()
	workerName := wk.Name
	s.mu.Unlock()

	log.Printf("[master] deleted worker %s (%s) and %d inbound(s)", workerID, workerName, len(deletedInboundIDs))
	writeJSON(w, http.StatusOK, map[string]any{
		"success":              true,
		"workerId":             workerID,
		"workerName":           workerName,
		"deletedInboundIds":    deletedInboundIDs,
		"deletedInboundsCount": len(deletedInboundIDs),
	})
}

func (s *MasterServer) handleWorkerSubroutes(w http.ResponseWriter, r *http.Request) {
	rel := strings.TrimPrefix(r.URL.Path, "/api/v1/workers/")
	parts := strings.Split(strings.Trim(rel, "/"), "/")
	if len(parts) == 1 && parts[0] != "" {
		if r.Method == http.MethodDelete {
			s.handleWorkerDelete(w, r, parts[0])
			return
		}
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	if len(parts) < 2 || parts[0] == "" {
		writeError(w, http.StatusBadRequest, "invalid worker subroute")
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
	case "command":
		s.handleWorkerCommand(w, r, workerID)
	case "logs":
		s.handleWorkerLogs(w, r, workerID)
	case "config-preview":
		s.handleWorkerConfigPreview(w, r, workerID)
	case "certs":
		if itemID == "issue" {
			s.handleWorkerCertIssue(w, r, workerID)
			return
		}
		writeError(w, http.StatusNotFound, "unknown certs action")
	default:
		writeError(w, http.StatusNotFound, "unknown worker resource")
	}
}

func (s *MasterServer) enqueueWorkerCommand(w http.ResponseWriter, workerID string, cmd protocol.WorkerCommand) {
	s.mu.Lock()
	if _, exists := s.state.Workers[workerID]; !exists {
		s.mu.Unlock()
		writeError(w, http.StatusNotFound, "worker not found")
		return
	}
	s.pendingCommands[workerID] = append(s.pendingCommands[workerID], cmd)
	queuedCount := len(s.pendingCommands[workerID])
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, map[string]any{
		"success":     true,
		"command":     cmd,
		"queuedCount": queuedCount,
	})
}

func (s *MasterServer) handleWorkerCertIssue(w http.ResponseWriter, r *http.Request, workerID string) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req struct {
		Domain string `json:"domain"`
		Email  string `json:"email,omitempty"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	domain := strings.ToLower(strings.TrimSpace(req.Domain))
	if err := certmgr.ValidateDomain(domain); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	log.Printf("[master] queued issue_cert (%s) for worker %s", domain, workerID)
	s.enqueueWorkerCommand(w, workerID, protocol.WorkerCommand{
		ID:        fmt.Sprintf("cmd-%d", time.Now().UnixNano()),
		Action:    "issue_cert",
		Domain:    domain,
		Email:     strings.TrimSpace(req.Email),
		CreatedAt: time.Now().UTC(),
	})
}

func (s *MasterServer) handleWorkerCommand(w http.ResponseWriter, r *http.Request, workerID string) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req struct {
		Action      string `json:"action"`
		ProxyPrefix string `json:"proxyPrefix,omitempty"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	action := strings.TrimSpace(req.Action)
	switch action {
	case "restart_xray", "upgrade_xray", "restart_singbox", "upgrade_singbox":
	default:
		writeError(w, http.StatusBadRequest, "unsupported command action")
		return
	}

	s.enqueueWorkerCommand(w, workerID, protocol.WorkerCommand{
		ID:          fmt.Sprintf("cmd-%d", time.Now().UnixNano()),
		Action:      action,
		ProxyPrefix: strings.TrimSpace(req.ProxyPrefix),
		CreatedAt:   time.Now().UTC(),
	})
}

func (s *MasterServer) handleWorkerLogs(w http.ResponseWriter, r *http.Request, workerID string) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	s.mu.RLock()
	wk, exists := s.state.Workers[workerID]
	if !exists {
		s.mu.RUnlock()
		writeError(w, http.StatusNotFound, "worker not found")
		return
	}
	rawLines := s.workerLogs[workerID]
	lines := make([]string, len(rawLines))
	copy(lines, rawLines)
	lastSeen := wk.LastSeen
	xrayRunning := wk.XrayRunning
	xrayVersion := wk.XrayVersion
	singboxRunning := wk.SingboxRunning
	singboxVersion := wk.SingboxVersion
	lastError := wk.LastError
	lastCmd := wk.LastCommandResult
	s.mu.RUnlock()

	writeJSON(w, http.StatusOK, map[string]any{
		"success":           true,
		"workerId":          workerID,
		"lines":             lines,
		"lastSeen":          lastSeen,
		"xrayRunning":       xrayRunning,
		"xrayVersion":       xrayVersion,
		"singboxRunning":    singboxRunning,
		"singboxVersion":    singboxVersion,
		"lastError":         lastError,
		"lastCommandResult": lastCmd,
	})
}

func (s *MasterServer) handleWorkerConfigPreview(w http.ResponseWriter, r *http.Request, workerID string) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	s.mu.Lock()
	wk, exists := s.state.Workers[workerID]
	if !exists {
		s.mu.Unlock()
		writeError(w, http.StatusNotFound, "worker not found")
		return
	}
	inbounds := make([]protocol.InboundSpec, 0)
	for _, ib := range s.state.Inbounds {
		if ib.WorkerID == workerID {
			cp := *ib
			cp.Clients = append([]protocol.ClientSpec(nil), ib.Clients...)
			inbounds = append(inbounds, cp)
		}
	}
	sort.Slice(inbounds, func(i, j int) bool { return inbounds[i].Port < inbounds[j].Port })
	outbounds := s.ensureDefaultOutboundsLocked(workerID)
	rules := append([]protocol.RoutingRuleSpec(nil), s.state.Rules[workerID]...)
	ver := s.state.Versions[workerID]
	workerName := wk.Name
	s.mu.Unlock()

	xrayCfg, err := xraycfg.RenderXrayConfig(inbounds, outbounds, rules)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	sbCfg, err := singboxcfg.RenderSingboxConfig(inbounds)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":       true,
		"workerId":      workerID,
		"workerName":    workerName,
		"configVersion": ver,
		"xrayConfig":    xrayCfg,
		"singboxConfig": sbCfg,
	})
}

func (s *MasterServer) handleWorkerOutbounds(w http.ResponseWriter, r *http.Request, workerID, outboundID string) {
	s.mu.Lock()
	if _, exists := s.state.Workers[workerID]; !exists {
		s.mu.Unlock()
		writeError(w, http.StatusNotFound, "worker not found")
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
			Tag            string                   `json:"tag"`
			Remark         string                   `json:"remark"`
			Protocol       string                   `json:"protocol"`
			IsDefault      bool                     `json:"isDefault"`
			SourceURI      string                   `json:"sourceUri"`
			Settings       map[string]any           `json:"settings"`
			StreamSettings *protocol.StreamSettings `json:"streamSettings"`
			SecretKey      string                   `json:"secretKey"`
			LocalAddress   string                   `json:"localAddress"`
			PeerPublicKey  string                   `json:"peerPublicKey"`
			Endpoint       string                   `json:"endpoint"`
			Reserved       []int                    `json:"reserved"`
			MTU            int                      `json:"mtu"`
		}
		if !decodeJSONLocked(w, r, &req, &s.mu) {
			return
		}

		var ob protocol.OutboundSpec
		if strings.TrimSpace(req.SourceURI) != "" {
			imported, err := xraycfg.ImportOutboundFromURI(req.SourceURI, req.Tag, req.Remark)
			if err != nil {
				s.mu.Unlock()
				writeError(w, http.StatusBadRequest, err.Error())
				return
			}
			ob = *imported
			ob.IsDefault = req.IsDefault
		} else {
			proto := strings.ToLower(strings.TrimSpace(req.Protocol))
			if proto == "" {
				s.mu.Unlock()
				writeError(w, http.StatusBadRequest, "protocol or sourceUri is required")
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
				writeError(w, http.StatusConflict, fmt.Sprintf("outbound tag %q already exists", ob.Tag))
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
			writeError(w, http.StatusBadRequest, "missing outbound id")
			return
		}
		var req protocol.OutboundSpec
		if !decodeJSONLocked(w, r, &req, &s.mu) {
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
			writeError(w, http.StatusNotFound, "outbound not found")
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
			writeError(w, http.StatusBadRequest, "missing outbound id")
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
			writeError(w, http.StatusNotFound, "outbound not found")
			return
		}
		if list[idx].Tag == "direct" || list[idx].Tag == "blocked" {
			s.mu.Unlock()
			writeError(w, http.StatusBadRequest, "cannot delete built-in direct/blocked outbound")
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
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *MasterServer) handleWorkerRouting(w http.ResponseWriter, r *http.Request, workerID, ruleID string) {
	s.mu.Lock()
	if _, exists := s.state.Workers[workerID]; !exists {
		s.mu.Unlock()
		writeError(w, http.StatusNotFound, "worker not found")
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
		if !decodeJSONLocked(w, r, &req, &s.mu) {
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
				writeError(w, http.StatusBadRequest, "inboundTag and outboundTag are required for inbound-chain preset")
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
				writeError(w, http.StatusBadRequest, "outboundTag is required")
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
			writeError(w, http.StatusBadRequest, "unknown routing preset")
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
		if !decodeJSONLocked(w, r, &req, &s.mu) {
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
			writeError(w, http.StatusBadRequest, "missing rule id")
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
			writeError(w, http.StatusNotFound, "rule not found")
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
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *MasterServer) handleWorkerRegister(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req protocol.WorkerRegisterRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if strings.TrimSpace(req.ID) == "" {
		writeError(w, http.StatusBadRequest, "worker id is required")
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
	wk.SingboxInstalled = req.SingboxInstalled
	wk.SingboxVersion = req.SingboxVersion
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
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req protocol.WorkerHeartbeatRequest
	if !decodeJSON(w, r, &req) {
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
	wk.SingboxInstalled = req.SingboxInstalled
	wk.SingboxRunning = req.SingboxRunning
	wk.SingboxVersion = req.SingboxVersion
	wk.DryRun = req.DryRun
	wk.LastError = req.LastError
	if req.Metrics != nil {
		mc := *req.Metrics
		wk.Metrics = &mc
	}
	if len(req.RecentLogs) > 0 {
		start := 0
		if len(req.RecentLogs) > 50 {
			start = len(req.RecentLogs) - 50
		}
		lines := make([]string, len(req.RecentLogs[start:]))
		copy(lines, req.RecentLogs[start:])
		s.workerLogs[req.ID] = lines
	}
	if len(req.CommandResults) > 0 {
		last := req.CommandResults[len(req.CommandResults)-1]
		wk.LastCommandResult = &last
		for _, res := range req.CommandResults {
			log.Printf("[master] worker %s command %s (%s): ok=%v msg=%s", req.ID, res.Action, res.ID, res.OK, res.Message)
		}
	}
	if req.Certs != nil {
		wk.Certs = append([]protocol.CertInfo(nil), req.Certs...)
	}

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
	var renderedSingboxConfig string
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

		sbCfg, err := singboxcfg.RenderSingboxConfig(inbounds)
		if err != nil {
			s.mu.Unlock()
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		renderedSingboxConfig = sbCfg
	}
	cmds := s.pendingCommands[req.ID]
	if len(cmds) > 0 {
		delete(s.pendingCommands, req.ID)
	}
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, protocol.WorkerHeartbeatResponse{
		OK:            true,
		ConfigVersion: desiredVer,
		NeedsUpdate:   needsUpdate,
		XrayConfig:    renderedConfig,
		SingboxConfig: renderedSingboxConfig,
		Commands:      cmds,
	})
}
