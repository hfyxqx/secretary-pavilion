// secretary-pavilion-tsnet: 把本地代理端口桥接进 Tailscale 网络（tsnet 内置，无需系统客户端）
// 两种运行模式（TSNET_MODE）：
//   expose（默认，电脑侧）：监听 tailnet :TSNET_PORT -> 转发到本机 TSNET_TARGET
//   client（手机侧）：监听本机 TSNET_LOCAL_HOST:TSNET_LOCAL_PORT -> 经 tailnet 拨号 TSNET_REMOTE_HOST:TSNET_REMOTE_PORT
// 输出协议（stdout，逐行）：
//   AUTH_URL:<url>      需要登录时输出登录链接
//   READY:{"ip":"...","dnsName":"..."}  加入 tailnet 且监听就绪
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
	"sync/atomic"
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

func envTruthy(key string) bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv(key)))
	return v != "" && v != "0" && v != "false" && v != "no"
}

func waitStop(ctx context.Context) {
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, os.Interrupt, syscall.SIGTERM)
	select {
	case <-ch:
	case <-ctx.Done():
	}
}

func main() {
	mode := strings.ToLower(strings.TrimSpace(envOr("TSNET_MODE", "expose")))
	hostname := envOr("TSNET_HOSTNAME", "secretary-pavilion")
	stateDir := envOr("TSNET_DIR", "data/tsnet")

	_ = os.MkdirAll(stateDir, 0o700)

	var stdinClosed atomic.Bool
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
	// Android proot/容器里默认的 netns 网卡拨号器会卡住控制面连接；client 模式改用普通拨号器。
	if mode == "client" {
		s.SystemDial = (&net.Dialer{Timeout: 10 * time.Second}).DialContext
	}
	defer s.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	if envTruthy("TSNET_EXIT_ON_STDIN_EOF") {
		go func() {
			_, _ = io.Copy(io.Discard, os.Stdin)
			stdinClosed.Store(true)
			cancel()
		}()
	}

	st, err := s.Up(ctx)
	if err != nil {
		if stdinClosed.Load() {
			emit("BYE:stdin-eof")
			return
		}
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

	switch mode {
	case "client":
		runClient(ctx, s, info)
	default:
		runExpose(ctx, s, info)
	}
}

func runExpose(ctx context.Context, s *tsnet.Server, info map[string]string) {
	target := envOr("TSNET_TARGET", "127.0.0.1:18787")
	listenPort := envOr("TSNET_PORT", "18787")

	ln, err := s.Listen("tcp", ":"+listenPort)
	if err != nil {
		emit("ERROR:listen " + err.Error())
		os.Exit(1)
	}
	defer ln.Close()

	b, _ := json.Marshal(info)
	emit("READY:" + string(b))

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
	waitStop(ctx)
}

func runClient(ctx context.Context, s *tsnet.Server, info map[string]string) {
	remoteHost := strings.TrimSpace(os.Getenv("TSNET_REMOTE_HOST"))
	if remoteHost == "" {
		emit("ERROR:missing TSNET_REMOTE_HOST")
		os.Exit(1)
	}
	remotePort := envOr("TSNET_REMOTE_PORT", "18787")
	localHost := envOr("TSNET_LOCAL_HOST", "127.0.0.1")
	localPort := envOr("TSNET_LOCAL_PORT", "18787")
	remoteTarget := net.JoinHostPort(remoteHost, remotePort)
	localAddr := net.JoinHostPort(localHost, localPort)

	ln, err := net.Listen("tcp", localAddr)
	if err != nil {
		emit("ERROR:listen " + err.Error())
		os.Exit(1)
	}
	defer ln.Close()

	b, _ := json.Marshal(info)
	emit("READY:" + string(b))

	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go dialBridge(ctx, s, conn, remoteTarget)
		}
	}()

	log.Printf("tsnet mobile bridge ready: %s -> tailnet %s", localAddr, remoteTarget)
	waitStop(ctx)
}

func dialBridge(ctx context.Context, s *tsnet.Server, in net.Conn, target string) {
	defer in.Close()
	out, err := s.Dial(ctx, "tcp", target)
	if err != nil {
		log.Printf("tsnet dial %s failed: %v", target, err)
		return
	}
	defer out.Close()
	pipe(in, out)
}

func bridge(in net.Conn, target string) {
	defer in.Close()
	out, err := net.DialTimeout("tcp", target, 5*time.Second)
	if err != nil {
		return
	}
	defer out.Close()
	pipe(in, out)
}

func pipe(a, b net.Conn) {
	done := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(a, b); done <- struct{}{} }()
	go func() { _, _ = io.Copy(b, a); done <- struct{}{} }()
	<-done
}
