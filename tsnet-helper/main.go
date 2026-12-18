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

	"tailscale.com/net/netns"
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
	// Android proot/容器里默认的 netns 网卡绑定（SO_MARK/SO_BINDTODEVICE）会被内核拒绝，
	// 控制面与 DERP/UDP 都会失败；client 模式关掉 netns 并改用普通系统拨号器。
	if mode == "client" {
		netns.SetEnabled(false)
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

	if fwdFile := strings.TrimSpace(os.Getenv("TSNET_FORWARDS_FILE")); fwdFile != "" {
		go serveForwards(ctx, s, fwdFile)
	}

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

type forwardSpec struct {
	Listen string `json:"listen"`
	Target string `json:"target"`
}

// serveForwards watches a JSON file and exposes local listeners that dial peers inside the tailnet.
func serveForwards(ctx context.Context, s *tsnet.Server, file string) {
	type fwd struct {
		ln     net.Listener
		target string
	}
	active := map[string]*fwd{}
	defer func() {
		for _, f := range active {
			_ = f.ln.Close()
		}
	}()
	for {
		if data, err := os.ReadFile(file); err == nil {
			var specs []forwardSpec
			if err := json.Unmarshal(data, &specs); err == nil {
				desired := map[string]string{}
				for _, sp := range specs {
					if sp.Listen != "" && sp.Target != "" {
						desired[sp.Listen] = sp.Target
					}
				}
				for k, f := range active {
					target, ok := desired[k]
					if !ok || f.target != target {
						_ = f.ln.Close()
						delete(active, k)
					}
				}
				for listen, target := range desired {
					if _, ok := active[listen]; ok {
						continue
					}
					ln, err := net.Listen("tcp", listen)
					if err != nil {
						log.Printf("forward listen %s failed: %v", listen, err)
						continue
					}
					active[listen] = &fwd{ln: ln, target: target}
					log.Printf("forward ready: %s -> tailnet %s", listen, target)
					go func(ln net.Listener, target string) {
						for {
							conn, err := ln.Accept()
							if err != nil {
								return
							}
							go dialTailnet(ctx, s, conn, target)
						}
					}(ln, target)
				}
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(2 * time.Second):
		}
	}
}

func dialTailnet(ctx context.Context, s *tsnet.Server, in net.Conn, target string) {
	defer in.Close()
	dctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	out, err := s.Dial(dctx, "tcp", target)
	if err != nil {
		log.Printf("forward dial %s failed: %v", target, err)
		return
	}
	defer out.Close()
	pipe(in, out)
}

func startReverseTunnel(s *tsnet.Server, port, target string) {
	ln, err := s.Listen("tcp", ":"+port)
	if err != nil {
		log.Printf("reverse tunnel listen :%s failed: %v", port, err)
		return
	}
	log.Printf("reverse tunnel ready: tailnet :%s -> %s", port, target)
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go bridge(conn, target)
		}
	}()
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

	if rp := strings.TrimSpace(os.Getenv("TSNET_REVERSE_PORT")); rp != "" {
		rt := envOr("TSNET_REVERSE_TARGET", "127.0.0.1:"+rp)
		startReverseTunnel(s, rp, rt)
	}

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
