package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLoadStateMigratesLegacyV01Inbound(t *testing.T) {
	dir := t.TempDir()
	stateFile := filepath.Join(dir, "master-state.json")

	legacyJSON := `{
  "workers": {
    "jp-01": {
      "id": "jp-01",
      "name": "JP-Tokyo-01",
      "publicHost": "jp.example.com"
    }
  },
  "inbounds": {
    "ib-legacy": {
      "id": "ib-legacy",
      "workerId": "jp-01",
      "tag": "vless-reality-24443",
      "remark": "JP-Tokyo-01-24443",
      "protocol": "vless-reality",
      "listen": "0.0.0.0",
      "port": 24443,
      "enabled": true,
      "uuid": "11111111-1111-1111-1111-111111111111",
      "flow": "xtls-rprx-vision",
      "serverName": "www.microsoft.com",
      "dest": "www.microsoft.com:443",
      "publicKey": "LEGACY_PUB",
      "privateKey": "LEGACY_PRIV",
      "shortId": "abcd1234"
    }
  },
  "versions": {
    "jp-01": 2
  }
}`
	if err := os.WriteFile(stateFile, []byte(legacyJSON), 0o600); err != nil {
		t.Fatalf("write legacy state failed: %v", err)
	}

	srv, err := NewMasterServer("tok", "tok", "", dir)
	if err != nil {
		t.Fatalf("NewMasterServer failed: %v", err)
	}

	ib := srv.state.Inbounds["ib-legacy"]
	if ib == nil {
		t.Fatal("migrated inbound not found")
	}
	if ib.Protocol != "vless" {
		t.Fatalf("expected protocol=vless, got %q", ib.Protocol)
	}
	if ib.StreamSettings.Network != "tcp" || ib.StreamSettings.Security != "reality" {
		t.Fatalf("unexpected migrated streamSettings: %+v", ib.StreamSettings)
	}
	if ib.StreamSettings.RealitySettings == nil || ib.StreamSettings.RealitySettings.PublicKey != "LEGACY_PUB" {
		t.Fatalf("expected preserved realitySettings, got %+v", ib.StreamSettings.RealitySettings)
	}
	if len(ib.Clients) != 1 || ib.Clients[0].UUID != "11111111-1111-1111-1111-111111111111" {
		t.Fatalf("expected 1 migrated client with legacy UUID, got %+v", ib.Clients)
	}
	if !strings.Contains(ib.Clients[0].ShareLink, "security=reality") || !strings.Contains(ib.Clients[0].ShareLink, "pbk=LEGACY_PUB") {
		t.Fatalf("unexpected migrated shareLink: %s", ib.Clients[0].ShareLink)
	}
}
