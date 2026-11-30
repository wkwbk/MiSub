package main

import (
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"

	"github.com/misub/agents/internal/singboxcfg"
	"github.com/misub/agents/internal/sysmon"
)

// SingboxSupervisor manages on-demand lifecycle of the sing-box process (started only when Hysteria2/TUIC inbounds exist).
type SingboxSupervisor struct {
	mu         sync.Mutex
	bin        string
	configPath string
	certsDir   string
	dryRun     bool
	logs       *sysmon.RingLog
	cmd        *exec.Cmd
	running    bool
	lastError  string
}

func (s *SingboxSupervisor) Installed() (bool, string) {
	if strings.TrimSpace(s.bin) == "" {
		return false, ""
	}
	path, err := exec.LookPath(s.bin)
	if err != nil {
		return false, ""
	}
	out, err := exec.Command(path, "version").Output()
	if err != nil {
		return true, "unknown"
	}
	ver := parseCoreVersion(string(out))
	if ver == "" {
		ver = "unknown"
	}
	return true, ver
}

// ApplyConfig writes sing-box config (resolving local self-signed certs if needed) and starts/restarts sing-box,
// or stops sing-box cleanly if configJSON is empty.
func (s *SingboxSupervisor) ApplyConfig(configJSON string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	trimmed := strings.TrimSpace(configJSON)
	if trimmed == "" {
		s.stopLocked()
		s.lastError = ""
		_ = os.Remove(s.configPath)
		return nil
	}

	resolved, err := singboxcfg.ResolveSelfSignedInConfig(configJSON, s.certsDir)
	if err != nil {
		s.lastError = err.Error()
		s.logs.AppendLine("[worker] sing-box self-signed cert setup failed: " + err.Error())
		return err
	}

	if err := os.MkdirAll(filepath.Dir(s.configPath), 0o755); err != nil {
		s.lastError = err.Error()
		return err
	}
	tmp := s.configPath + ".tmp"
	if err := os.WriteFile(tmp, []byte(resolved), 0o600); err != nil {
		s.lastError = err.Error()
		return err
	}
	if err := os.Rename(tmp, s.configPath); err != nil {
		s.lastError = err.Error()
		return err
	}
	msg := fmt.Sprintf("wrote sing-box config to %s (%d bytes)", s.configPath, len(resolved))
	log.Printf("[worker] %s", msg)
	s.logs.AppendLine("[worker] " + msg)

	return s.startLocked()
}

func (s *SingboxSupervisor) startLocked() error {
	if s.dryRun {
		s.lastError = ""
		s.running = false
		s.logs.AppendLine("[worker] dry-run mode enabled; skipping sing-box process launch")
		return nil
	}

	binPath, err := exec.LookPath(s.bin)
	if err != nil {
		s.lastError = fmt.Sprintf("sing-box binary %q not found; config saved only", s.bin)
		s.running = false
		s.logs.AppendLine("[worker] " + s.lastError)
		return nil
	}

	s.stopLocked()

	cmd := exec.Command(binPath, "run", "-c", s.configPath)
	cmd.Stdout = io.MultiWriter(os.Stdout, s.logs)
	cmd.Stderr = io.MultiWriter(os.Stderr, s.logs)
	if err := cmd.Start(); err != nil {
		s.lastError = err.Error()
		s.logs.AppendLine("[worker] failed to start sing-box: " + err.Error())
		return err
	}
	s.cmd = cmd
	s.running = true
	s.lastError = ""
	startMsg := fmt.Sprintf("started sing-box (pid=%d)", cmd.Process.Pid)
	log.Printf("[worker] %s", startMsg)
	s.logs.AppendLine("[worker] " + startMsg)

	go func(c *exec.Cmd) {
		err := c.Wait()
		s.mu.Lock()
		if s.cmd == c {
			s.running = false
			if err != nil {
				s.lastError = fmt.Sprintf("sing-box exited: %v", err)
				s.logs.AppendLine("[worker] " + s.lastError)
			}
		}
		s.mu.Unlock()
	}(cmd)

	return nil
}

func (s *SingboxSupervisor) stopLocked() {
	if s.cmd != nil && s.cmd.Process != nil {
		_ = s.cmd.Process.Kill()
		_, _ = s.cmd.Process.Wait()
		s.cmd = nil
		s.running = false
		s.logs.AppendLine("[worker] stopped sing-box")
	}
}

func (s *SingboxSupervisor) Restart() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if _, err := os.Stat(s.configPath); err != nil {
		return nil // No active sing-box config; nothing to reload
	}
	return s.startLocked()
}

func (s *SingboxSupervisor) Stop() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stopLocked()
}

func (s *SingboxSupervisor) Status() (running bool, lastError string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.running, s.lastError
}
