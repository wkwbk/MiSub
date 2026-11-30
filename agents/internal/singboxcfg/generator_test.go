package singboxcfg

import (
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"os"
	"strings"
	"testing"

	"github.com/misub/agents/internal/protocol"
)

func TestRenderSingboxConfigSkipsXrayAndRendersHY2AndTUIC(t *testing.T) {
	inbounds := []protocol.InboundSpec{
		{
			ID:       "ib-vless",
			Tag:      "vless-443",
			Protocol: "vless",
			Port:     443,
			Enabled:  true,
			Clients:  []protocol.ClientSpec{{ID: "c0", Email: "u0", UUID: "11111111-1111-1111-1111-111111111111", Enable: true}},
		},
		{
			ID:       "ib-hy2",
			Tag:      "hysteria2-8443",
			Remark:   "JP-HY2",
			Protocol: "hysteria2",
			Port:     8443,
			Enabled:  true,
			StreamSettings: protocol.StreamSettings{
				Network:  "udp",
				Security: "tls",
				TLSSettings: &protocol.TLSSettings{
					ServerName:    "bing.com",
					ALPN:          []string{"h3"},
					AllowInsecure: true,
				},
			},
			Hysteria2Settings: &protocol.Hysteria2Settings{
				UpMbps:       100,
				DownMbps:     200,
				ObfsType:     "salamander",
				ObfsPassword: "obfs-secret",
			},
			Clients: []protocol.ClientSpec{{ID: "c1", Email: "alice", Password: "hy2-password", Enable: true}},
		},
		{
			ID:       "ib-tuic",
			Tag:      "tuic-9443",
			Remark:   "JP-TUIC",
			Protocol: "tuic",
			Port:     9443,
			Enabled:  true,
			StreamSettings: protocol.StreamSettings{
				Network:  "udp",
				Security: "tls",
				TLSSettings: &protocol.TLSSettings{
					ServerName:    "example.com",
					ALPN:          []string{"h3"},
					AllowInsecure: false,
				},
			},
			TuicSettings: &protocol.TuicSettings{
				CongestionControl: "bbr",
				ZeroRttHandshake:  true,
			},
			Clients: []protocol.ClientSpec{{ID: "c2", Email: "bob", UUID: "22222222-2222-2222-2222-222222222222", Password: "tuic-password", Enable: true}},
		},
	}

	rendered, err := RenderSingboxConfig(inbounds)
	if err != nil {
		t.Fatalf("RenderSingboxConfig failed: %v", err)
	}
	if rendered == "" {
		t.Fatal("expected non-empty sing-box JSON config")
	}

	var parsed map[string]any
	if err := json.Unmarshal([]byte(rendered), &parsed); err != nil {
		t.Fatalf("invalid sing-box JSON: %v", err)
	}
	ibList, _ := parsed["inbounds"].([]any)
	if len(ibList) != 2 {
		t.Fatalf("expected 2 sing-box inbounds (skipping vless), got %d", len(ibList))
	}

	hy2Link := BuildClientShareLink(inbounds[1], inbounds[1].Clients[0], "jp.example.com")
	if !strings.HasPrefix(hy2Link, "hysteria2://hy2-password@jp.example.com:8443?") ||
		!strings.Contains(hy2Link, "insecure=1") ||
		!strings.Contains(hy2Link, "obfs=salamander") ||
		!strings.Contains(hy2Link, "obfs-password=obfs-secret") {
		t.Fatalf("unexpected hysteria2 share link: %s", hy2Link)
	}

	tuicLink := BuildClientShareLink(inbounds[2], inbounds[2].Clients[0], "jp.example.com")
	if !strings.HasPrefix(tuicLink, "tuic://22222222-2222-2222-2222-222222222222:tuic-password@jp.example.com:9443?") ||
		!strings.Contains(tuicLink, "congestion_control=bbr") ||
		!strings.Contains(tuicLink, "alpn=h3") {
		t.Fatalf("unexpected tuic share link: %s", tuicLink)
	}

	// Only VLESS inbound should yield empty string
	emptyCfg, err := RenderSingboxConfig(inbounds[:1])
	if err != nil {
		t.Fatalf("RenderSingboxConfig xray-only failed: %v", err)
	}
	if emptyCfg != "" {
		t.Fatalf("expected empty sing-box config when no active HY2/TUIC inbound exists, got %q", emptyCfg)
	}
}

func TestEnsureAndResolveSelfSignedCert(t *testing.T) {
	dir := t.TempDir()
	certFile, keyFile, err := EnsureSelfSignedCert(dir, "bing.com")
	if err != nil {
		t.Fatalf("EnsureSelfSignedCert failed: %v", err)
	}
	raw, err := os.ReadFile(certFile)
	if err != nil {
		t.Fatalf("read selfsigned cert: %v", err)
	}
	block, _ := pem.Decode(raw)
	if block == nil {
		t.Fatal("failed to decode PEM cert")
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatalf("parse x509 cert: %v", err)
	}
	if cert.Subject.CommonName != "bing.com" {
		t.Fatalf("expected CN=bing.com, got %q", cert.Subject.CommonName)
	}
	if _, err := os.Stat(keyFile); err != nil {
		t.Fatalf("expected key file to exist: %v", err)
	}

	// Verify config resolution replaces placeholder paths
	rawCfg, err := RenderSingboxConfig([]protocol.InboundSpec{{
		ID:       "ib-hy2",
		Tag:      "hy2-8443",
		Protocol: "hysteria2",
		Port:     8443,
		Enabled:  true,
		StreamSettings: protocol.StreamSettings{
			Network:     "udp",
			Security:    "tls",
			TLSSettings: &protocol.TLSSettings{ServerName: "bing.com", AllowInsecure: true},
		},
		Clients: []protocol.ClientSpec{{ID: "c1", Email: "u1", Password: "pw", Enable: true}},
	}})
	if err != nil {
		t.Fatalf("render failed: %v", err)
	}
	resolved, err := ResolveSelfSignedInConfig(rawCfg, dir)
	if err != nil {
		t.Fatalf("ResolveSelfSignedInConfig failed: %v", err)
	}
	if strings.Contains(resolved, SelfSignedPrefix) {
		t.Fatalf("expected SelfSignedPrefix to be resolved to concrete dir paths, got:\n%s", resolved)
	}
	if !strings.Contains(resolved, "bing.com") {
		t.Fatalf("expected resolved cert path for bing.com, got:\n%s", resolved)
	}
}

func TestSingboxBuildClientShareLinkUsesShareHostAndPortOverrides(t *testing.T) {
	ib := protocol.InboundSpec{
		Tag:       "hy2-10443",
		Remark:    "NAT-HY2",
		Protocol:  "hysteria2",
		Port:      10443,
		ShareHost: "edge.example.com",
		SharePort: 443,
		StreamSettings: protocol.StreamSettings{
			Network:  "udp",
			Security: "tls",
			TLSSettings: &protocol.TLSSettings{
				ServerName:    "edge.example.com",
				AllowInsecure: false,
			},
		},
	}
	link := BuildClientShareLink(ib, protocol.ClientSpec{Email: "alice", Password: "secret"}, "203.0.113.1")
	if !strings.HasPrefix(link, "hysteria2://secret@edge.example.com:443?") {
		t.Fatalf("expected shareHost/sharePort override in hysteria2 link, got %s", link)
	}
}
