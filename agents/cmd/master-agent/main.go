package main

import (
	"crypto/subtle"
	"encoding/json"
	"flag"
	"log"
	"net/http"
	"os"
	"strings"
	"sync"

	"github.com/misub/agents/internal/certmgr"
)

var masterVersion = "0.3.0-beta.7"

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
				writeError(w, http.StatusUnauthorized, "unauthorized")
				return
			}
		}
		next(w, r)
	}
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

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]any{"success": false, "error": msg})
}

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	if err := json.NewDecoder(r.Body).Decode(dst); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return false
	}
	return true
}

func decodeJSONLocked(w http.ResponseWriter, r *http.Request, dst any, mu *sync.RWMutex) bool {
	if err := json.NewDecoder(r.Body).Decode(dst); err != nil {
		mu.Unlock()
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return false
	}
	return true
}

func decodeOptionalJSON(r *http.Request, dst any) error {
	return json.NewDecoder(r.Body).Decode(dst)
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
	probeCoreBin := flag.String("core-bin", envOrDefault("MISUB_PROBE_CORE_BIN", ""), "Optional path to sing-box or mihomo binary for real multi-protocol probing")
	dataDir := flag.String("data-dir", envOrDefault("MISUB_MASTER_DATA", "./data/master"), "Directory for persisted master state")
	certsDir := flag.String("certs-dir", envOrDefault("MISUB_MASTER_CERTS_DIR", "./certs"), "Directory for centrally managed ACME DNS-01 certificates")
	repoSlug := flag.String("repo", envOrDefault("MISUB_REPO", "wkwbk/MiSub"), "GitHub owner/repo allowed in Master proxy relay")
	flag.Parse()

	wToken := strings.TrimSpace(*workerToken)
	if wToken == "" {
		wToken = *adminToken
	}

	srv, err := NewMasterServer(*adminToken, wToken, *probeCoreBin, *dataDir)
	if err != nil {
		log.Fatalf("[master] init failed: %v", err)
	}
	if strings.TrimSpace(*repoSlug) != "" {
		srv.repoSlug = strings.TrimSpace(*repoSlug)
	}
	if strings.TrimSpace(*certsDir) != "" {
		srv.certMgr = certmgr.NewManager(*certsDir, "")
	}
	srv.StartExpiryWatcher()
	srv.StartCertRenewalWatcher()

	mux := http.NewServeMux()
	// Panel-facing routes
	mux.HandleFunc("/api/v1/health", srv.authMiddleware(srv.adminToken, srv.handleHealth))
	mux.HandleFunc("/api/v1/workers", srv.authMiddleware(srv.adminToken, srv.handleWorkers))
	mux.HandleFunc("/api/v1/workers/", srv.authMiddleware(srv.adminToken, srv.handleWorkerSubroutes))
	mux.HandleFunc("/api/v1/inbounds", srv.authMiddleware(srv.adminToken, srv.handleInbounds))
	mux.HandleFunc("/api/v1/inbounds/", srv.authMiddleware(srv.adminToken, srv.handleInboundSubroutes))
	mux.HandleFunc("/api/v1/users", srv.authMiddleware(srv.adminToken, srv.handleUsers))
	mux.HandleFunc("/api/v1/users/", srv.authMiddleware(srv.adminToken, srv.handleUserSubroutes))
	mux.HandleFunc("/api/v1/hosts", srv.authMiddleware(srv.adminToken, srv.handleHosts))
	mux.HandleFunc("/api/v1/hosts/", srv.authMiddleware(srv.adminToken, srv.handleHostSubroutes))
	mux.HandleFunc("/api/v1/outbounds", srv.authMiddleware(srv.adminToken, srv.handleGlobalOutbounds))
	mux.HandleFunc("/api/v1/outbounds/", srv.authMiddleware(srv.adminToken, srv.handleGlobalOutboundSubroutes))
	mux.HandleFunc("/api/v1/routing-profiles", srv.authMiddleware(srv.adminToken, srv.handleRoutingProfiles))
	mux.HandleFunc("/api/v1/routing-profiles/", srv.authMiddleware(srv.adminToken, srv.handleRoutingProfileSubroutes))
	mux.HandleFunc("/api/v1/balancers", srv.authMiddleware(srv.adminToken, srv.handleBalancers))
	mux.HandleFunc("/api/v1/balancers/", srv.authMiddleware(srv.adminToken, srv.handleBalancerSubroutes))
	mux.HandleFunc("/api/v1/observatory", srv.authMiddleware(srv.adminToken, srv.handleObservatory))
	mux.HandleFunc("/api/v1/routing/test", srv.authMiddleware(srv.adminToken, srv.handleRoutingTest))
	mux.HandleFunc("/api/v1/xray/reality-keypair", srv.authMiddleware(srv.adminToken, srv.handleRealityKeyPair))
	mux.HandleFunc("/api/v1/xray/uuid", srv.authMiddleware(srv.adminToken, srv.handleUUID))
	mux.HandleFunc("/api/v1/probe", srv.authMiddleware(srv.adminToken, srv.handleProbe))
	mux.HandleFunc("/api/v1/state/export", srv.authMiddleware(srv.adminToken, srv.handleStateExport))
	mux.HandleFunc("/api/v1/state/import", srv.authMiddleware(srv.adminToken, srv.handleStateImport))
	mux.HandleFunc("/api/v1/cloudflare/config", srv.authMiddleware(srv.adminToken, srv.handleCloudflareConfig))
	mux.HandleFunc("/api/v1/cloudflare/zones", srv.authMiddleware(srv.adminToken, srv.handleCloudflareZones))
	mux.HandleFunc("/api/v1/cloudflare/zones/", srv.authMiddleware(srv.adminToken, srv.handleCloudflareZoneSubroutes))
	mux.HandleFunc("/api/v1/certs", srv.authMiddleware(srv.adminToken, srv.handleMasterCerts))
	mux.HandleFunc("/api/v1/certs/", srv.authMiddleware(srv.adminToken, srv.handleMasterCertSubroutes))
	mux.HandleFunc("/api/v1/notify/config", srv.authMiddleware(srv.adminToken, srv.handleNotifyConfig))
	mux.HandleFunc("/api/v1/notify/test", srv.authMiddleware(srv.adminToken, srv.handleNotifyTest))

	// Worker-facing routes (workers connect outbound to master)
	mux.HandleFunc("/api/v1/worker/register", srv.authMiddleware(srv.workerToken, srv.handleWorkerRegister))
	mux.HandleFunc("/api/v1/worker/heartbeat", srv.authMiddleware(srv.workerToken, srv.handleWorkerHeartbeat))
	mux.HandleFunc("/api/v1/worker/gh-proxy/", srv.authMiddleware(srv.workerToken, srv.handleWorkerGitHubProxy))

	log.Printf("[master] MiSub Master Agent %s listening on http://%s (dataDir=%s)", masterVersion, *listen, *dataDir)
	if err := http.ListenAndServe(*listen, mux); err != nil {
		log.Fatalf("[master] server exited: %v", err)
	}
}
