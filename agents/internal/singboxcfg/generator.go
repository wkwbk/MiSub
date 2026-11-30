package singboxcfg

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/misub/agents/internal/protocol"
	"github.com/misub/agents/internal/xraycfg"
)

const SelfSignedPrefix = "./certs/selfsigned/"

// IsSingboxProtocol reports whether an inbound protocol is handled by sing-box.
func IsSingboxProtocol(proto string) bool {
	switch strings.ToLower(strings.TrimSpace(proto)) {
	case "hysteria2", "tuic":
		return true
	default:
		return false
	}
}

// InboundActive reports whether an inbound itself is enabled, unexpired, and within quota.
func InboundActive(ib protocol.InboundSpec, nowMs int64) bool {
	if !ib.Enabled {
		return false
	}
	if ib.ExpiryTime > 0 && ib.ExpiryTime <= nowMs {
		return false
	}
	if ib.TotalGB > 0 && (ib.Up+ib.Down) >= ib.TotalGB {
		return false
	}
	return true
}

func sanitizeDomain(domain string) string {
	d := strings.ToLower(strings.TrimSpace(domain))
	if d == "" {
		return "bing.com"
	}
	var b strings.Builder
	for _, r := range d {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '.' || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	out := strings.Trim(b.String(), ".")
	if out == "" || strings.Contains(out, "..") {
		return "bing.com"
	}
	return out
}

// SelfSignedPaths returns canonical relative self-signed certificate and key paths for a domain.
func SelfSignedPaths(domain string) (certPath, keyPath string) {
	safe := sanitizeDomain(domain)
	return fmt.Sprintf("%s%s/cert.pem", SelfSignedPrefix, safe), fmt.Sprintf("%s%s/key.pem", SelfSignedPrefix, safe)
}

// EnsureSelfSignedCert loads an existing valid self-signed ECDSA P-256 cert or creates one in certsDir/selfsigned/<domain>.
func EnsureSelfSignedCert(certsDir, domain string) (certFile, keyFile string, err error) {
	safe := sanitizeDomain(domain)
	dir := filepath.Join(certsDir, "selfsigned", safe)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", "", fmt.Errorf("create selfsigned dir: %w", err)
	}
	certFile = filepath.Join(dir, "cert.pem")
	keyFile = filepath.Join(dir, "key.pem")

	if certPEM, err := os.ReadFile(certFile); err == nil {
		if _, err := os.Stat(keyFile); err == nil {
			if block, _ := pem.Decode(certPEM); block != nil {
				if parsed, err := x509.ParseCertificate(block.Bytes); err == nil {
					if time.Now().Add(24 * time.Hour).Before(parsed.NotAfter) {
						return certFile, keyFile, nil
					}
				}
			}
		}
	}

	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return "", "", fmt.Errorf("generate ECDSA key: %w", err)
	}
	serialLimit := new(big.Int).Lsh(big.NewInt(1), 128)
	serial, err := rand.Int(rand.Reader, serialLimit)
	if err != nil {
		return "", "", fmt.Errorf("generate serial: %w", err)
	}
	now := time.Now().UTC()
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: safe},
		NotBefore:    now.Add(-1 * time.Hour),
		NotAfter:     now.Add(3650 * 24 * time.Hour),
		KeyUsage:     x509.KeyUsageKeyEncipherment | x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames:     []string{safe},
	}
	if ip := net.ParseIP(safe); ip != nil {
		tmpl.DNSNames = nil
		tmpl.IPAddresses = []net.IP{ip}
	}

	derBytes, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		return "", "", fmt.Errorf("create self-signed certificate: %w", err)
	}
	keyBytes, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		return "", "", fmt.Errorf("marshal PKCS8 private key: %w", err)
	}

	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: derBytes})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyBytes})
	if err := os.WriteFile(certFile, certPEM, 0o644); err != nil {
		return "", "", fmt.Errorf("write selfsigned cert: %w", err)
	}
	if err := os.WriteFile(keyFile, keyPEM, 0o600); err != nil {
		return "", "", fmt.Errorf("write selfsigned key: %w", err)
	}
	return certFile, keyFile, nil
}

// ResolveSelfSignedInConfig ensures any self-signed placeholder paths inside a sing-box JSON config exist under certsDir and rewrites them to resolved paths.
func ResolveSelfSignedInConfig(configJSON, certsDir string) (string, error) {
	if strings.TrimSpace(configJSON) == "" {
		return "", nil
	}
	var root map[string]any
	if err := json.Unmarshal([]byte(configJSON), &root); err != nil {
		return "", err
	}
	inbounds, _ := root["inbounds"].([]any)
	modified := false
	for _, item := range inbounds {
		ibMap, ok := item.(map[string]any)
		if !ok {
			continue
		}
		tlsMap, ok := ibMap["tls"].(map[string]any)
		if !ok {
			continue
		}
		certPath, _ := tlsMap["certificate_path"].(string)
		if strings.HasPrefix(certPath, SelfSignedPrefix) {
			rest := strings.TrimPrefix(certPath, SelfSignedPrefix)
			domain := strings.Split(rest, "/")[0]
			resolvedCert, resolvedKey, err := EnsureSelfSignedCert(certsDir, domain)
			if err != nil {
				return "", err
			}
			tlsMap["certificate_path"] = resolvedCert
			tlsMap["key_path"] = resolvedKey
			modified = true
		}
	}
	if !modified {
		return configJSON, nil
	}
	out, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return "", err
	}
	return string(out) + "\n", nil
}

// RenderSingboxConfig builds a sing-box server JSON from active Hysteria2 / TUIC inbounds.
// Returns "" (empty string) when no active sing-box inbounds exist so Worker can stop sing-box.
func RenderSingboxConfig(inbounds []protocol.InboundSpec) (string, error) {
	return RenderSingboxConfigAt(inbounds, time.Now().UnixMilli())
}

// RenderSingboxConfigAt builds sing-box server JSON at a specific timestamp for deterministic tests.
func RenderSingboxConfigAt(inbounds []protocol.InboundSpec, nowMs int64) (string, error) {
	sbInbounds := make([]map[string]any, 0)
	for _, ib := range inbounds {
		proto := strings.ToLower(strings.TrimSpace(ib.Protocol))
		if !IsSingboxProtocol(proto) {
			continue
		}
		if !InboundActive(ib, nowMs) {
			continue
		}
		active := xraycfg.ActiveClients(ib, nowMs)
		if len(active) == 0 {
			continue
		}

		listen := strings.TrimSpace(ib.Listen)
		if listen == "" {
			listen = "0.0.0.0"
		}

		tlsCfg := buildSingboxTLS(ib.StreamSettings.TLSSettings)
		switch proto {
		case "hysteria2":
			users := make([]map[string]any, 0, len(active))
			for _, c := range active {
				users = append(users, map[string]any{
					"name":     c.Email,
					"password": c.Password,
				})
			}
			entry := map[string]any{
				"type":        "hysteria2",
				"tag":         ib.Tag,
				"listen":      listen,
				"listen_port": ib.Port,
				"users":       users,
				"tls":         tlsCfg,
			}
			if hy2 := ib.Hysteria2Settings; hy2 != nil {
				if hy2.UpMbps > 0 {
					entry["up_mbps"] = hy2.UpMbps
				}
				if hy2.DownMbps > 0 {
					entry["down_mbps"] = hy2.DownMbps
				}
				if hy2.IgnoreClientBandwidth {
					entry["ignore_client_bandwidth"] = true
				}
				if strings.EqualFold(hy2.ObfsType, "salamander") && strings.TrimSpace(hy2.ObfsPassword) != "" {
					entry["obfs"] = map[string]any{
						"type":     "salamander",
						"password": hy2.ObfsPassword,
					}
				}
			}
			sbInbounds = append(sbInbounds, entry)

		case "tuic":
			users := make([]map[string]any, 0, len(active))
			for _, c := range active {
				users = append(users, map[string]any{
					"name":     c.Email,
					"uuid":     c.UUID,
					"password": c.Password,
				})
			}
			cc := "bbr"
			zeroRTT := false
			if t := ib.TuicSettings; t != nil {
				if v := strings.ToLower(strings.TrimSpace(t.CongestionControl)); v != "" {
					cc = v
				}
				zeroRTT = t.ZeroRttHandshake
			}
			sbInbounds = append(sbInbounds, map[string]any{
				"type":               "tuic",
				"tag":                ib.Tag,
				"listen":             listen,
				"listen_port":        ib.Port,
				"users":              users,
				"congestion_control": cc,
				"zero_rtt_handshake": zeroRTT,
				"tls":                tlsCfg,
			})
		}
	}

	if len(sbInbounds) == 0 {
		return "", nil
	}

	doc := map[string]any{
		"log": map[string]any{
			"level":     "info",
			"timestamp": true,
		},
		"inbounds": sbInbounds,
		"outbounds": []map[string]any{
			{
				"type": "direct",
				"tag":  "direct",
			},
		},
	}

	b, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return "", err
	}
	return string(b) + "\n", nil
}

func buildSingboxTLS(tls *protocol.TLSSettings) map[string]any {
	sni := "bing.com"
	alpn := []string{"h3"}
	var certFile, keyFile string
	if tls != nil {
		if strings.TrimSpace(tls.ServerName) != "" {
			sni = strings.TrimSpace(tls.ServerName)
		}
		if len(tls.ALPN) > 0 {
			alpn = tls.ALPN
		}
		certFile = strings.TrimSpace(tls.CertFile)
		keyFile = strings.TrimSpace(tls.KeyFile)
	}
	if certFile == "" || keyFile == "" {
		certFile, keyFile = SelfSignedPaths(sni)
	}
	out := map[string]any{
		"enabled":          true,
		"alpn":             alpn,
		"certificate_path": certFile,
		"key_path":         keyFile,
	}
	if sni != "" {
		out["server_name"] = sni
	}
	return out
}

// BuildClientShareLink formats a standard hysteria2:// or tuic:// share URI.
func BuildClientShareLink(ib protocol.InboundSpec, client protocol.ClientSpec, publicHost string) string {
	host := strings.TrimSpace(ib.ShareHost)
	if host == "" {
		host = strings.TrimSpace(publicHost)
	}
	if host == "" {
		host = "127.0.0.1"
	}
	port := ib.SharePort
	if port <= 0 {
		port = ib.Port
	}
	hostPort := net.JoinHostPort(host, strconv.Itoa(port))
	remark := strings.TrimSpace(ib.Remark)
	if client.Email != "" && client.Email != remark {
		if remark == "" {
			remark = client.Email
		} else {
			remark = remark + "-" + client.Email
		}
	}
	if remark == "" {
		remark = ib.Tag
	}

	sni := host
	allowInsecure := false
	alpn := []string{"h3"}
	if tls := ib.StreamSettings.TLSSettings; tls != nil {
		if strings.TrimSpace(tls.ServerName) != "" {
			sni = strings.TrimSpace(tls.ServerName)
		}
		allowInsecure = tls.AllowInsecure
		if len(tls.ALPN) > 0 {
			alpn = tls.ALPN
		}
	}

	switch strings.ToLower(strings.TrimSpace(ib.Protocol)) {
	case "hysteria2":
		q := url.Values{}
		if sni != "" {
			q.Set("sni", sni)
		}
		if allowInsecure {
			q.Set("insecure", "1")
		} else {
			q.Set("insecure", "0")
		}
		if hy2 := ib.Hysteria2Settings; hy2 != nil && strings.EqualFold(hy2.ObfsType, "salamander") && strings.TrimSpace(hy2.ObfsPassword) != "" {
			q.Set("obfs", "salamander")
			q.Set("obfs-password", hy2.ObfsPassword)
		}
		u := url.URL{
			Scheme:   "hysteria2",
			User:     url.User(client.Password),
			Host:     hostPort,
			RawQuery: q.Encode(),
			Fragment: remark,
		}
		return u.String()

	case "tuic":
		cc := "bbr"
		if t := ib.TuicSettings; t != nil && strings.TrimSpace(t.CongestionControl) != "" {
			cc = strings.ToLower(strings.TrimSpace(t.CongestionControl))
		}
		q := url.Values{}
		q.Set("congestion_control", cc)
		q.Set("alpn", strings.Join(alpn, ","))
		if sni != "" {
			q.Set("sni", sni)
		}
		if allowInsecure {
			q.Set("allow_insecure", "1")
		} else {
			q.Set("allow_insecure", "0")
		}
		u := url.URL{
			Scheme:   "tuic",
			User:     url.UserPassword(client.UUID, client.Password),
			Host:     hostPort,
			RawQuery: q.Encode(),
			Fragment: remark,
		}
		return u.String()
	default:
		return ""
	}
}
