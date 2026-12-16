package autoresearch

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// ProbeNodeHardware probes either the local machine or a remote SSH server for per-GPU memory,
// CPU, RAM, disk space, and Python/PyTorch CUDA readiness.
func ProbeNodeHardware(ctx context.Context, cfg *RemoteNodeConfig) (NodeHardwareReport, error) {
	if cfg == nil || cfg.Kind == "" || cfg.Kind == "local" {
		return probeLocalHardwareReport(ctx), nil
	}
	return probeRemoteHardwareReport(ctx, *cfg)
}

func probeLocalHardwareReport(ctx context.Context) NodeHardwareReport {
	hw := ProbeHardware(ctx)
	gpus := detectLocalNvidiaGPUs(ctx)
	rep := NodeHardwareReport{
		Tier:             hw.Tier,
		Accelerator:      hw.Accelerator,
		GPUs:             gpus,
		CPUCores:         hw.CPUCores,
		RAMGB:            hw.RAMGB,
		PythonPath:       hw.PythonPath,
		TorchCUDA:        len(gpus) > 0,
		OS:               hw.OS + "/" + hw.Arch,
		RecommendedScale: hw.RecommendedScale,
		Notes:            hw.Notes,
	}
	if len(gpus) > 0 {
		rep.Summary = fmt.Sprintf("%d× %s (%dGB)", len(gpus), gpus[0].Name, (gpus[0].MemoryTotalMB+512)/1024)
	} else if hw.GPUName != "" {
		rep.Summary = fmt.Sprintf("%s · %dGB", hw.GPUName, hw.RAMGB)
	} else {
		rep.Summary = fmt.Sprintf("%s (%d 核 / %dGB RAM)", hw.Accelerator, hw.CPUCores, hw.RAMGB)
	}
	return rep
}

func detectLocalNvidiaGPUs(ctx context.Context) []GpuDevice {
	bin, err := exec.LookPath("nvidia-smi")
	if err != nil {
		return nil
	}
	cmd := exec.CommandContext(ctx, bin, "--query-gpu=index,name,memory.total,memory.free,utilization.gpu", "--format=csv,noheader,nounits")
	var out bytes.Buffer
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil {
		return nil
	}
	return parseNvidiaSMICSV(out.String())
}

func parseNvidiaSMICSV(raw string) []GpuDevice {
	var out []GpuDevice
	for _, line := range strings.Split(strings.TrimSpace(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.Split(line, ",")
		if len(parts) < 5 {
			continue
		}
		idx, err := strconv.Atoi(strings.TrimSpace(parts[0]))
		if err != nil {
			continue
		}
		totalMB, _ := strconv.Atoi(strings.TrimSpace(parts[2]))
		freeMB, _ := strconv.Atoi(strings.TrimSpace(parts[3]))
		util, _ := strconv.Atoi(strings.TrimSpace(parts[4]))
		out = append(out, GpuDevice{
			Index:          idx,
			Name:           strings.TrimSpace(parts[1]),
			MemoryTotalMB:  totalMB,
			MemoryFreeMB:   freeMB,
			UtilizationPct: util,
		})
	}
	return out
}

func probeRemoteHardwareReport(ctx context.Context, cfg RemoteNodeConfig) (NodeHardwareReport, error) {
	probeCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	var script strings.Builder
	script.WriteString("set +e\n")
	if strings.TrimSpace(cfg.EnvInitCmd) != "" {
		script.WriteString(cfg.EnvInitCmd + " >/dev/null 2>&1 || true\n")
	}
	script.WriteString(`echo "===OS==="; uname -sm 2>/dev/null || echo unknown
echo "===CPU==="; nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 1
echo "===RAM==="; awk '/MemTotal/ {print int($2/1024/1024)}' /proc/meminfo 2>/dev/null || echo 0
echo "===DISK==="; df -Pk "$HOME" 2>/dev/null | awk 'NR==2 {print int($4/1024/1024)}' || echo 0
echo "===PY==="; command -v python3 2>/dev/null || command -v python 2>/dev/null || true
echo "===TORCH==="; python3 -c "import torch; print('1' if torch.cuda.is_available() else '0')" 2>/dev/null || python -c "import torch; print('1' if torch.cuda.is_available() else '0')" 2>/dev/null || echo 0
echo "===GPU==="; command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi --query-gpu=index,name,memory.total,memory.free,utilization.gpu --format=csv,noheader,nounits || true
`)

	stdout, stderr, _, fp, err := ExecSSH(probeCtx, cfg, script.String())
	if err != nil && strings.TrimSpace(stdout) == "" {
		return NodeHardwareReport{}, fmt.Errorf("远端探测失败: %w %s", err, strings.TrimSpace(stderr))
	}

	sections := parseTaggedSections(stdout)
	gpus := parseNvidiaSMICSV(sections["GPU"])
	cores, _ := strconv.Atoi(strings.TrimSpace(sections["CPU"]))
	ramGB, _ := strconv.Atoi(strings.TrimSpace(sections["RAM"]))
	diskGB, _ := strconv.Atoi(strings.TrimSpace(sections["DISK"]))
	torchCUDA := strings.TrimSpace(sections["TORCH"]) == "1"

	rep := NodeHardwareReport{
		GPUs:            gpus,
		CPUCores:        cores,
		RAMGB:           ramGB,
		DiskFreeGB:      diskGB,
		PythonPath:      strings.TrimSpace(sections["PY"]),
		TorchCUDA:       torchCUDA || len(gpus) > 0,
		OS:              strings.TrimSpace(sections["OS"]),
		HostFingerprint: fp,
	}
	rep.Tier, rep.Accelerator, rep.RecommendedScale, rep.Summary = summarizeHardwareTier(rep, "")
	if len(gpus) > 0 {
		rep.Notes = fmt.Sprintf("远端节点检测到 %d 张 GPU（%s），可用磁盘 %d GB", len(gpus), gpus[0].Name, diskGB)
	} else {
		rep.Notes = fmt.Sprintf("远端节点未检测到 NVIDIA GPU（%d 核 / %d GB RAM）", cores, ramGB)
	}
	return rep, nil
}

func parseTaggedSections(raw string) map[string]string {
	res := map[string]string{}
	cur := ""
	var buf []string
	flush := func() {
		if cur != "" {
			res[cur] = strings.TrimSpace(strings.Join(buf, "\n"))
		}
	}
	for _, line := range strings.Split(raw, "\n") {
		t := strings.TrimSpace(line)
		if strings.HasPrefix(t, "===") && strings.HasSuffix(t, "===") && len(t) > 6 {
			flush()
			cur = strings.Trim(t, "=")
			buf = nil
			continue
		}
		buf = append(buf, line)
	}
	flush()
	return res
}

// ComputeTierForGPUs computes the effective tier and budget summary given a node hardware report
// and the comma-separated GPU IDs assigned to a specific research group.
func ComputeTierForGPUs(rep NodeHardwareReport, assignedGPUIDs string) (tier, accelerator, scale, summary string) {
	return summarizeHardwareTier(rep, assignedGPUIDs)
}

func summarizeHardwareTier(rep NodeHardwareReport, assignedGPUIDs string) (tier, accelerator, scale, summary string) {
	if len(rep.GPUs) == 0 {
		if rep.Tier != "" {
			return rep.Tier, rep.Accelerator, rep.RecommendedScale, rep.Summary
		}
		return "cpu-only", "CPU", "轻量原型与小规模基准（≤ 5 分钟）", fmt.Sprintf("CPU (%d 核 / %dGB RAM)", rep.CPUCores, rep.RAMGB)
	}
	selected := rep.GPUs
	if strings.TrimSpace(assignedGPUIDs) != "" {
		want := map[int]bool{}
		for _, tok := range strings.Split(assignedGPUIDs, ",") {
			if idx, err := strconv.Atoi(strings.TrimSpace(tok)); err == nil {
				want[idx] = true
			}
		}
		if len(want) > 0 {
			var filtered []GpuDevice
			for _, g := range rep.GPUs {
				if want[g.Index] {
					filtered = append(filtered, g)
				}
			}
			if len(filtered) > 0 {
				selected = filtered
			}
		}
	}
	totalMB := 0
	freeMB := 0
	for _, g := range selected {
		totalMB += g.MemoryTotalMB
		freeMB += g.MemoryFreeMB
	}
	totalGB := (totalMB + 512) / 1024
	freeGB := (freeMB + 512) / 1024
	accelerator = "NVIDIA CUDA"
	if len(selected) >= 2 && totalGB >= 40 {
		tier = "cuda-multi"
		scale = fmt.Sprintf("多卡分布式训练与大规模消融（%d 卡 / %dGB VRAM）", len(selected), totalGB)
	} else if totalGB >= 22 {
		tier = "cuda-high"
		scale = fmt.Sprintf("中高规模真实训练与完整消融（%dGB VRAM，可用 %dGB）", totalGB, freeGB)
	} else {
		tier = "cuda-mid"
		scale = fmt.Sprintf("中等规模微调与对照实验（%dGB VRAM，可用 %dGB）", totalGB, freeGB)
	}
	summary = fmt.Sprintf("%d× %s (%dGB, 空闲 %dGB)", len(selected), selected[0].Name, totalGB, freeGB)
	return tier, accelerator, scale, summary
}

// ScanRepo inspects a local or remote repository path to verify existence, git status, disk space,
// and infer candidate train/eval commands plus frozen evaluation paths.
func ScanRepo(ctx context.Context, cfg *RemoteNodeConfig, pathMode, localRepoPath, remoteRepoPath string) (RepoScanResult, error) {
	if pathMode == "none" {
		return RepoScanResult{Exists: true, Readable: true}, nil
	}
	if pathMode == "remote_direct" && cfg != nil && cfg.Kind == "remote_ssh" {
		return scanRemoteRepo(ctx, *cfg, remoteRepoPath)
	}
	// local_only or local_sync_remote: inspect local repository first
	return scanLocalRepo(ctx, localRepoPath)
}

func scanLocalRepo(ctx context.Context, repoPath string) (RepoScanResult, error) {
	repoPath = strings.TrimSpace(repoPath)
	if repoPath == "" {
		return RepoScanResult{}, errors.New("未填写本机项目路径")
	}
	st, err := os.Stat(repoPath)
	if err != nil || !st.IsDir() {
		return RepoScanResult{Exists: false}, fmt.Errorf("本机项目路径不存在或不是目录: %s", repoPath)
	}
	res := RepoScanResult{
		Exists:    true,
		Readable:  true,
		Writable:  true,
		IsGitRepo: IsGitRepo(ctx, repoPath),
	}

	entries, _ := os.ReadDir(repoPath)
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		names = append(names, e.Name())
	}
	res.InferredTrainCmd, res.InferredEvalCmd, res.InferredFrozenPaths = inferRepoCommandsAndFrozen(names, func(rel string) string {
		b, err := os.ReadFile(filepath.Join(repoPath, rel))
		if err != nil {
			return ""
		}
		if len(b) > 8192 {
			b = b[:8192]
		}
		return string(b)
	})

	if len(res.InferredFrozenPaths) > 0 {
		h := sha256.New()
		for _, fp := range res.InferredFrozenPaths {
			full := filepath.Join(repoPath, fp)
			if b, rErr := os.ReadFile(full); rErr == nil {
				h.Write([]byte(fp))
				h.Write(b)
			}
		}
		res.FrozenBaselineSHA256 = hex.EncodeToString(h.Sum(nil))
	}
	return res, nil
}

func scanRemoteRepo(ctx context.Context, cfg RemoteNodeConfig, remoteRepoPath string) (RepoScanResult, error) {
	remoteRepoPath = strings.TrimSpace(remoteRepoPath)
	if remoteRepoPath == "" {
		return RepoScanResult{}, errors.New("未填写远端服务器项目路径")
	}
	q := shellSingleQuote(remoteRepoPath)
	script := fmt.Sprintf(`set +e
if [ -d %s ]; then echo "===EXISTS===1"; else echo "===EXISTS===0"; exit 0; fi
if [ -w %s ]; then echo "===WRITABLE===1"; else echo "===WRITABLE===0"; fi
echo "===GIT==="; git -C %s rev-parse --is-inside-work-tree 2>/dev/null || echo false
echo "===DISK==="; df -Pk %s 2>/dev/null | awk 'NR==2 {print int($4/1024/1024)}' || echo 0
echo "===FILES==="; ls -1 %s 2>/dev/null | head -n 120
echo "===README==="; head -c 4096 %s/README.md 2>/dev/null || true
echo "===MAKEFILE==="; head -c 4096 %s/Makefile 2>/dev/null || true
`, q, q, q, q, q, q, q)

	stdout, stderr, _, _, err := ExecSSH(ctx, cfg, script)
	if err != nil && strings.TrimSpace(stdout) == "" {
		return RepoScanResult{}, fmt.Errorf("远端路径校验失败: %w %s", err, strings.TrimSpace(stderr))
	}
	if strings.Contains(stdout, "===EXISTS===0") {
		return RepoScanResult{Exists: false}, fmt.Errorf("远端目录不存在: %s", remoteRepoPath)
	}
	sections := parseTaggedSections(stdout)
	diskGB, _ := strconv.Atoi(strings.TrimSpace(sections["DISK"]))
	var names []string
	for _, line := range strings.Split(sections["FILES"], "\n") {
		if t := strings.TrimSpace(line); t != "" {
			names = append(names, t)
		}
	}
	trainCmd, evalCmd, frozen := inferRepoCommandsAndFrozen(names, func(rel string) string {
		switch rel {
		case "README.md":
			return sections["README"]
		case "Makefile":
			return sections["MAKEFILE"]
		}
		return ""
	})
	return RepoScanResult{
		Exists:              true,
		Readable:            true,
		Writable:            strings.Contains(stdout, "===WRITABLE===1"),
		IsGitRepo:           strings.TrimSpace(sections["GIT"]) == "true",
		DiskFreeGB:          diskGB,
		InferredTrainCmd:    trainCmd,
		InferredEvalCmd:     evalCmd,
		InferredFrozenPaths: frozen,
	}, nil
}

func inferRepoCommandsAndFrozen(topNames []string, readSnippet func(rel string) string) (trainCmd, evalCmd string, frozen []string) {
	nameSet := map[string]bool{}
	for _, n := range topNames {
		nameSet[strings.ToLower(n)] = true
	}
	for _, fp := range DefaultFrozenPaths {
		clean := strings.TrimSuffix(fp, "/")
		if nameSet[strings.ToLower(clean)] {
			frozen = append(frozen, fp)
		}
	}
	if len(frozen) == 0 {
		frozen = append([]string(nil), DefaultFrozenPaths...)
	}

	// Infer candidate commands from top-level scripts first
	for _, cand := range []string{"train.py", "run_train.py", "main.py", "train.sh"} {
		if nameSet[cand] {
			if strings.HasSuffix(cand, ".sh") {
				trainCmd = "bash " + cand
			} else {
				trainCmd = "python " + cand
			}
			break
		}
	}
	for _, cand := range []string{"eval.py", "evaluate.py", "test.py", "eval.sh"} {
		if nameSet[cand] {
			if strings.HasSuffix(cand, ".sh") {
				evalCmd = "bash " + cand
			} else {
				evalCmd = "python " + cand
			}
			break
		}
	}

	// Refine from Makefile if present
	if mk := readSnippet("Makefile"); mk != "" {
		if trainCmd == "" && strings.Contains(mk, "\ntrain:") {
			trainCmd = "make train"
		}
		if evalCmd == "" && (strings.Contains(mk, "\neval:") || strings.Contains(mk, "\ntest:")) {
			if strings.Contains(mk, "\neval:") {
				evalCmd = "make eval"
			} else {
				evalCmd = "make test"
			}
		}
	}
	return trainCmd, evalCmd, frozen
}

// RunExperimentOnTarget transparently executes zero-Token experiments on either Local or Remote SSH
// (supporting both remote_direct and local_sync_remote), enforcing CUDA_VISIBLE_DEVICES pinning,
// OOM batch-size downgrade retries, detached process-group cleanup on cancellation, and SFTP image recovery.
func RunExperimentOnTarget(ctx context.Context, req RunRequest) (RunResult, error) {
	if req.Node == nil || req.Node.Kind == "" || req.Node.Kind == "local" {
		if strings.TrimSpace(req.AssignedGPUIDs) != "" {
			req.ExtraEnv = append(append([]string(nil), req.ExtraEnv...), "CUDA_VISIBLE_DEVICES="+strings.TrimSpace(req.AssignedGPUIDs))
		}
		return RunExperiment(ctx, req)
	}

	command := strings.TrimSpace(req.Command)
	if command == "" {
		return RunResult{}, errors.New("未配置训练或评测运行命令，严禁编造假实验结果")
	}
	remoteDir := strings.TrimSpace(req.RemoteWorkDir)
	if remoteDir == "" {
		return RunResult{}, errors.New("未配置远端运行目录")
	}

	// Hybrid sync mode: push local worktree code via tar-over-SSH and symlink remote datasets first
	if req.PathMode == "local_sync_remote" && strings.TrimSpace(req.WorkDir) != "" {
		if err := SyncLocalToRemoteTar(ctx, *req.Node, req.WorkDir, remoteDir, req.RemoteDataMount); err != nil {
			return RunResult{}, err
		}
	}

	maxRetries := req.MaxRetries
	if maxRetries <= 0 {
		maxRetries = 3
	}
	timeoutSec := req.TimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = 1800
	}

	started := time.Now()
	sinceUnix := started.Unix()
	curCmd := command
	oomCount := 0
	batchScale := 1
	var stdoutStr, stderrStr string
	exitCode := -1

	for attempt := 0; attempt <= maxRetries; attempt++ {
		runCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSec)*time.Second)

		var envPrefix strings.Builder
		if strings.TrimSpace(req.Node.EnvInitCmd) != "" {
			envPrefix.WriteString(req.Node.EnvInitCmd + "\n")
		}
		if strings.TrimSpace(req.AssignedGPUIDs) != "" {
			envPrefix.WriteString(fmt.Sprintf("export CUDA_VISIBLE_DEVICES=%s\n", shellSingleQuote(strings.TrimSpace(req.AssignedGPUIDs))))
		}
		for _, kv := range req.ExtraEnv {
			if idx := strings.IndexByte(kv, '='); idx > 0 {
				envPrefix.WriteString(fmt.Sprintf("export %s=%s\n", kv[:idx], shellSingleQuote(kv[idx+1:])))
			}
		}
		if batchScale > 1 {
			envPrefix.WriteString(fmt.Sprintf("export READX_OOM_RETRY=%d\nexport GRAD_ACCUM_STEPS=%d\n", attempt, batchScale))
		}

		pidFile := path.Join(remoteDir, ".readx_run.pid")
		remoteScript := fmt.Sprintf(`set -e
cd %s
%s
echo $$ > %s
trap 'rm -f %s' EXIT
%s
`, shellSingleQuote(remoteDir), envPrefix.String(), shellSingleQuote(pidFile), shellSingleQuote(pidFile), curCmd)

		outS, errS, code, _, runErr := ExecSSH(runCtx, *req.Node, remoteScript)
		cancel()
		stdoutStr, stderrStr, exitCode = outS, errS, code

		if ctx.Err() != nil {
			// Cleanly kill remote process group to prevent zombie GPU processes
			killCtx, kCancel := context.WithTimeout(context.Background(), 5*time.Second)
			_, _, _, _, _ = ExecSSH(killCtx, *req.Node, fmt.Sprintf(
				`if [ -f %s ]; then PID=$(cat %s); kill -TERM -"$PID" 2>/dev/null || kill -TERM "$PID" 2>/dev/null || true; rm -f %s; fi`,
				shellSingleQuote(pidFile), shellSingleQuote(pidFile), shellSingleQuote(pidFile),
			))
			kCancel()
			break
		}

		if runErr == nil && exitCode == 0 {
			break
		}
		if isOOMOutput(stdoutStr+"\n"+stderrStr) && attempt < maxRetries {
			oomCount++
			batchScale *= 2
			if nextCmd, changed := downgradeBatchInCommand(curCmd); changed {
				curCmd = nextCmd
			}
			continue
		}
		break
	}

	elapsed := time.Since(started).Seconds()
	metrics := extractMetrics(stdoutStr + "\n" + stderrStr)
	artifacts := DownloadNewImagesSFTP(context.Background(), *req.Node, remoteDir, req.ArtifactDir, sinceUnix)
	hwLabel := fmt.Sprintf("Remote SSH: %s", req.Node.Name)
	if strings.TrimSpace(req.AssignedGPUIDs) != "" {
		hwLabel += fmt.Sprintf(" (GPU %s)", strings.TrimSpace(req.AssignedGPUIDs))
	}

	res := RunResult{
		Command:       command,
		FinalCommand:  curCmd,
		WorkDir:       remoteDir,
		Success:       exitCode == 0,
		ExitCode:      exitCode,
		Metrics:       metrics,
		ArtifactPaths: artifacts,
		OOMDowngrades: oomCount,
		RuntimeSec:    elapsed,
		StdoutTail:    tailLines(stdoutStr, 60, 4000),
		StderrTail:    tailLines(stderrStr, 40, 2000),
		HardwareLabel: hwLabel,
	}
	if !res.Success {
		res.FailureReason = fmt.Sprintf("远端命令退出码 %d", exitCode)
	}
	return res, nil
}
