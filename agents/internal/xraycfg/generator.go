package xraycfg

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/misub/agents/internal/protocol"
)

// DefaultSniffingDestOverride matches 3x-ui defaults.
var DefaultSniffingDestOverride = []string{"http", "tls", "quic", "fakedns"}

// GenerateUUIDv4 generates a random RFC 4122 v4 UUID using crypto/rand.
func GenerateUUIDv4() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x",
		b[0:4], b[4:6], b[6:8], b[8:10], b[10:16]), nil
}

// GenerateRealityKeyPair generates an X25519 keypair in Xray's raw URL-safe base64 format.
func GenerateRealityKeyPair() (privateKey string, publicKey string, err error) {
	priv, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return "", "", err
	}
	privateKey = base64.RawURLEncoding.EncodeToString(priv.Bytes())
	publicKey = base64.RawURLEncoding.EncodeToString(priv.PublicKey().Bytes())
	return privateKey, publicKey, nil
}

// GenerateShortID generates an 8-char hex shortId for Xray REALITY.
func GenerateShortID() (string, error) {
	b := make([]byte, 4)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// GenerateSSPassword generates a random base64 password sized for SS2022 or standard SS methods.
func GenerateSSPassword(method string) (string, error) {
	size := 16
	if strings.Contains(strings.ToLower(method), "256") || strings.Contains(strings.ToLower(method), "chacha20") {
		size = 32
	}
	b := make([]byte, size)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(b), nil
}

// IsSS2022Method returns true when method is a Shadowsocks 2022 AEAD cipher.
func IsSS2022Method(method string) bool {
	return strings.HasPrefix(strings.ToLower(strings.TrimSpace(method)), "2022-blake3-")
}

// NormalizeOutboundIPStrategy validates and canonicalizes an outbound IP preference string.
// Returns "" for automatic / dual-stack default, or one of ipv4_only, ipv6_only, prefer_ipv4, prefer_ipv6.
func NormalizeOutboundIPStrategy(raw string) (string, error) {
	s := strings.ToLower(strings.TrimSpace(raw))
	switch s {
	case "", "auto":
		return "", nil
	case "ipv4_only", "ipv6_only", "prefer_ipv4", "prefer_ipv6":
		return s, nil
	default:
		return "", fmt.Errorf("unsupported domainStrategy %q (use auto, ipv4_only, ipv6_only, prefer_ipv4, prefer_ipv6)", raw)
	}
}

func xrayFreedomDomainStrategy(strategy string) string {
	switch strings.ToLower(strings.TrimSpace(strategy)) {
	case "ipv4_only":
		return "UseIPv4"
	case "ipv6_only":
		return "UseIPv6"
	case "prefer_ipv4":
		return "UseIPv4v6"
	case "prefer_ipv6":
		return "UseIPv6v4"
	default:
		return ""
	}
}

// IsClientActive checks whether a client is enabled and not expired at nowMs.
func IsClientActive(c protocol.ClientSpec, nowMs int64) bool {
	if !c.Enable {
		return false
	}
	if c.ExpiryTime > 0 && c.ExpiryTime <= nowMs {
		return false
	}
	return true
}

// ActiveClients returns all enabled, non-expired clients for an inbound.
func ActiveClients(ib protocol.InboundSpec, nowMs int64) []protocol.ClientSpec {
	out := make([]protocol.ClientSpec, 0, len(ib.Clients))
	for _, c := range ib.Clients {
		if IsClientActive(c, nowMs) {
			out = append(out, c)
		}
	}
	return out
}

// BuildClientShareLink generates a client URI for a specific client inside an inbound.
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

	remark := strings.TrimSpace(client.Email)
	if remark == "" {
		remark = strings.TrimSpace(ib.Remark)
	}
	if remark == "" {
		remark = ib.Tag
	}

	proto := strings.ToLower(strings.TrimSpace(ib.Protocol))
	netType := strings.ToLower(strings.TrimSpace(ib.StreamSettings.Network))
	if netType == "" {
		netType = "tcp"
	}
	sec := strings.ToLower(strings.TrimSpace(ib.StreamSettings.Security))
	if sec == "" {
		sec = "none"
	}

	switch proto {
	case "vless":
		q := url.Values{}
		q.Set("type", netType)
		q.Set("encryption", "none")
		appendTransportQuery(q, netType, ib.StreamSettings)
		appendSecurityQuery(q, sec, ib.StreamSettings)
		if client.Flow != "" && netType == "tcp" && (sec == "reality" || sec == "tls") {
			q.Set("flow", client.Flow)
		}
		return fmt.Sprintf("vless://%s@%s?%s#%s",
			client.UUID, hostPort, q.Encode(), url.PathEscape(remark))

	case "trojan":
		q := url.Values{}
		q.Set("type", netType)
		appendTransportQuery(q, netType, ib.StreamSettings)
		appendSecurityQuery(q, sec, ib.StreamSettings)
		return fmt.Sprintf("trojan://%s@%s?%s#%s",
			url.PathEscape(client.Password), hostPort, q.Encode(), url.PathEscape(remark))

	case "vmess":
		payload := map[string]any{
			"v":    "2",
			"ps":   remark,
			"add":  host,
			"port": strconv.Itoa(port),
			"id":   client.UUID,
			"aid":  "0",
			"scy":  "auto",
			"net":  netType,
			"type": "none",
			"host": "",
			"path": "",
			"tls":  "",
		}
		switch netType {
		case "ws":
			if ib.StreamSettings.WSSettings != nil {
				payload["path"] = ib.StreamSettings.WSSettings.Path
				payload["host"] = ib.StreamSettings.WSSettings.Host
			}
		case "grpc":
			if ib.StreamSettings.GRPCSettings != nil {
				payload["path"] = ib.StreamSettings.GRPCSettings.ServiceName
				if ib.StreamSettings.GRPCSettings.MultiMode {
					payload["type"] = "multi"
				} else {
					payload["type"] = "gun"
				}
			}
		case "xhttp":
			if ib.StreamSettings.XHTTPSettings != nil {
				payload["path"] = ib.StreamSettings.XHTTPSettings.Path
				payload["host"] = ib.StreamSettings.XHTTPSettings.Host
				if ib.StreamSettings.XHTTPSettings.Mode != "" {
					payload["type"] = ib.StreamSettings.XHTTPSettings.Mode
				}
			}
		case "httpupgrade":
			if ib.StreamSettings.HTTPUpgradeSettings != nil {
				payload["path"] = ib.StreamSettings.HTTPUpgradeSettings.Path
				payload["host"] = ib.StreamSettings.HTTPUpgradeSettings.Host
			}
		}
		if sec == "tls" {
			payload["tls"] = "tls"
			if ib.StreamSettings.TLSSettings != nil {
				if ib.StreamSettings.TLSSettings.ServerName != "" {
					payload["sni"] = ib.StreamSettings.TLSSettings.ServerName
				}
				if len(ib.StreamSettings.TLSSettings.ALPN) > 0 {
					payload["alpn"] = strings.Join(ib.StreamSettings.TLSSettings.ALPN, ",")
				}
			}
		} else if sec == "reality" {
			payload["tls"] = "reality"
			if ib.StreamSettings.RealitySettings != nil && len(ib.StreamSettings.RealitySettings.ServerNames) > 0 {
				payload["sni"] = ib.StreamSettings.RealitySettings.ServerNames[0]
			}
		}
		raw, _ := json.Marshal(payload)
		return "vmess://" + base64.StdEncoding.EncodeToString(raw)

	case "shadowsocks":
		method := strings.TrimSpace(ib.Method)
		if method == "" {
			method = "2022-blake3-aes-128-gcm"
		}
		credPass := strings.TrimSpace(client.Password)
		if IsSS2022Method(method) && strings.TrimSpace(ib.Password) != "" && credPass != "" {
			credPass = strings.TrimSpace(ib.Password) + ":" + credPass
		} else if credPass == "" {
			credPass = strings.TrimSpace(ib.Password)
		}
		userInfo := base64.RawURLEncoding.EncodeToString([]byte(method + ":" + credPass))
		return fmt.Sprintf("ss://%s@%s#%s", userInfo, hostPort, url.PathEscape(remark))

	default:
		return ""
	}
}

func appendTransportQuery(q url.Values, netType string, stream protocol.StreamSettings) {
	switch netType {
	case "ws":
		if stream.WSSettings != nil {
			if stream.WSSettings.Path != "" {
				q.Set("path", stream.WSSettings.Path)
			}
			if stream.WSSettings.Host != "" {
				q.Set("host", stream.WSSettings.Host)
			}
		}
	case "grpc":
		if stream.GRPCSettings != nil {
			if stream.GRPCSettings.ServiceName != "" {
				q.Set("serviceName", stream.GRPCSettings.ServiceName)
			}
			if stream.GRPCSettings.MultiMode {
				q.Set("mode", "multi")
			} else {
				q.Set("mode", "gun")
			}
		}
	case "xhttp":
		if stream.XHTTPSettings != nil {
			if stream.XHTTPSettings.Path != "" {
				q.Set("path", stream.XHTTPSettings.Path)
			}
			if stream.XHTTPSettings.Host != "" {
				q.Set("host", stream.XHTTPSettings.Host)
			}
			if stream.XHTTPSettings.Mode != "" {
				q.Set("mode", stream.XHTTPSettings.Mode)
			}
		}
	case "httpupgrade":
		if stream.HTTPUpgradeSettings != nil {
			if stream.HTTPUpgradeSettings.Path != "" {
				q.Set("path", stream.HTTPUpgradeSettings.Path)
			}
			if stream.HTTPUpgradeSettings.Host != "" {
				q.Set("host", stream.HTTPUpgradeSettings.Host)
			}
		}
	}
}

func appendSecurityQuery(q url.Values, sec string, stream protocol.StreamSettings) {
	q.Set("security", sec)
	switch sec {
	case "tls":
		if stream.TLSSettings != nil {
			if stream.TLSSettings.ServerName != "" {
				q.Set("sni", stream.TLSSettings.ServerName)
			}
			if len(stream.TLSSettings.ALPN) > 0 {
				q.Set("alpn", strings.Join(stream.TLSSettings.ALPN, ","))
			}
			if strings.TrimSpace(stream.TLSSettings.Fingerprint) != "" {
				q.Set("fp", strings.TrimSpace(stream.TLSSettings.Fingerprint))
			}
		}
	case "reality":
		if stream.RealitySettings != nil {
			r := stream.RealitySettings
			if r.PublicKey != "" {
				q.Set("pbk", r.PublicKey)
			}
			fp := r.Fingerprint
			if fp == "" {
				fp = "chrome"
			}
			q.Set("fp", fp)
			if len(r.ServerNames) > 0 && r.ServerNames[0] != "" {
				q.Set("sni", r.ServerNames[0])
			}
			if len(r.ShortIds) > 0 && r.ShortIds[0] != "" {
				q.Set("sid", r.ShortIds[0])
			}
			if r.SpiderX != "" {
				q.Set("spx", r.SpiderX)
			}
		}
	}
}

// RenderXrayConfig produces a complete Xray-core JSON configuration using the current time.
func RenderXrayConfig(
	inbounds []protocol.InboundSpec,
	outbounds []protocol.OutboundSpec,
	rules []protocol.RoutingRuleSpec,
) (string, error) {
	return RenderXrayConfigFull(inbounds, outbounds, rules, nil, nil, time.Now().UnixMilli())
}

// RenderXrayConfigAt produces a complete Xray-core JSON configuration evaluated at nowMs,
// automatically filtering disabled/expired clients and injecting stats, policy, and local API inbound.
func RenderXrayConfigAt(
	inbounds []protocol.InboundSpec,
	outbounds []protocol.OutboundSpec,
	rules []protocol.RoutingRuleSpec,
	nowMs int64,
) (string, error) {
	return RenderXrayConfigFull(inbounds, outbounds, rules, nil, nil, nowMs)
}

// RenderXrayConfigFull produces a complete Xray-core JSON configuration including balancers and observatory settings.
func RenderXrayConfigFull(
	inbounds []protocol.InboundSpec,
	outbounds []protocol.OutboundSpec,
	rules []protocol.RoutingRuleSpec,
	balancers []protocol.BalancerSpec,
	observatory *protocol.ObservatoryConfig,
	nowMs int64,
) (string, error) {
	// Always include local dokodemo-door API inbound on 127.0.0.1:10085 for stats/handler gRPC
	renderedInbounds := make([]map[string]any, 0, len(inbounds)+1)
	renderedInbounds = append(renderedInbounds, map[string]any{
		"tag":      "api",
		"listen":   "127.0.0.1",
		"port":     10085,
		"protocol": "dokodemo-door",
		"settings": map[string]any{
			"address": "127.0.0.1",
		},
	})

	for _, ib := range inbounds {
		if !ib.Enabled {
			continue
		}
		if ib.ExpiryTime > 0 && ib.ExpiryTime <= nowMs {
			continue
		}
		if ib.TotalGB > 0 && (ib.Up+ib.Down) >= ib.TotalGB {
			continue
		}
		active := ActiveClients(ib, nowMs)
		if len(active) == 0 {
			continue
		}

		listen := ib.Listen
		if listen == "" {
			listen = "0.0.0.0"
		}
		proto := strings.ToLower(strings.TrimSpace(ib.Protocol))
		if proto == "hysteria2" || proto == "tuic" {
			continue
		}
		settings := buildInboundSettings(proto, ib, active)
		if settings == nil {
			continue
		}

		entry := map[string]any{
			"tag":      ib.Tag,
			"listen":   listen,
			"port":     ib.Port,
			"protocol": proto,
			"settings": settings,
		}

		if proto != "shadowsocks" {
			entry["streamSettings"] = buildStreamSettings(ib.StreamSettings)
		}

		sniffingDest := ib.Sniffing.DestOverride
		if len(sniffingDest) == 0 {
			sniffingDest = DefaultSniffingDestOverride
		}
		entry["sniffing"] = map[string]any{
			"enabled":      ib.Sniffing.Enabled,
			"destOverride": sniffingDest,
		}

		renderedInbounds = append(renderedInbounds, entry)
	}

	// Merge outbounds: ensure direct (freedom) & blocked (blackhole) exist,
	// and place explicit IsDefault outbound (or freedom) first so Xray uses it as default.
	mergedOutbounds := make([]protocol.OutboundSpec, 0, len(outbounds)+2)
	hasDirect := false
	hasBlocked := false
	for _, ob := range outbounds {
		if ob.Tag == "direct" || strings.EqualFold(ob.Protocol, "freedom") {
			hasDirect = true
		}
		if ob.Tag == "blocked" || strings.EqualFold(ob.Protocol, "blackhole") {
			hasBlocked = true
		}
		mergedOutbounds = append(mergedOutbounds, ob)
	}
	if !hasDirect {
		mergedOutbounds = append(mergedOutbounds, protocol.OutboundSpec{
			ID:       "ob-direct",
			Tag:      "direct",
			Remark:   "Direct Freedom",
			Protocol: "freedom",
		})
	}
	if !hasBlocked {
		mergedOutbounds = append(mergedOutbounds, protocol.OutboundSpec{
			ID:       "ob-blocked",
			Tag:      "blocked",
			Remark:   "Blackhole",
			Protocol: "blackhole",
		})
	}

	// Determine primary index (IsDefault takes priority; otherwise first freedom outbound)
	primaryIdx := -1
	for i, ob := range mergedOutbounds {
		if ob.IsDefault {
			primaryIdx = i
			break
		}
	}
	if primaryIdx < 0 {
		for i, ob := range mergedOutbounds {
			if strings.EqualFold(ob.Protocol, "freedom") {
				primaryIdx = i
				break
			}
		}
	}
	if primaryIdx > 0 {
		primary := mergedOutbounds[primaryIdx]
		mergedOutbounds = append(
			[]protocol.OutboundSpec{primary},
			append(mergedOutbounds[:primaryIdx], mergedOutbounds[primaryIdx+1:]...)...,
		)
	}

	renderedOutbounds := make([]map[string]any, 0, len(mergedOutbounds))
	for _, ob := range mergedOutbounds {
		entry := map[string]any{
			"tag":      ob.Tag,
			"protocol": ob.Protocol,
		}
		var settingsCopy map[string]any
		if len(ob.Settings) > 0 {
			settingsCopy = make(map[string]any, len(ob.Settings)+1)
			for k, v := range ob.Settings {
				settingsCopy[k] = v
			}
		}
		if strings.EqualFold(ob.Protocol, "freedom") {
			if ds := xrayFreedomDomainStrategy(ob.DomainStrategy); ds != "" {
				if settingsCopy == nil {
					settingsCopy = make(map[string]any, 1)
				}
				settingsCopy["domainStrategy"] = ds
			}
		}
		if len(settingsCopy) > 0 {
			entry["settings"] = settingsCopy
		}
		if ob.StreamSettings != nil {
			entry["streamSettings"] = BuildOutboundStreamSettings(ob.StreamSettings)
		}
		renderedOutbounds = append(renderedOutbounds, entry)
	}

	validBalancerTags := make(map[string]bool)
	renderedBalancers := make([]map[string]any, 0, len(balancers))
	var balancerSelectors []string
	selectorSeen := make(map[string]bool)
	hasLeastPing := false
	hasLeastLoad := false
	for _, b := range balancers {
		if !b.Enabled || strings.TrimSpace(b.Tag) == "" || len(b.Selector) == 0 {
			continue
		}
		strategy := strings.TrimSpace(b.Strategy)
		if strategy == "" {
			strategy = "random"
		}
		if strategy == "leastPing" {
			hasLeastPing = true
		} else if strategy == "leastLoad" {
			hasLeastLoad = true
		}
		validBalancerTags[b.Tag] = true
		item := map[string]any{
			"tag":      b.Tag,
			"selector": b.Selector,
			"strategy": map[string]any{"type": strategy},
		}
		if fb := strings.TrimSpace(b.FallbackTag); fb != "" && fb != b.Tag {
			item["fallbackTag"] = fb
		}
		renderedBalancers = append(renderedBalancers, item)
		for _, sel := range b.Selector {
			s := strings.TrimSpace(sel)
			if s != "" && !selectorSeen[s] {
				selectorSeen[s] = true
				balancerSelectors = append(balancerSelectors, s)
			}
		}
	}

	// API routing rule must come first so 127.0.0.1:10085 routes to Xray API service
	renderedRules := make([]map[string]any, 0, len(rules)+2)
	renderedRules = append(renderedRules, map[string]any{
		"type":        "field",
		"inboundTag":  []string{"api"},
		"outboundTag": "api",
	})
	if len(rules) == 0 {
		renderedRules = append(renderedRules, map[string]any{
			"type":        "field",
			"ip":          []string{"geoip:private"},
			"outboundTag": "blocked",
		})
	} else {
		for _, r := range rules {
			if !r.Enabled {
				continue
			}
			ruleType := r.Type
			if ruleType == "" {
				ruleType = "field"
			}
			entry := map[string]any{
				"type": ruleType,
			}
			if bTag := strings.TrimSpace(r.BalancerTag); bTag != "" && validBalancerTags[bTag] {
				entry["balancerTag"] = bTag
			} else if strings.TrimSpace(r.OutboundTag) != "" {
				entry["outboundTag"] = strings.TrimSpace(r.OutboundTag)
			} else {
				continue
			}
			if len(r.Domain) > 0 {
				entry["domain"] = r.Domain
			}
			if len(r.IP) > 0 {
				entry["ip"] = r.IP
			}
			if strings.TrimSpace(r.Port) != "" {
				entry["port"] = strings.TrimSpace(r.Port)
			}
			if strings.TrimSpace(r.Network) != "" {
				entry["network"] = strings.TrimSpace(r.Network)
			}
			if len(r.InboundTag) > 0 {
				entry["inboundTag"] = r.InboundTag
			}
			if len(r.Protocol) > 0 {
				entry["protocol"] = r.Protocol
			}
			renderedRules = append(renderedRules, entry)
		}
	}

	routingCfg := map[string]any{
		"domainStrategy": "AsIs",
		"rules":          renderedRules,
	}
	if len(renderedBalancers) > 0 {
		routingCfg["balancers"] = renderedBalancers
	}

	cfg := map[string]any{
		"log": map[string]any{
			"loglevel": "warning",
		},
		"stats": map[string]any{},
		"api": map[string]any{
			"tag":      "api",
			"services": []string{"HandlerService", "StatsService"},
		},
		"policy": map[string]any{
			"levels": map[string]any{
				"0": map[string]any{
					"statsUserUplink":   true,
					"statsUserDownlink": true,
					"statsUserOnline":   true,
				},
			},
			"system": map[string]any{
				"statsInboundUplink":    true,
				"statsInboundDownlink":  true,
				"statsOutboundUplink":   true,
				"statsOutboundDownlink": true,
			},
		},
		"inbounds":  renderedInbounds,
		"outbounds": renderedOutbounds,
		"routing":   routingCfg,
	}

	subjects := balancerSelectors
	if observatory != nil && len(observatory.SubjectSelector) > 0 {
		subjects = observatory.SubjectSelector
	}
	probeURL := "https://www.gstatic.com/generate_204"
	probeInterval := "1m"
	enableConcurrency := false
	if observatory != nil {
		if strings.TrimSpace(observatory.ProbeURL) != "" {
			probeURL = strings.TrimSpace(observatory.ProbeURL)
		}
		if strings.TrimSpace(observatory.ProbeInterval) != "" {
			probeInterval = strings.TrimSpace(observatory.ProbeInterval)
		}
		enableConcurrency = observatory.EnableConcurrency
	}
	if hasLeastLoad && len(subjects) > 0 {
		cfg["burstObservatory"] = map[string]any{
			"subjectSelector": subjects,
			"pingConfig": map[string]any{
				"destination": probeURL,
				"interval":    probeInterval,
				"sampling":    3,
				"timeout":     "5s",
			},
		}
	} else if ((observatory != nil && observatory.Enabled) || hasLeastPing) && len(subjects) > 0 {
		cfg["observatory"] = map[string]any{
			"subjectSelector":   subjects,
			"probeUrl":          probeURL,
			"probeInterval":     probeInterval,
			"enableConcurrency": enableConcurrency,
		}
	}

	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return "", err
	}
	return string(data), nil
}

func buildInboundSettings(proto string, ib protocol.InboundSpec, active []protocol.ClientSpec) map[string]any {
	switch proto {
	case "vless":
		clients := make([]map[string]any, 0, len(active))
		for _, c := range active {
			item := map[string]any{
				"id":    c.UUID,
				"email": c.Email,
			}
			if c.Flow != "" && strings.ToLower(ib.StreamSettings.Network) == "tcp" {
				item["flow"] = c.Flow
			}
			clients = append(clients, item)
		}
		return map[string]any{
			"clients":    clients,
			"decryption": "none",
		}

	case "vmess":
		clients := make([]map[string]any, 0, len(active))
		for _, c := range active {
			clients = append(clients, map[string]any{
				"id":      c.UUID,
				"email":   c.Email,
				"alterId": 0,
			})
		}
		return map[string]any{
			"clients": clients,
		}

	case "trojan":
		clients := make([]map[string]any, 0, len(active))
		for _, c := range active {
			clients = append(clients, map[string]any{
				"password": c.Password,
				"email":    c.Email,
			})
		}
		return map[string]any{
			"clients": clients,
		}

	case "shadowsocks":
		method := strings.TrimSpace(ib.Method)
		if method == "" {
			method = "2022-blake3-aes-128-gcm"
		}
		clients := make([]map[string]any, 0, len(active))
		for _, c := range active {
			clients = append(clients, map[string]any{
				"password": c.Password,
				"email":    c.Email,
				"method":   method,
			})
		}
		settings := map[string]any{
			"method":  method,
			"network": "tcp,udp",
			"clients": clients,
		}
		if strings.TrimSpace(ib.Password) != "" {
			settings["password"] = strings.TrimSpace(ib.Password)
		}
		return settings

	default:
		return nil
	}
}

func buildStreamSettings(stream protocol.StreamSettings) map[string]any {
	netType := strings.ToLower(strings.TrimSpace(stream.Network))
	if netType == "" {
		netType = "tcp"
	}
	sec := strings.ToLower(strings.TrimSpace(stream.Security))
	if sec == "" {
		sec = "none"
	}

	out := map[string]any{
		"network":  netType,
		"security": sec,
	}

	switch netType {
	case "ws":
		ws := map[string]any{"path": "/"}
		if stream.WSSettings != nil {
			if stream.WSSettings.Path != "" {
				ws["path"] = stream.WSSettings.Path
			}
			if stream.WSSettings.Host != "" {
				ws["host"] = stream.WSSettings.Host
				ws["headers"] = map[string]any{"Host": stream.WSSettings.Host}
			}
		}
		out["wsSettings"] = ws

	case "grpc":
		grpc := map[string]any{"serviceName": ""}
		if stream.GRPCSettings != nil {
			grpc["serviceName"] = stream.GRPCSettings.ServiceName
			grpc["multiMode"] = stream.GRPCSettings.MultiMode
		}
		out["grpcSettings"] = grpc

	case "xhttp":
		xhttp := map[string]any{
			"path": "/",
			"mode": "auto",
		}
		if stream.XHTTPSettings != nil {
			if stream.XHTTPSettings.Path != "" {
				xhttp["path"] = stream.XHTTPSettings.Path
			}
			if stream.XHTTPSettings.Host != "" {
				xhttp["host"] = stream.XHTTPSettings.Host
			}
			if stream.XHTTPSettings.Mode != "" {
				xhttp["mode"] = stream.XHTTPSettings.Mode
			}
		}
		out["xhttpSettings"] = xhttp

	case "httpupgrade":
		hu := map[string]any{
			"path": "/",
		}
		if stream.HTTPUpgradeSettings != nil {
			if stream.HTTPUpgradeSettings.Path != "" {
				hu["path"] = stream.HTTPUpgradeSettings.Path
			}
			if stream.HTTPUpgradeSettings.Host != "" {
				hu["host"] = stream.HTTPUpgradeSettings.Host
			}
		}
		out["httpupgradeSettings"] = hu
	}

	switch sec {
	case "tls":
		tlsCfg := map[string]any{}
		if stream.TLSSettings != nil {
			if stream.TLSSettings.ServerName != "" {
				tlsCfg["serverName"] = stream.TLSSettings.ServerName
			}
			if len(stream.TLSSettings.ALPN) > 0 {
				tlsCfg["alpn"] = stream.TLSSettings.ALPN
			}
			if stream.TLSSettings.CertFile != "" && stream.TLSSettings.KeyFile != "" {
				tlsCfg["certificates"] = []map[string]any{
					{
						"certificateFile": stream.TLSSettings.CertFile,
						"keyFile":         stream.TLSSettings.KeyFile,
					},
				}
			}
		}
		out["tlsSettings"] = tlsCfg

	case "reality":
		r := stream.RealitySettings
		if r == nil {
			r = &protocol.RealitySettings{}
		}
		serverNames := r.ServerNames
		if len(serverNames) == 0 {
			serverNames = []string{"www.microsoft.com"}
		}
		dest := r.Dest
		if dest == "" {
			dest = serverNames[0] + ":443"
		}
		shortIds := r.ShortIds
		if len(shortIds) == 0 {
			shortIds = []string{""}
		}
		out["realitySettings"] = map[string]any{
			"show":        false,
			"dest":        dest,
			"xver":        0,
			"serverNames": serverNames,
			"privateKey":  r.PrivateKey,
			"shortIds":    shortIds,
		}
	}

	return out
}
