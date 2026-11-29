package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/misub/agents/internal/protocol"
	"github.com/misub/agents/internal/stats"
)

const workerVersion = "0.2.0-mvp"

type XraySupervisor struct {
	mu         sync.Mutex
	xrayBin    string
	configPath string
	dryRun     bool
	cmd        *exec.Cmd
	running    bool
	lastError  string
}

func (s *XraySupervisor) Installed() (bool, string) {
	if s.xrayBin == "" {
		return false, ""
	}
	path, err := exec.LookPath(s.xrayBin)
	if err != nil {
		return false, ""
	}
	out, err := exec.Command(path, "version").Output()
	if err != nil {
		return true, "unknown"
	}
	firstLine := strings.TrimSpace(strings.Split(string(out), "\n")[0])
	return true, firstLine
}

func (s *XraySupervisor) ApplyConfig(configJSON string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if err := os.MkdirAll(filepath.Dir(s.configPath), 0o755); err != nil {
		s.lastError = err.Error()
		return err
	}
	tmp := s.configPath + ".tmp"
	if err := os.WriteFile(tmp, []byte(configJSON), 0o600); err != nil {
		s.lastError = err.Error()
		return err
	}
	if err := os.Rename(tmp, s.configPath); err != nil {
		s.lastError = err.Error()
		return err
	}
	log.Printf("[worker] wrote Xray config to %s (%d bytes)", s.configPath, len(configJSON))

	if s.dryRun {
		s.lastError = ""
		s.running = false
		return nil
	}

	binPath, err := exec.LookPath(s.xrayBin)
	if err != nil {
		s.lastError = fmt.Sprintf("xray binary %q not found; config saved only", s.xrayBin)
		s.running = false
		return nil
	}

	// Stop existing child process if running
	if s.cmd != nil && s.cmd.Process != nil {
		_ = s.cmd.Process.Kill()
		_, _ = s.cmd.Process.Wait()
		s.cmd = nil
		s.running = false
	}

	cmd := exec.Command(binPath, "run", "-c", s.configPath)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		s.lastError = err.Error()
		return err
	}
	s.cmd = cmd
	s.running = true
	s.lastError = ""
	log.Printf("[worker] started xray-core (pid=%d)", cmd.Process.Pid)

	go func(c *exec.Cmd) {
		err := c.Wait()
		s.mu.Lock()
		if s.cmd == c {
			s.running = false
			if err != nil {
				s.lastError = fmt.Sprintf("xray exited: %v", err)
			}
		}
		s.mu.Unlock()
	}(cmd)

	return nil
}

func (s *XraySupervisor) Stop() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cmd != nil && s.cmd.Process != nil {
		_ = s.cmd.Process.Kill()
		_, _ = s.cmd.Process.Wait()
		s.cmd = nil
		s.running = false
	}
}

func (s *XraySupervisor) Status() (running bool, lastError string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.running, s.lastError
}

func postJSON(ctx context.Context, client *http.Client, endpoint, token string, body any, out any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("HTTP %d from %s", resp.StatusCode, endpoint)
	}
	if out != nil {
		return json.NewDecoder(resp.Body).Decode(out)
	}
	return nil
}

func envOrDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func main() {
	hostname, _ := os.Hostname()
	masterURL := flag.String("master", envOrDefault("MISUB_MASTER_URL", "http://127.0.0.1:18080"), "Master Agent base URL")
	token := flag.String("token", envOrDefault("MISUB_WORKER_TOKEN", "dev-master-token"), "Worker authentication token")
	workerID := flag.String("id", envOrDefault("MISUB_WORKER_ID", "worker-"+hostname), "Unique Worker ID")
	workerName := flag.String("name", envOrDefault("MISUB_WORKER_NAME", hostname), "Display name for this Worker")
	region := flag.String("region", envOrDefault("MISUB_WORKER_REGION", "LOCAL"), "Optional region tag (e.g. JP, SG, US)")
	publicHost := flag.String("public-host", envOrDefault("MISUB_PUBLIC_HOST", "127.0.0.1"), "Public IP or domain used in generated share links")
	configPath := flag.String("config-path", envOrDefault("MISUB_XRAY_CONFIG", "./data/worker/xray-config.json"), "Path to write rendered Xray config.json")
	xrayBin := flag.String("xray-bin", envOrDefault("MISUB_XRAY_BIN", "xray"), "Path or name of xray-core binary")
	xrayAPI := flag.String("xray-api", envOrDefault("MISUB_XRAY_API", "127.0.0.1:10085"), "Local Xray API address for statsquery")
	dryRun := flag.Bool("dry-run", envOrDefault("MISUB_WORKER_DRY_RUN", "") == "true", "Write config.json without starting xray-core")
	intervalSec := flag.Int("interval", 5, "Heartbeat interval in seconds")
	statsIntervalSec := flag.Int("stats-interval", 15, "Traffic stats collection interval in seconds")
	flag.Parse()

	base := strings.TrimRight(strings.TrimSpace(*masterURL), "/")
	supervisor := &XraySupervisor{
		xrayBin:    *xrayBin,
		configPath: *configPath,
		dryRun:     *dryRun,
	}
	deltaBuf := stats.NewDeltaBuffer()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	defer supervisor.Stop()

	client := &http.Client{Timeout: 10 * time.Second}
	installed, xrayVer := supervisor.Installed()

	register := func() error {
		return postJSON(ctx, client, base+"/api/v1/worker/register", *token, protocol.WorkerRegisterRequest{
			ID:            *workerID,
			Name:          *workerName,
			Region:        *region,
			PublicHost:    *publicHost,
			OS:            runtime.GOOS,
			Arch:          runtime.GOARCH,
			Version:       workerVersion,
			XrayInstalled: installed,
			XrayVersion:   xrayVer,
			DryRun:        *dryRun,
		}, nil)
	}

	for {
		if err := register(); err != nil {
			log.Printf("[worker] register failed (%v), retrying in 3s...", err)
			select {
			case <-ctx.Done():
				return
			case <-time.After(3 * time.Second):
				continue
			}
		}
		log.Printf("[worker] registered with master %s as id=%s name=%s (xrayInstalled=%v dryRun=%v)", base, *workerID, *workerName, installed, *dryRun)
		break
	}

	// Background traffic collector: atomically queries & resets Xray StatsService every stats-interval
	if *statsIntervalSec < 3 {
		*statsIntervalSec = 15
	}
	go func() {
		stTicker := time.NewTicker(time.Duration(*statsIntervalSec) * time.Second)
		defer stTicker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-stTicker.C:
				running, _ := supervisor.Status()
				if !running || *dryRun {
					continue
				}
				rep, err := stats.QueryXrayStats(ctx, *xrayBin, *xrayAPI)
				if err != nil {
					log.Printf("[worker] statsquery warn: %v", err)
					continue
				}
				if !stats.IsEmpty(rep) {
					deltaBuf.Add(rep)
				}
			}
		}
	}()

	var appliedVersion int64 = 0
	ticker := time.NewTicker(time.Duration(*intervalSec) * time.Second)
	defer ticker.Stop()

	sendHeartbeat := func() {
		running, lastErr := supervisor.Status()
		pendingTraffic := deltaBuf.Take()

		var resp protocol.WorkerHeartbeatResponse
		err := postJSON(ctx, client, base+"/api/v1/worker/heartbeat", *token, protocol.WorkerHeartbeatRequest{
			ID:             *workerID,
			AppliedVersion: appliedVersion,
			XrayInstalled:  installed,
			XrayRunning:    running,
			XrayVersion:    xrayVer,
			DryRun:         *dryRun,
			LastError:      lastErr,
			Traffic:        pendingTraffic,
		}, &resp)
		if err != nil {
			// Preserve unsent traffic deltas for the next successful heartbeat
			if pendingTraffic != nil {
				deltaBuf.Add(pendingTraffic)
			}
			log.Printf("[worker] heartbeat error: %v", err)
			return
		}
		if resp.NeedsUpdate && resp.XrayConfig != "" {
			if err := supervisor.ApplyConfig(resp.XrayConfig); err != nil {
				log.Printf("[worker] apply config v%d failed: %v", resp.ConfigVersion, err)
				return
			}
			appliedVersion = resp.ConfigVersion
			log.Printf("[worker] synced config version v%d", appliedVersion)
		}
	}

	// Immediately pull initial config on startup
	sendHeartbeat()

	for {
		select {
		case <-ctx.Done():
			log.Printf("[worker] shutting down...")
			return
		case <-ticker.C:
			sendHeartbeat()
		}
	}
}
