package autoresearch

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

var (
	oomPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)cuda out of memory`),
		regexp.MustCompile(`(?i)outofmemoryerror`),
		regexp.MustCompile(`(?i)mps backend out of memory`),
		regexp.MustCompile(`(?i)cudnn_status_alloc_failed`),
		regexp.MustCompile(`(?i)cannot allocate memory`),
	}
	batchFlagRe  = regexp.MustCompile(`(--batch[-_]size(?:=|\s+))(\d+)`)
	gradAccumRe  = regexp.MustCompile(`(--grad[-_]accum(?:_steps)?(?:=|\s+))(\d+)`)
	metricPairRe = regexp.MustCompile(`(?i)\b(psnr|ssim|mae|rmse|mse|loss|val_loss|train_loss|accuracy|acc|val_acc|f1|auc|dice|iou|bleu|rouge|perplexity|ppl|top1|top5|latency_ms|throughput)\s*[:=]\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)`)
	imageExts    = map[string]bool{".png": true, ".jpg": true, ".jpeg": true, ".webp": true, ".svg": true}
)

// RunExperiment 以零 Token 方式直接执行训练/评测命令：
// - 自动探测本机算力（CUDA/MPS/CPU）
// - 遇到 CUDA/MPS OOM 自动折半 batch_size 并翻倍 grad_accum 重试（默认上限 3 次）
// - 从 stdout/stderr 提取真实客观指标，并收集本次运行新生成的图片产物供发回群聊
func RunExperiment(ctx context.Context, req RunRequest) (RunResult, error) {
	workDir := strings.TrimSpace(req.WorkDir)
	command := strings.TrimSpace(req.Command)
	if workDir == "" {
		return RunResult{}, errors.New("未配置本地代码仓路径，严禁编造假实验结果")
	}
	if command == "" {
		return RunResult{}, errors.New("未配置训练或评测运行命令，严禁编造假实验结果")
	}
	if st, err := os.Stat(workDir); err != nil || !st.IsDir() {
		return RunResult{}, fmt.Errorf("实验运行目录不存在: %s", workDir)
	}

	maxRetries := req.MaxRetries
	if maxRetries <= 0 {
		maxRetries = 3
	}
	timeoutSec := req.TimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = 1800
	}

	hw := ProbeHardware(ctx)
	hwLabel := hw.Accelerator
	if hw.GPUName != "" {
		hwLabel = fmt.Sprintf("%s (%s)", hw.Accelerator, hw.GPUName)
	}

	started := time.Now()
	curCmd := command
	oomCount := 0
	batchScale := 1
	var stdoutStr, stderrStr string
	exitCode := -1

	for attempt := 0; attempt <= maxRetries; attempt++ {
		runCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSec)*time.Second)
		env := append(os.Environ(), req.ExtraEnv...)
		if batchScale > 1 {
			env = append(env,
				fmt.Sprintf("READX_OOM_RETRY=%d", attempt),
				fmt.Sprintf("GRAD_ACCUM_STEPS=%d", batchScale),
			)
		}

		var outBuf, errBuf bytes.Buffer
		cmd := buildShellCommand(runCtx, curCmd)
		cmd.Dir = workDir
		cmd.Env = env
		cmd.Stdout = &outBuf
		cmd.Stderr = &errBuf

		runErr := cmd.Run()
		cancel()

		stdoutStr = outBuf.String()
		stderrStr = errBuf.String()
		if runErr == nil {
			exitCode = 0
			break
		}
		var exitErr *exec.ExitError
		if errors.As(runErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			exitCode = 1
		}

		combined := stdoutStr + "\n" + stderrStr
		if isOOMOutput(combined) && attempt < maxRetries {
			oomCount++
			batchScale *= 2
			nextCmd, changed := downgradeBatchInCommand(curCmd)
			if changed {
				curCmd = nextCmd
			}
			continue
		}
		break
	}

	elapsed := time.Since(started).Seconds()
	metrics := extractMetrics(stdoutStr + "\n" + stderrStr)
	artifacts := collectNewImages(workDir, req.ArtifactDir, started.Add(-2*time.Second))

	res := RunResult{
		Command:       command,
		FinalCommand:  curCmd,
		WorkDir:       workDir,
		Success:       exitCode == 0,
		ExitCode:      exitCode,
		Metrics:       metrics,
		ArtifactPaths: artifacts,
		OOMDowngrades: oomCount,
		RuntimeSec:    math.Round(elapsed*100) / 100,
		StdoutTail:    tailLines(stdoutStr, 40, 4000),
		StderrTail:    tailLines(stderrStr, 40, 4000),
		HardwareLabel: hwLabel,
	}
	if !res.Success {
		if isOOMOutput(stdoutStr + "\n" + stderrStr) {
			res.FailureReason = fmt.Sprintf("显存不足（OOM），已自动降级重试 %d 次仍失败", oomCount)
		} else if res.StderrTail != "" {
			res.FailureReason = fmt.Sprintf("命令退出码 %d：%s", exitCode, firstNonEmptyLine(res.StderrTail))
		} else {
			res.FailureReason = fmt.Sprintf("命令退出码 %d", exitCode)
		}
	}
	return res, nil
}

func buildShellCommand(ctx context.Context, command string) *exec.Cmd {
	if runtime.GOOS == "windows" {
		return exec.CommandContext(ctx, "cmd", "/C", command)
	}
	return exec.CommandContext(ctx, "sh", "-lc", command)
}

func isOOMOutput(text string) bool {
	for _, re := range oomPatterns {
		if re.MatchString(text) {
			return true
		}
	}
	return false
}

// downgradeBatchInCommand 将命令中的 --batch_size / --batch-size 折半，并将 --grad_accum 翻倍。
func downgradeBatchInCommand(command string) (string, bool) {
	changed := false
	next := batchFlagRe.ReplaceAllStringFunc(command, func(m string) string {
		sub := batchFlagRe.FindStringSubmatch(m)
		if len(sub) != 3 {
			return m
		}
		n, err := strconv.Atoi(sub[2])
		if err != nil || n <= 1 {
			return m
		}
		changed = true
		return sub[1] + strconv.Itoa(max(1, n/2))
	})
	if gradAccumRe.MatchString(next) {
		next = gradAccumRe.ReplaceAllStringFunc(next, func(m string) string {
			sub := gradAccumRe.FindStringSubmatch(m)
			if len(sub) != 3 {
				return m
			}
			n, err := strconv.Atoi(sub[2])
			if err != nil || n < 1 {
				return m
			}
			changed = true
			return sub[1] + strconv.Itoa(n*2)
		})
	}
	return next, changed
}

// extractMetrics 从命令输出中提取 JSON 指标行及常见 key=value / key: value 指标。
func extractMetrics(text string) map[string]float64 {
	metrics := map[string]float64{}
	for _, line := range strings.Split(text, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if strings.HasPrefix(trimmed, "{") && strings.HasSuffix(trimmed, "}") {
			var obj map[string]any
			if json.Unmarshal([]byte(trimmed), &obj) == nil {
				for k, v := range obj {
					switch n := v.(type) {
					case float64:
						if !math.IsNaN(n) && !math.IsInf(n, 0) {
							metrics[k] = n
						}
					}
				}
			}
		}
		for _, m := range metricPairRe.FindAllStringSubmatch(trimmed, -1) {
			if len(m) != 3 {
				continue
			}
			if val, err := strconv.ParseFloat(m[2], 64); err == nil && !math.IsNaN(val) && !math.IsInf(val, 0) {
				metrics[strings.ToLower(m[1])] = val
			}
		}
	}
	return metrics
}

// collectNewImages 扫描工作目录下本次运行新产生的结果图（最多 6 张），可选复制到 artifactDir。
func collectNewImages(workDir, artifactDir string, since time.Time) []string {
	type foundImg struct {
		path string
		mod  time.Time
	}
	var found []foundImg
	_ = filepath.Walk(workDir, func(path string, info os.FileInfo, err error) error {
		if err != nil || info == nil {
			return nil
		}
		if info.IsDir() {
			name := info.Name()
			if name == ".git" || name == "node_modules" || name == "__pycache__" || name == ".venv" {
				return filepath.SkipDir
			}
			return nil
		}
		ext := strings.ToLower(filepath.Ext(info.Name()))
		if !imageExts[ext] {
			return nil
		}
		if info.ModTime().Before(since) {
			return nil
		}
		found = append(found, foundImg{path: path, mod: info.ModTime()})
		return nil
	})
	sort.Slice(found, func(i, j int) bool { return found[i].mod.After(found[j].mod) })
	if len(found) > 6 {
		found = found[:6]
	}

	out := make([]string, 0, len(found))
	for _, f := range found {
		if strings.TrimSpace(artifactDir) != "" {
			dstName := fmt.Sprintf("%d_%s", time.Now().UnixMilli(), filepath.Base(f.path))
			dst := filepath.Join(artifactDir, dstName)
			if err := copyFile(f.path, dst, 0o644); err == nil {
				out = append(out, dst)
				continue
			}
		}
		out = append(out, f.path)
	}
	return out
}

func tailLines(s string, maxLines, maxChars int) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	lines := strings.Split(s, "\n")
	if len(lines) > maxLines {
		lines = lines[len(lines)-maxLines:]
	}
	joined := strings.Join(lines, "\n")
	if len(joined) > maxChars {
		joined = joined[len(joined)-maxChars:]
	}
	return joined
}

func firstNonEmptyLine(s string) string {
	for _, line := range strings.Split(s, "\n") {
		if t := strings.TrimSpace(line); t != "" {
			if len(t) > 160 {
				return t[:160] + "…"
			}
			return t
		}
	}
	return ""
}
