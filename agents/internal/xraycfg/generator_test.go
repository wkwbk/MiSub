package xraycfg

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"

	"github.com/misub/agents/internal/protocol"
)

func TestRenderXHTTPRealityAndClientFiltering(t *testing.T) {
	uuidActive, _ := GenerateUUIDv4()
	uuidDisabled, _ := GenerateUUIDv4()
	uuidExpired, _ := GenerateUUIDv4()
	priv, pub, err := GenerateRealityKeyPair()
	if err != nil {
		t.Fatalf("GenerateRealityKeyPair failed: %v", err)
	}
	sid, _ := GenerateShortID()

	nowMs := int64(1_700_000_000_000)

	ib := protocol.InboundSpec{
		ID:       "ib-xhttp",
		WorkerID: "wk-1",
		Tag:      "vless-xhttp-443",
		Remark:   "JP-XHTTP",
		Protocol: "vless",
		Listen:   "0.0.0.0",
		Port:     443,
		Enabled:  true,
		StreamSettings: protocol.StreamSettings{
			Network:  "xhttp",
			Security: "reality",
			XHTTPSettings: &protocol.XHTTPSettings{
				Path: "/xhttp-path",
				Host: "cdn.example.com",
				Mode: "packet-up",
			},
			RealitySettings: &protocol.RealitySettings{
				Dest:        "www.microsoft.com:443",
				ServerNames: []string{"www.microsoft.com"},
				PrivateKey:  priv,
				PublicKey:   pub,
				ShortIds:    []string{sid},
				Fingerprint: "chrome",
				SpiderX:     "/",
			},
		},
		Sniffing: protocol.SniffingSettings{
			Enabled:      true,
			DestOverride: DefaultSniffingDestOverride,
		},
		Clients: []protocol.ClientSpec{
			{ID: "c1", Email: "alice", UUID: uuidActive, Enable: true, ExpiryTime: nowMs + 60_000, SubSync: true},
			{ID: "c2", Email: "bob-off", UUID: uuidDisabled, Enable: false, ExpiryTime: 0, SubSync: true},
			{ID: "c3", Email: "carol-exp", UUID: uuidExpired, Enable: true, ExpiryTime: nowMs - 1, SubSync: true},
		},
	}

	link := BuildClientShareLink(ib, ib.Clients[0], "jp.example.com")
	for _, mustContain := range []string{
		"vless://" + uuidActive + "@jp.example.com:443?",
		"type=xhttp",
		"security=reality",
		"pbk=" + pub,
		"sid=" + sid,
		"sni=www.microsoft.com",
		"fp=chrome",
		"mode=packet-up",
		"path=%2Fxhttp-path",
		"host=cdn.example.com",
		"#alice",
	} {
		if !strings.Contains(link, mustContain) {
			t.Fatalf("share link missing %q: %s", mustContain, link)
		}
	}

	cfgStr, err := RenderXrayConfigAt([]protocol.InboundSpec{ib}, nil, nil, nowMs)
	if err != nil {
		t.Fatalf("RenderXrayConfigAt failed: %v", err)
	}

	var parsed map[string]any
	if err := json.Unmarshal([]byte(cfgStr), &parsed); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}

	// Verify stats, policy, and api injection
	if _, ok := parsed["stats"]; !ok {
		t.Fatal("missing stats block")
	}
	if _, ok := parsed["policy"]; !ok {
		t.Fatal("missing policy block")
	}
	if _, ok := parsed["api"]; !ok {
		t.Fatal("missing api block")
	}

	inbounds := parsed["inbounds"].([]any)
	if len(inbounds) != 2 {
		t.Fatalf("expected 2 inbounds (api + vless), got %d", len(inbounds))
	}
	apiIb := inbounds[0].(map[string]any)
	if apiIb["tag"] != "api" || apiIb["protocol"] != "dokodemo-door" {
		t.Fatalf("unexpected api inbound: %#v", apiIb)
	}

	vlessIb := inbounds[1].(map[string]any)
	settings := vlessIb["settings"].(map[string]any)
	clients := settings["clients"].([]any)
	if len(clients) != 1 {
		t.Fatalf("expected 1 active client (disabled & expired filtered), got %d", len(clients))
	}
	if clients[0].(map[string]any)["email"] != "alice" {
		t.Fatalf("expected active client alice, got %#v", clients[0])
	}

	stream := vlessIb["streamSettings"].(map[string]any)
	if stream["network"] != "xhttp" || stream["security"] != "reality" {
		t.Fatalf("unexpected streamSettings: %#v", stream)
	}
	xhttp := stream["xhttpSettings"].(map[string]any)
	if xhttp["mode"] != "packet-up" || xhttp["path"] != "/xhttp-path" {
		t.Fatalf("unexpected xhttpSettings: %#v", xhttp)
	}
}

func TestRenderWSTLSAndShadowsocks2022(t *testing.T) {
	wsIb := protocol.InboundSpec{
		ID:       "ib-ws",
		WorkerID: "wk-1",
		Tag:      "trojan-ws-443",
		Remark:   "SG-WS",
		Protocol: "trojan",
		Listen:   "0.0.0.0",
		Port:     443,
		Enabled:  true,
		StreamSettings: protocol.StreamSettings{
			Network:  "ws",
			Security: "tls",
			WSSettings: &protocol.WSSettings{
				Path: "/ws-trojan",
				Host: "sg.example.com",
			},
			TLSSettings: &protocol.TLSSettings{
				ServerName: "sg.example.com",
				ALPN:       []string{"h2", "http/1.1"},
				CertFile:   "/etc/ssl/cert.pem",
				KeyFile:    "/etc/ssl/key.pem",
			},
		},
		Sniffing: protocol.SniffingSettings{Enabled: true},
		Clients: []protocol.ClientSpec{
			{ID: "tc1", Email: "sg-user", Password: "secret-pass", Enable: true, SubSync: true},
		},
	}

	wsLink := BuildClientShareLink(wsIb, wsIb.Clients[0], "sg.example.com")
	for _, part := range []string{"trojan://secret-pass@sg.example.com:443?", "type=ws", "security=tls", "sni=sg.example.com", "path=%2Fws-trojan"} {
		if !strings.Contains(wsLink, part) {
			t.Fatalf("trojan ws+tls link missing %q: %s", part, wsLink)
		}
	}

	serverPwd, _ := GenerateSSPassword("2022-blake3-aes-128-gcm")
	clientPwd, _ := GenerateSSPassword("2022-blake3-aes-128-gcm")
	ssIb := protocol.InboundSpec{
		ID:       "ib-ss",
		WorkerID: "wk-1",
		Tag:      "ss-2022-8388",
		Remark:   "US-SS2022",
		Protocol: "shadowsocks",
		Listen:   "0.0.0.0",
		Port:     8388,
		Enabled:  true,
		Method:   "2022-blake3-aes-128-gcm",
		Password: serverPwd,
		Sniffing: protocol.SniffingSettings{Enabled: true},
		Clients: []protocol.ClientSpec{
			{ID: "sc1", Email: "us-user", Password: clientPwd, Enable: true, SubSync: true},
		},
	}

	ssLink := BuildClientShareLink(ssIb, ssIb.Clients[0], "us.example.com")
	expectedUserInfo := base64.RawURLEncoding.EncodeToString([]byte("2022-blake3-aes-128-gcm:" + serverPwd + ":" + clientPwd))
	if !strings.HasPrefix(ssLink, "ss://"+expectedUserInfo+"@us.example.com:8388#us-user") {
		t.Fatalf("unexpected ss2022 share link: %s", ssLink)
	}

	cfgStr, err := RenderXrayConfig([]protocol.InboundSpec{wsIb, ssIb}, nil, nil)
	if err != nil {
		t.Fatalf("RenderXrayConfig failed: %v", err)
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(cfgStr), &parsed); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}
	inbounds := parsed["inbounds"].([]any)
	if len(inbounds) != 3 {
		t.Fatalf("expected 3 inbounds (api + trojan + ss), got %d", len(inbounds))
	}
}

func TestImportOutboundAndRoutingMerge(t *testing.T) {
	uri := "vless://11111111-1111-1111-1111-111111111111@exit.example.com:443?type=tcp&security=reality&pbk=PUBKEY123&sid=abcd&sni=www.apple.com&fp=chrome&flow=xtls-rprx-vision#US-Exit"
	ob, err := ImportOutboundFromURI(uri, "us-exit", "US Exit")
	if err != nil {
		t.Fatalf("ImportOutboundFromURI failed: %v", err)
	}
	ob.IsDefault = true

	warpOb := BuildWireGuardOutbound("warp-out", "WARP", "privkey", "172.16.0.2/32", "peerpub", "engage.cloudflareclient.com:2408", []int{1, 2, 3}, 1280)

	rules := []protocol.RoutingRuleSpec{
		{
			ID:          "r1",
			Remark:      "Block BT",
			Enabled:     true,
			Type:        "field",
			Protocol:    []string{"bittorrent"},
			OutboundTag: "blocked",
		},
		{
			ID:          "r2",
			Remark:      "OpenAI via WARP",
			Enabled:     true,
			Type:        "field",
			Domain:      []string{"geosite:openai"},
			OutboundTag: "warp-out",
		},
		{
			ID:          "r3",
			Remark:      "Disabled rule",
			Enabled:     false,
			Type:        "field",
			Domain:      []string{"example.com"},
			OutboundTag: "blocked",
		},
	}

	cfgStr, err := RenderXrayConfig(nil, []protocol.OutboundSpec{*ob, warpOb}, rules)
	if err != nil {
		t.Fatalf("RenderXrayConfig failed: %v", err)
	}

	var parsed map[string]any
	if err := json.Unmarshal([]byte(cfgStr), &parsed); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}

	outs := parsed["outbounds"].([]any)
	if len(outs) != 4 {
		t.Fatalf("expected 4 outbounds (us-exit, warp-out, direct, blocked), got %d", len(outs))
	}
	firstOut := outs[0].(map[string]any)
	if firstOut["tag"] != "us-exit" {
		t.Fatalf("expected default outbound us-exit to be first, got %v", firstOut["tag"])
	}
	stream := firstOut["streamSettings"].(map[string]any)
	reality := stream["realitySettings"].(map[string]any)
	if reality["serverName"] != "www.apple.com" || reality["publicKey"] != "PUBKEY123" || reality["shortId"] != "abcd" {
		t.Fatalf("unexpected client-side outbound realitySettings: %#v", reality)
	}

	routing := parsed["routing"].(map[string]any)
	rList := routing["rules"].([]any)
	// api + r1 + r2 (r3 disabled)
	if len(rList) != 3 {
		t.Fatalf("expected 3 active routing rules (api + r1 + r2), got %d", len(rList))
	}
}
