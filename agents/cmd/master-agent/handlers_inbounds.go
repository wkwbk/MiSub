package main

import (
	"fmt"
	"log"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/misub/agents/internal/probe"
	"github.com/misub/agents/internal/protocol"
	"github.com/misub/agents/internal/xraycfg"
)

func (s *MasterServer) validateRelayTargetLocked(entryWorkerID, rawTarget string) (string, int, string) {
	targetID := strings.TrimSpace(rawTarget)
	if targetID == "" {
		return "", 0, ""
	}
	if targetID == entryWorkerID {
		return "", http.StatusBadRequest, "relayTargetWorkerId cannot match entry workerId"
	}
	if _, ok := s.state.Workers[targetID]; !ok {
		return "", http.StatusNotFound, "relay target worker not found"
	}

	// Detect direct or transitive relay cycles (e.g. A -> B -> A or A -> B -> C -> A).
	adj := make(map[string]map[string]struct{})
	for _, ib := range s.state.Inbounds {
		if ib == nil || strings.TrimSpace(ib.RelayTargetWorkerID) == "" {
			continue
		}
		if adj[ib.WorkerID] == nil {
			adj[ib.WorkerID] = make(map[string]struct{})
		}
		adj[ib.WorkerID][ib.RelayTargetWorkerID] = struct{}{}
	}

	visited := map[string]bool{targetID: true}
	queue := []string{targetID}
	for len(queue) > 0 {
		curr := queue[0]
		queue = queue[1:]
		for next := range adj[curr] {
			if next == entryWorkerID {
				return "", http.StatusBadRequest, fmt.Sprintf("检测到跨机中转环路：目标主机 %s 已直接或间接中转至 %s", targetID, entryWorkerID)
			}
			if !visited[next] {
				visited[next] = true
				queue = append(queue, next)
			}
		}
	}

	return targetID, 0, ""
}

func (s *MasterServer) findRelayDependentsLocked(ib *protocol.InboundSpec) []string {
	if ib == nil {
		return nil
	}
	var deps []string
	for _, other := range s.state.Inbounds {
		if other == nil || other.ID == ib.ID {
			continue
		}
		if other.RelayTargetWorkerID != ib.WorkerID {
			continue
		}
		if other.RelayLandingInboundID == ib.ID ||
			(other.RelayLandingInboundID == "" && strings.HasPrefix(ib.Tag, "relay-in-")) {
			label := strings.TrimSpace(other.Remark)
			if label == "" {
				label = other.ID
			}
			deps = append(deps, label)
		}
	}
	sort.Strings(deps)
	return deps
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
		if !decodeJSON(w, r, &req) {
			return
		}
		if strings.TrimSpace(req.WorkerID) == "" {
			writeError(w, http.StatusBadRequest, "workerId is required")
			return
		}

		s.mu.Lock()
		wk, exists := s.state.Workers[req.WorkerID]
		if !exists {
			s.mu.Unlock()
			writeError(w, http.StatusNotFound, "worker not found")
			return
		}

		ib, err := normalizeInboundSpec(req, nil, wk.Name)
		if err != nil {
			s.mu.Unlock()
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		targetRelayID, statusCode, errMsg := s.validateRelayTargetLocked(wk.ID, req.RelayTargetWorkerID)
		if errMsg != "" {
			s.mu.Unlock()
			writeError(w, statusCode, errMsg)
			return
		}

		s.hydrateShareLinksLocked(ib)
		s.state.Inbounds[ib.ID] = ib
		relayInfo, err := s.reconcileInboundRelayLocked(ib, "", targetRelayID)
		if err != nil {
			delete(s.state.Inbounds, ib.ID)
			s.mu.Unlock()
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		s.state.Versions[wk.ID]++
		ver := s.state.Versions[wk.ID]
		s.activeSnapshot[wk.ID] = s.workerActiveSignatureLocked(wk.ID, time.Now().UnixMilli())
		s.saveStateLocked()
		s.mu.Unlock()

		log.Printf("[master] created inbound %s (%s/%s/%s :%d, clients=%d, relay=%q) on worker %s (v%d)",
			ib.ID, ib.Protocol, ib.StreamSettings.Network, ib.StreamSettings.Security, ib.Port, len(ib.Clients), ib.RelayTargetWorkerID, wk.ID, ver)
		respPayload := map[string]any{
			"success":       true,
			"inbound":       ib,
			"configVersion": ver,
		}
		if relayInfo != nil {
			respPayload["relay"] = relayInfo
		}
		writeJSON(w, http.StatusCreated, respPayload)

	default:
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *MasterServer) handleInboundSubroutes(w http.ResponseWriter, r *http.Request) {
	rel := strings.TrimPrefix(r.URL.Path, "/api/v1/inbounds/")
	parts := strings.Split(strings.Trim(rel, "/"), "/")
	if len(parts) == 0 || parts[0] == "" {
		writeError(w, http.StatusBadRequest, "missing inbound id")
		return
	}
	inboundID := parts[0]

	if len(parts) == 2 && parts[1] == "reset-traffic" {
		s.handleResetInboundTraffic(w, r, inboundID)
		return
	}
	if len(parts) == 2 && parts[1] == "toggle" {
		s.handleToggleInbound(w, r, inboundID)
		return
	}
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
			writeError(w, http.StatusNotFound, "inbound not found")
			return
		}
		cp := *ib
		cp.Clients = append([]protocol.ClientSpec(nil), ib.Clients...)
		s.hydrateShareLinksLocked(&cp)
		s.mu.RUnlock()
		writeJSON(w, http.StatusOK, map[string]any{"success": true, "inbound": cp})

	case http.MethodPut:
		var req protocol.UpsertInboundRequest
		if !decodeJSON(w, r, &req) {
			return
		}
		s.mu.Lock()
		existing, exists := s.state.Inbounds[inboundID]
		if !exists {
			s.mu.Unlock()
			writeError(w, http.StatusNotFound, "inbound not found")
			return
		}
		if strings.TrimSpace(req.WorkerID) == "" {
			req.WorkerID = existing.WorkerID
		}
		wk, wkOk := s.state.Workers[req.WorkerID]
		if !wkOk {
			s.mu.Unlock()
			writeError(w, http.StatusNotFound, "worker not found")
			return
		}
		oldWorkerID := existing.WorkerID
		targetRelayID, statusCode, errMsg := s.validateRelayTargetLocked(wk.ID, req.RelayTargetWorkerID)
		if errMsg != "" {
			s.mu.Unlock()
			writeError(w, statusCode, errMsg)
			return
		}
		updated, err := normalizeInboundSpec(req, existing, wk.Name)
		if err != nil {
			s.mu.Unlock()
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		s.hydrateShareLinksLocked(updated)
		relayInfo, err := s.reconcileInboundRelayLocked(updated, oldWorkerID, targetRelayID)
		if err != nil {
			s.mu.Unlock()
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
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

		log.Printf("[master] updated inbound %s on worker %s (v%d, relay=%q)", inboundID, wk.ID, ver, updated.RelayTargetWorkerID)
		respPayload := map[string]any{
			"success":       true,
			"inbound":       updated,
			"configVersion": ver,
		}
		if relayInfo != nil {
			respPayload["relay"] = relayInfo
		}
		writeJSON(w, http.StatusOK, respPayload)

	case http.MethodDelete:
		s.mu.Lock()
		ib, exists := s.state.Inbounds[inboundID]
		if !exists {
			s.mu.Unlock()
			writeError(w, http.StatusNotFound, "inbound not found")
			return
		}
		if deps := s.findRelayDependentsLocked(ib); len(deps) > 0 {
			s.mu.Unlock()
			writeError(w, http.StatusConflict, fmt.Sprintf("该入站正被跨机中转入口 [%s] 作为落地节点引用，请先解除对应中转后再删除", strings.Join(deps, ", ")))
			return
		}
		deletedClients := append([]protocol.ClientSpec(nil), ib.Clients...)
		delete(s.state.Inbounds, inboundID)
		s.removeRelayRuleLocked(ib.WorkerID, inboundID)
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
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *MasterServer) handleInboundClientOp(w http.ResponseWriter, r *http.Request, inboundID, clientID string) {
	s.mu.Lock()
	ib, exists := s.state.Inbounds[inboundID]
	if !exists {
		s.mu.Unlock()
		writeError(w, http.StatusNotFound, "inbound not found")
		return
	}

	switch r.Method {
	case http.MethodPost:
		var req protocol.ClientSpec
		if !decodeJSONLocked(w, r, &req, &s.mu) {
			return
		}
		nc, err := normalizeClientSpec(req, ib.Protocol, ib.Method, ib.StreamSettings, fmt.Sprintf("%s-%d", ib.Remark, len(ib.Clients)+1))
		if err != nil {
			s.mu.Unlock()
			writeError(w, http.StatusBadRequest, err.Error())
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
			writeError(w, http.StatusBadRequest, "missing client id")
			return
		}
		var req protocol.ClientSpec
		if !decodeJSONLocked(w, r, &req, &s.mu) {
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
			writeError(w, http.StatusNotFound, "client not found")
			return
		}
		req.ID = clientID
		nc, err := normalizeClientSpec(req, ib.Protocol, ib.Method, ib.StreamSettings, ib.Clients[foundIdx].Email)
		if err != nil {
			s.mu.Unlock()
			writeError(w, http.StatusBadRequest, err.Error())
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
			writeError(w, http.StatusBadRequest, "missing client id")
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
			writeError(w, http.StatusNotFound, "client not found")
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
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *MasterServer) handleResetInboundTraffic(w http.ResponseWriter, r *http.Request, inboundID string) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	s.mu.Lock()
	ib, exists := s.state.Inbounds[inboundID]
	if !exists {
		s.mu.Unlock()
		writeError(w, http.StatusNotFound, "inbound not found")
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
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		ReEnable bool `json:"reEnable"`
	}
	_ = decodeOptionalJSON(r, &body)

	s.mu.Lock()
	ib, exists := s.state.Inbounds[inboundID]
	if !exists {
		s.mu.Unlock()
		writeError(w, http.StatusNotFound, "inbound not found")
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
		writeError(w, http.StatusNotFound, "client not found")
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
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	priv, pub, err := xraycfg.GenerateRealityKeyPair()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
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
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	uuid, err := xraycfg.GenerateUUIDv4()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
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
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req protocol.ProbeRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if len(req.Targets) == 0 {
		writeError(w, http.StatusBadRequest, "targets cannot be empty")
		return
	}
	if len(req.Targets) > 100 {
		writeError(w, http.StatusBadRequest, "max 100 targets per probe")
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

func (s *MasterServer) handleToggleInbound(w http.ResponseWriter, r *http.Request, inboundID string) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req struct {
		Enabled *bool `json:"enabled"`
	}
	_ = decodeOptionalJSON(r, &req)

	s.mu.Lock()
	ib, exists := s.state.Inbounds[inboundID]
	if !exists {
		s.mu.Unlock()
		writeError(w, http.StatusNotFound, "inbound not found")
		return
	}
	if req.Enabled != nil {
		ib.Enabled = *req.Enabled
	} else {
		ib.Enabled = !ib.Enabled
	}
	ib.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	s.hydrateShareLinksLocked(ib)
	s.state.Versions[ib.WorkerID]++
	ver := s.state.Versions[ib.WorkerID]
	s.activeSnapshot[ib.WorkerID] = s.workerActiveSignatureLocked(ib.WorkerID, time.Now().UnixMilli())
	s.saveStateLocked()

	cp := *ib
	cp.Clients = append([]protocol.ClientSpec(nil), ib.Clients...)
	s.mu.Unlock()

	log.Printf("[master] toggled inbound %s enabled=%v on worker %s (v%d)", inboundID, cp.Enabled, cp.WorkerID, ver)
	writeJSON(w, http.StatusOK, map[string]any{
		"success":       true,
		"inbound":       cp,
		"configVersion": ver,
	})
}
