package main

import (
	"archive/zip"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/misub/agents/internal/sysmon"
)

// XraySupervisor manages the lifecycle, configuration reload, and binary upgrade of xray-core.
type XraySupervisor struct {
	mu         sync.Mutex
	xrayBin    string
	configPath string
	dryRun     bool
	logs       *sysmon.RingLog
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
	ver := parseCoreVersion(string(out))
	if ver == "" {
		ver = "unknown"
	}
	return true, ver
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
	msg := fmt.Sprintf("wrote Xray config to %s (%d bytes)", s.configPath, len(configJSON))
	log.Printf("[worker] %s", msg)
	s.logs.AppendLine("[worker] " + msg)

	return s.startLocked()
}

func (s *XraySupervisor) startLocked() error {
	if s.dryRun {
		s.lastError = ""
		s.running = false
		s.logs.AppendLine("[worker] dry-run mode enabled; skipping xray-core process launch")
		return nil
	}

	binPath, err := s.resolveBinaryLocked()
	if err != nil {
		s.lastError = fmt.Sprintf("xray binary %q not found; config saved only", s.xrayBin)
		s.running = false
		s.logs.AppendLine("[worker] " + s.lastError)
		return nil
	}

	if s.cmd != nil && s.cmd.Process != nil {
		_ = s.cmd.Process.Kill()
		_, _ = s.cmd.Process.Wait()
		s.cmd = nil
		s.running = false
	}

	cmd := exec.Command(binPath, "run", "-c", s.configPath)
	cmd.Stdout = io.MultiWriter(os.Stdout, s.logs)
	cmd.Stderr = io.MultiWriter(os.Stderr, s.logs)
	if err := cmd.Start(); err != nil {
		s.lastError = err.Error()
		s.logs.AppendLine("[worker] failed to start xray-core: " + err.Error())
		return err
	}
	s.cmd = cmd
	s.running = true
	s.lastError = ""
	startMsg := fmt.Sprintf("started xray-core (pid=%d)", cmd.Process.Pid)
	log.Printf("[worker] %s", startMsg)
	s.logs.AppendLine("[worker] " + startMsg)

	go func(c *exec.Cmd) {
		err := c.Wait()
		s.mu.Lock()
		if s.cmd == c {
			s.running = false
			if err != nil {
				s.lastError = fmt.Sprintf("xray exited: %v", err)
				s.logs.AppendLine("[worker] " + s.lastError)
			}
		}
		s.mu.Unlock()
	}(cmd)

	return nil
}

func (s *XraySupervisor) resolveBinaryLocked() (string, error) {
	if s.xrayBin == "" {
		return "", fmt.Errorf("xray binary path is empty")
	}
	return exec.LookPath(s.xrayBin)
}

func (s *XraySupervisor) Restart() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.dryRun {
		s.logs.AppendLine("[worker] dry-run: simulated restart_xray")
		return nil
	}
	if _, err := os.Stat(s.configPath); err != nil {
		return fmt.Errorf("config file missing at %s: %w", s.configPath, err)
	}
	if _, err := s.resolveBinaryLocked(); err != nil {
		return err
	}
	return s.startLocked()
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

func xrayZipAssetName(goos, goarch string) (string, error) {
	switch goos {
	case "linux":
		switch goarch {
		case "amd64":
			return "Xray-linux-64.zip", nil
		case "arm64":
			return "Xray-linux-arm64-v8a.zip", nil
		case "386":
			return "Xray-linux-32.zip", nil
		case "arm":
			return "Xray-linux-arm32-v7a.zip", nil
		}
	case "windows":
		switch goarch {
		case "amd64":
			return "Xray-windows-64.zip", nil
		case "arm64":
			return "Xray-windows-arm64-v8a.zip", nil
		}
	case "darwin":
		switch goarch {
		case "amd64":
			return "Xray-macos-64.zip", nil
		case "arm64":
			return "Xray-macos-arm64-v8a.zip", nil
		}
	}
	return "", fmt.Errorf("unsupported platform %s/%s for Xray auto-upgrade", goos, goarch)
}

func applyGitHubProxyPrefix(rawURL, proxyPrefix string) string {
	prefix := strings.TrimSpace(proxyPrefix)
	if prefix == "" {
		return rawURL
	}
	if !strings.HasSuffix(prefix, "/") {
		prefix += "/"
	}
	return prefix + rawURL
}

func (s *XraySupervisor) UpgradeXray(ctx context.Context, proxyPrefix string) (string, error) {
	assetName, err := xrayZipAssetName(runtime.GOOS, runtime.GOARCH)
	if err != nil {
		return "", err
	}

	downloadClient := &http.Client{Timeout: 90 * time.Second}
	releaseURL := "https://api.github.com/repos/XTLS/Xray-core/releases/latest"
	downloadURL := "https://github.com/XTLS/Xray-core/releases/latest/download/" + assetName
	tagName := "latest"

	if req, err := http.NewRequestWithContext(ctx, http.MethodGet, releaseURL, nil); err == nil {
		req.Header.Set("Accept", "application/vnd.github+json")
		req.Header.Set("User-Agent", "misub-worker-agent")
		if resp, err := downloadClient.Do(req); err == nil {
			defer resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				var rel struct {
					TagName string `json:"tag_name"`
					Assets  []struct {
						Name               string `json:"name"`
						BrowserDownloadURL string `json:"browser_download_url"`
					} `json:"assets"`
				}
				if json.NewDecoder(resp.Body).Decode(&rel) == nil {
					if rel.TagName != "" {
						tagName = rel.TagName
					}
					for _, a := range rel.Assets {
						if a.Name == assetName && a.BrowserDownloadURL != "" {
							downloadURL = a.BrowserDownloadURL
							break
						}
					}
				}
			}
		}
	}

	finalURL := applyGitHubProxyPrefix(downloadURL, proxyPrefix)
	s.logs.AppendLine(fmt.Sprintf("[worker] downloading %s (%s)...", assetName, tagName))
	dlReq, err := http.NewRequestWithContext(ctx, http.MethodGet, finalURL, nil)
	if err != nil {
		return "", err
	}
	dlReq.Header.Set("User-Agent", "misub-worker-agent")
	dlResp, err := downloadClient.Do(dlReq)
	if err != nil {
		return "", fmt.Errorf("download xray archive failed: %w", err)
	}
	defer dlResp.Body.Close()
	if dlResp.StatusCode < 200 || dlResp.StatusCode >= 300 {
		return "", fmt.Errorf("download xray archive HTTP %d from %s", dlResp.StatusCode, finalURL)
	}

	tmpZip, err := os.CreateTemp("", "misub-xray-*.zip")
	if err != nil {
		return "", err
	}
	tmpZipPath := tmpZip.Name()
	defer os.Remove(tmpZipPath)

	size, err := io.Copy(tmpZip, dlResp.Body)
	if closeErr := tmpZip.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return "", fmt.Errorf("save xray archive failed: %w", err)
	}

	zr, err := zip.OpenReader(tmpZipPath)
	if err != nil {
		return "", fmt.Errorf("open zip (%d bytes) failed: %w", size, err)
	}
	defer zr.Close()

	wantBin := "xray"
	if runtime.GOOS == "windows" {
		wantBin = "xray.exe"
	}
	var binEntry *zip.File
	geoEntries := make(map[string]*zip.File)
	for _, f := range zr.File {
		baseName := filepath.Base(f.Name)
		if strings.EqualFold(baseName, wantBin) {
			binEntry = f
		} else if strings.EqualFold(baseName, "geoip.dat") || strings.EqualFold(baseName, "geosite.dat") {
			geoEntries[strings.ToLower(baseName)] = f
		}
	}
	if binEntry == nil {
		return "", fmt.Errorf("%s not found in %s", wantBin, assetName)
	}

	targetPath := s.xrayBin
	if resolved, err := exec.LookPath(s.xrayBin); err == nil {
		targetPath = resolved
	} else if !filepath.IsAbs(targetPath) && !strings.ContainsRune(targetPath, filepath.Separator) {
		targetPath = filepath.Join(".", "data", "worker", "bin", wantBin)
	}
	if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
		return "", err
	}

	// Also refresh geoip.dat / geosite.dat alongside xray or in XRAY_LOCATION_ASSET
	assetDir := strings.TrimSpace(os.Getenv("XRAY_LOCATION_ASSET"))
	if assetDir == "" {
		assetDir = filepath.Dir(targetPath)
	}
	if len(geoEntries) > 0 && os.MkdirAll(assetDir, 0o755) == nil {
		for name, entry := range geoEntries {
			dst := filepath.Join(assetDir, name)
			tmpDat := dst + ".new"
			if rc, err := entry.Open(); err == nil {
				if fOut, err := os.OpenFile(tmpDat, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644); err == nil {
					_, copyDatErr := io.Copy(fOut, rc)
					_ = fOut.Close()
					if copyDatErr == nil {
						_ = os.Rename(tmpDat, dst)
					} else {
						_ = os.Remove(tmpDat)
					}
				}
				_ = rc.Close()
			}
		}
	}

	tmpBin := targetPath + ".new"
	rc, err := binEntry.Open()
	if err != nil {
		return "", err
	}
	outFile, err := os.OpenFile(tmpBin, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		_ = rc.Close()
		return "", err
	}
	_, copyErr := io.Copy(outFile, rc)
	_ = rc.Close()
	_ = outFile.Close()
	if copyErr != nil {
		_ = os.Remove(tmpBin)
		return "", copyErr
	}

	s.mu.Lock()
	if s.cmd != nil && s.cmd.Process != nil {
		_ = s.cmd.Process.Kill()
		_, _ = s.cmd.Process.Wait()
		s.cmd = nil
		s.running = false
	}
	if err := os.Rename(tmpBin, targetPath); err != nil {
		_ = os.Remove(tmpBin)
		s.mu.Unlock()
		return "", fmt.Errorf("replace xray binary failed: %w", err)
	}
	s.xrayBin = targetPath
	if _, err := os.Stat(s.configPath); err == nil && !s.dryRun {
		if err := s.startLocked(); err != nil {
			s.mu.Unlock()
			return "", fmt.Errorf("upgraded binary but failed restart: %w", err)
		}
	}
	s.mu.Unlock()

	_, ver := s.Installed()
	if ver == "" {
		ver = tagName
	}
	s.logs.AppendLine(fmt.Sprintf("[worker] upgraded xray-core to %s (%s)", ver, targetPath))
	return ver, nil
}
