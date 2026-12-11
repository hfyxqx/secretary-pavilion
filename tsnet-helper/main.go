// secretary-pavilion-tsnet: 把本地代理端口桥接进 Tailscale 网络（tsnet 内置，无需系统客户端）
// 输出协议（stdout，逐行）：
//   AUTH_URL:<url>      需要登录时输出登录链接
//   READY:{"ip":"...","dnsName":"..."}  加入 tailnet 完成
//   PING                每 10 秒心跳
//   ERROR:<msg>         致命错误
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/signal"
	"regexp"
	"strings"
	"syscall"
	"time"

	"tailscale.com/tsnet"
)

var loginURLRe = regexp.MustCompile(`https://login\.tailscale\.com/\S+`)

func emit(line string) {
	fmt.Println(line)
	_ = os.Stdout.Sync()
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func main() {
	hostname := envOr("TSNET_HOSTNAME", "secretary-pavilion")
	stateDir := envOr("TSNET_DIR", "data/tsnet")
	target := envOr("TSNET_TARGET", "127.0.0.1:18787")
	listenPort := envOr("TSNET_PORT", "18787")

	_ = os.MkdirAll(stateDir, 0o700)

	authURLSent := false
	s := &tsnet.Server{
		Hostname: hostname,
		Dir:      stateDir,
		AuthKey:  os.Getenv("TS_AUTHKEY"),
		Logf: func(format string, args ...any) {
			msg := fmt.Sprintf(format, args...)
			if !authURLSent {
				if m := loginURLRe.FindString(msg); m != "" {
					authURLSent = true
					emit("AUTH_URL:" + m)
				}
			}
			log.Printf("%s", msg)
		},
	}
	defer s.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	st, err := s.Up(ctx)
	if err != nil {
		emit("ERROR:" + err.Error())
		os.Exit(1)
	}

	info := map[string]string{"ip": "", "dnsName": ""}
	if st != nil && st.Self != nil {
		if ips := st.Self.TailscaleIPs; len(ips) > 0 {
			info["ip"] = ips[0].String()
		}
		info["dnsName"] = strings.TrimSuffix(st.Self.DNSName, ".")
	}
	b, _ := json.Marshal(info)
	emit("READY:" + string(b))

	ln, err := s.Listen("tcp", ":"+listenPort)
	if err != nil {
		emit("ERROR:listen " + err.Error())
		os.Exit(1)
	}
	defer ln.Close()

	go func() {
		t := time.NewTicker(10 * time.Second)
		defer t.Stop()
		for range t.C {
			emit("PING")
		}
	}()

	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go bridge(conn, target)
		}
	}()

	log.Printf("tsnet bridge ready: tailnet :%s -> %s", listenPort, target)

	ch := make(chan os.Signal, 1)
	signal.Notify(ch, os.Interrupt, syscall.SIGTERM)
	<-ch
}

func bridge(in net.Conn, target string) {
	defer in.Close()
	out, err := net.DialTimeout("tcp", target, 5*time.Second)
	if err != nil {
		return
	}
	defer out.Close()
	done := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(out, in); done <- struct{}{} }()
	go func() { _, _ = io.Copy(in, out); done <- struct{}{} }()
	<-done
}
