package autoresearch

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
)

func expandUserPath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	if strings.HasPrefix(p, "~/") || p == "~" {
		if home, err := os.UserHomeDir(); err == nil {
			if p == "~" {
				return home
			}
			return filepath.Join(home, p[2:])
		}
	}
	return p
}

func buildSSHAuthMethods(cfg RemoteNodeConfig) ([]ssh.AuthMethod, func(), error) {
	cleanup := func() {}
	switch cfg.AuthKind {
	case "secret_password":
		if cfg.SecretPlain == "" {
			return nil, cleanup, errors.New("缺少 SSH 密码")
		}
		pw := cfg.SecretPlain
		return []ssh.AuthMethod{
			ssh.Password(pw),
			ssh.KeyboardInteractive(func(user, instruction string, questions []string, echos []bool) ([]string, error) {
				ans := make([]string, len(questions))
				for i := range questions {
					ans[i] = pw
				}
				return ans, nil
			}),
		}, cleanup, nil

	case "secret_key":
		if strings.TrimSpace(cfg.SecretPlain) == "" {
			return nil, cleanup, errors.New("缺少 SSH 私钥内容")
		}
		signer, err := ssh.ParsePrivateKey([]byte(cfg.SecretPlain))
		if err != nil {
			return nil, cleanup, fmt.Errorf("解析 SSH 私钥失败: %w", err)
		}
		return []ssh.AuthMethod{ssh.PublicKeys(signer)}, cleanup, nil

	case "ssh_agent":
		sock := os.Getenv("SSH_AUTH_SOCK")
		if sock == "" {
			return nil, cleanup, errors.New("本机未检测到 SSH_AUTH_SOCK 代理")
		}
		conn, err := net.DialTimeout("unix", sock, 3*time.Second)
		if err != nil {
			return nil, cleanup, fmt.Errorf("连接 SSH Agent 失败: %w", err)
		}
		ag := agent.NewClient(conn)
		return []ssh.AuthMethod{ssh.PublicKeysCallback(ag.Signers)}, func() { _ = conn.Close() }, nil

	default: // key_path
		keyPath := expandUserPath(cfg.AuthRef)
		if keyPath == "" {
			// Fallback to common default keys
			for _, cand := range []string{"~/.ssh/id_ed25519", "~/.ssh/id_rsa"} {
				ep := expandUserPath(cand)
				if _, err := os.Stat(ep); err == nil {
					keyPath = ep
					break
				}
			}
		}
		if keyPath == "" {
			return nil, cleanup, errors.New("未指定且未找到默认 SSH 私钥文件（~/.ssh/id_ed25519）")
		}
		raw, err := os.ReadFile(keyPath)
		if err != nil {
			return nil, cleanup, fmt.Errorf("读取私钥文件失败 (%s): %w", keyPath, err)
		}
		signer, err := ssh.ParsePrivateKey(raw)
		if err != nil {
			return nil, cleanup, fmt.Errorf("解析私钥文件失败 (%s): %w", keyPath, err)
		}
		return []ssh.AuthMethod{ssh.PublicKeys(signer)}, cleanup, nil
	}
}

func parseJumpSpec(spec, defaultUser string) (user, addr string) {
	s := strings.TrimSpace(spec)
	user = defaultUser
	if idx := strings.IndexByte(s, '@'); idx > 0 {
		user = s[:idx]
		s = s[idx+1:]
	}
	if !strings.Contains(s, ":") {
		s = net.JoinHostPort(s, "22")
	}
	return user, s
}

type sshConnHandle struct {
	client      *ssh.Client
	jumpClient  *ssh.Client
	fingerprint string
	cleanup     func()
}

func (h *sshConnHandle) Close() {
	if h == nil {
		return
	}
	if h.client != nil {
		_ = h.client.Close()
	}
	if h.jumpClient != nil {
		_ = h.jumpClient.Close()
	}
	if h.cleanup != nil {
		h.cleanup()
	}
}

// dialSSH establishes an authenticated SSH connection with optional ProxyJump and TOFU fingerprint verification.
func dialSSH(ctx context.Context, cfg RemoteNodeConfig) (*sshConnHandle, error) {
	if strings.TrimSpace(cfg.Host) == "" {
		return nil, errors.New("远程主机 Host 不能为空")
	}
	port := cfg.Port
	if port <= 0 {
		port = 22
	}
	auths, cleanup, err := buildSSHAuthMethods(cfg)
	if err != nil {
		return nil, err
	}

	var mu sync.Mutex
	capturedFP := ""
	hostKeyCb := func(hostname string, remote net.Addr, key ssh.PublicKey) error {
		fp := ssh.FingerprintSHA256(key)
		mu.Lock()
		capturedFP = fp
		mu.Unlock()
		if expected := strings.TrimSpace(cfg.HostFingerprint); expected != "" && expected != fp {
			return fmt.Errorf("SSH 主机公钥指纹不匹配（预期 %s，实际 %s），已中止连接以防中间人攻击", expected, fp)
		}
		return nil
	}

	timeout := 8 * time.Second
	if dl, ok := ctx.Deadline(); ok {
		if rem := time.Until(dl); rem > 0 && rem < timeout {
			timeout = rem
		}
	}

	targetAddr := net.JoinHostPort(strings.TrimSpace(cfg.Host), fmt.Sprintf("%d", port))
	targetCfg := &ssh.ClientConfig{
		User:            strings.TrimSpace(cfg.SSHUser),
		Auth:            auths,
		HostKeyCallback: hostKeyCb,
		Timeout:         timeout,
	}

	if strings.TrimSpace(cfg.ProxyJump) != "" {
		jUser, jAddr := parseJumpSpec(cfg.ProxyJump, targetCfg.User)
		jumpCfg := &ssh.ClientConfig{
			User:            jUser,
			Auth:            auths,
			HostKeyCallback: ssh.InsecureIgnoreHostKey(),
			Timeout:         timeout,
		}
		jumpDialer := net.Dialer{Timeout: timeout}
		rawJump, jErr := jumpDialer.DialContext(ctx, "tcp", jAddr)
		if jErr != nil {
			cleanup()
			return nil, fmt.Errorf("连接跳板机 %s 失败: %w", jAddr, jErr)
		}
		jc, jChans, jReqs, jErr := ssh.NewClientConn(rawJump, jAddr, jumpCfg)
		if jErr != nil {
			_ = rawJump.Close()
			cleanup()
			return nil, fmt.Errorf("跳板机 SSH 握手失败: %w", jErr)
		}
		jumpClient := ssh.NewClient(jc, jChans, jReqs)
		conn, tErr := jumpClient.Dial("tcp", targetAddr)
		if tErr != nil {
			_ = jumpClient.Close()
			cleanup()
			return nil, fmt.Errorf("经跳板机连接目标 %s 失败: %w", targetAddr, tErr)
		}
		tc, tChans, tReqs, tErr := ssh.NewClientConn(conn, targetAddr, targetCfg)
		if tErr != nil {
			_ = conn.Close()
			_ = jumpClient.Close()
			cleanup()
			return nil, fmt.Errorf("目标服务器 SSH 握手失败: %w", tErr)
		}
		return &sshConnHandle{
			client:      ssh.NewClient(tc, tChans, tReqs),
			jumpClient:  jumpClient,
			fingerprint: capturedFP,
			cleanup:     cleanup,
		}, nil
	}

	dialer := net.Dialer{Timeout: timeout}
	rawConn, err := dialer.DialContext(ctx, "tcp", targetAddr)
	if err != nil {
		cleanup()
		return nil, fmt.Errorf("连接 %s 失败: %w", targetAddr, err)
	}
	c, chans, reqs, err := ssh.NewClientConn(rawConn, targetAddr, targetCfg)
	if err != nil {
		_ = rawConn.Close()
		cleanup()
		return nil, fmt.Errorf("SSH 认证或握手失败: %w", err)
	}
	return &sshConnHandle{
		client:      ssh.NewClient(c, chans, reqs),
		fingerprint: capturedFP,
		cleanup:     cleanup,
	}, nil
}

// ExecSSH runs a shell command on a remote SSH node and returns stdout, stderr, exit code, and host fingerprint.
func ExecSSH(ctx context.Context, cfg RemoteNodeConfig, command string) (stdout, stderr string, exitCode int, fingerprint string, err error) {
	handle, err := dialSSH(ctx, cfg)
	if err != nil {
		return "", "", -1, "", err
	}
	defer handle.Close()
	fingerprint = handle.fingerprint

	sess, err := handle.client.NewSession()
	if err != nil {
		return "", "", -1, fingerprint, err
	}
	defer sess.Close()

	var outBuf, errBuf bytes.Buffer
	sess.Stdout = &outBuf
	sess.Stderr = &errBuf

	done := make(chan error, 1)
	go func() {
		done <- sess.Run(command)
	}()

	select {
	case <-ctx.Done():
		_ = sess.Signal(ssh.SIGTERM)
		_ = sess.Close()
		return outBuf.String(), errBuf.String(), -1, fingerprint, ctx.Err()
	case runErr := <-done:
		if runErr == nil {
			return outBuf.String(), errBuf.String(), 0, fingerprint, nil
		}
		var ee *ssh.ExitError
		if errors.As(runErr, &ee) {
			return outBuf.String(), errBuf.String(), ee.ExitStatus(), fingerprint, runErr
		}
		return outBuf.String(), errBuf.String(), 1, fingerprint, runErr
	}
}

func shellSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// SyncLocalToRemoteTar streams a compressed tar archive of localDir (skipping .git, node_modules, >20MB files)
// over SSH to remoteDir, then optionally applies remoteDataMount symlinks (e.g. "data:/mnt/data/cbct").
func SyncLocalToRemoteTar(ctx context.Context, cfg RemoteNodeConfig, localDir, remoteDir, remoteDataMount string) error {
	handle, err := dialSSH(ctx, cfg)
	if err != nil {
		return err
	}
	defer handle.Close()

	var tarBuf bytes.Buffer
	gzw := gzip.NewWriter(&tarBuf)
	tw := tar.NewWriter(gzw)
	const maxFileBytes = 20 * 1024 * 1024

	skipDirs := map[string]bool{
		".git": true, "node_modules": true, "__pycache__": true, ".venv": true, "venv": true,
		".pytest_cache": true, ".mypy_cache": true, "dist": true, "build": true, "wandb": true,
	}
	err = filepath.WalkDir(localDir, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		rel, rErr := filepath.Rel(localDir, p)
		if rErr != nil || rel == "." {
			return nil
		}
		if d.IsDir() {
			if skipDirs[d.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		info, iErr := d.Info()
		if iErr != nil || !info.Mode().IsRegular() || info.Size() > maxFileBytes {
			return nil
		}
		hdr, hErr := tar.FileInfoHeader(info, "")
		if hErr != nil {
			return nil
		}
		hdr.Name = filepath.ToSlash(rel)
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		f, oErr := os.Open(p)
		if oErr != nil {
			return nil
		}
		_, cErr := io.Copy(tw, f)
		_ = f.Close()
		return cErr
	})
	if err != nil {
		return err
	}
	if err := tw.Close(); err != nil {
		return err
	}
	if err := gzw.Close(); err != nil {
		return err
	}

	sess, err := handle.client.NewSession()
	if err != nil {
		return err
	}
	defer sess.Close()
	sess.Stdin = bytes.NewReader(tarBuf.Bytes())
	var errBuf bytes.Buffer
	sess.Stderr = &errBuf

	cmd := fmt.Sprintf("mkdir -p %s && tar -xzf - -C %s", shellSingleQuote(remoteDir), shellSingleQuote(remoteDir))
	if err := sess.Run(cmd); err != nil {
		return fmt.Errorf("同步代码至远端失败: %w (%s)", err, strings.TrimSpace(errBuf.String()))
	}

	// Optional remote dataset symlink mappings: "data:/mnt/data/cbct,splits:/mnt/splits"
	if strings.TrimSpace(remoteDataMount) != "" {
		var linkCmds []string
		for _, pair := range strings.Split(remoteDataMount, ",") {
			parts := strings.SplitN(strings.TrimSpace(pair), ":", 2)
			if len(parts) != 2 {
				continue
			}
			relLink := strings.TrimPrefix(path.Clean("/"+strings.TrimSpace(parts[0])), "/")
			targetAbs := strings.TrimSpace(parts[1])
			if relLink == "" || targetAbs == "" || strings.Contains(relLink, "..") {
				continue
			}
			fullLink := path.Join(remoteDir, relLink)
			linkCmds = append(linkCmds, fmt.Sprintf("mkdir -p %s && ln -sfn %s %s",
				shellSingleQuote(path.Dir(fullLink)),
				shellSingleQuote(targetAbs),
				shellSingleQuote(fullLink),
			))
		}
		if len(linkCmds) > 0 {
			linkSess, lErr := handle.client.NewSession()
			if lErr == nil {
				_ = linkSess.Run(strings.Join(linkCmds, " && "))
				_ = linkSess.Close()
			}
		}
	}
	return nil
}

// DownloadNewImagesSFTP scans remoteDir for newly generated images (since sinceUnix) and pulls up to 6 via SFTP.
func DownloadNewImagesSFTP(ctx context.Context, cfg RemoteNodeConfig, remoteDir, localArtifactDir string, sinceUnix int64) []string {
	if strings.TrimSpace(localArtifactDir) == "" || strings.TrimSpace(remoteDir) == "" {
		return nil
	}
	handle, err := dialSSH(ctx, cfg)
	if err != nil {
		return nil
	}
	defer handle.Close()

	sc, err := sftp.NewClient(handle.client)
	if err != nil {
		return nil
	}
	defer sc.Close()

	_ = os.MkdirAll(localArtifactDir, 0o755)
	walker := sc.Walk(remoteDir)
	var pulled []string
	for walker.Step() {
		if len(pulled) >= 6 {
			break
		}
		if walker.Err() != nil {
			continue
		}
		info := walker.Stat()
		if info == nil || info.IsDir() {
			continue
		}
		ext := strings.ToLower(path.Ext(info.Name()))
		if !imageExts[ext] {
			continue
		}
		if info.ModTime().Unix() < sinceUnix-2 {
			continue
		}
		src, err := sc.Open(walker.Path())
		if err != nil {
			continue
		}
		dstName := fmt.Sprintf("remote_%d_%s", time.Now().UnixMilli(), filepath.Base(info.Name()))
		dstPath := filepath.Join(localArtifactDir, dstName)
		dst, cErr := os.Create(dstPath)
		if cErr != nil {
			_ = src.Close()
			continue
		}
		_, cpErr := io.Copy(dst, src)
		_ = src.Close()
		_ = dst.Close()
		if cpErr == nil {
			pulled = append(pulled, dstPath)
		}
	}
	return pulled
}
