package autoresearch

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"cbctv2/server/internal/proctree"
)

// SanityGateResult 描述真实执行配置训练命令得到的自检结果（全部来自实际进程退出码与日志）。
type SanityGateResult struct {
	Passed        bool    `json:"passed"`
	ExitCode      int     `json:"exitCode"`
	RuntimeSec    float64 `json:"runtimeSec"`
	Command       string  `json:"command,omitempty"`
	StdoutTail    string  `json:"stdoutTail,omitempty"`
	StderrTail    string  `json:"stderrTail,omitempty"`
	FailureReason string  `json:"failureReason,omitempty"`
}

// experimentOutput 是评测命令通过 READX_METRICS_OUT 写出的真实指标产物契约。
type experimentOutput struct {
	Metrics       map[string]float64 `json:"metrics"`
	PrimaryMetric string             `json:"primary_metric,omitempty"`
	EarlyStopped  bool               `json:"early_stopped,omitempty"`
	Artifacts     []string           `json:"artifacts,omitempty"`
}

type shellExecResult struct {
	exitCode int
	stdout   string
	stderr   string
	err      error
}

// RunSanityGate 在隔离工作区中真实执行立项访谈配置的训练命令（READX_STAGE=sanity）。
// 不伪造参数/FLOPs/损失，只如实报告真实退出码、耗时与日志。
func RunSanityGate(ctx context.Context, proj LabProject, br LabBranch, attempt int) SanityGateResult {
	command := strings.TrimSpace(proj.Intake.TrainCommand)
	res := SanityGateResult{Command: command}
	if command == "" {
		res.FailureReason = "未配置真实训练命令（trainCommand），无法执行自检"
		return res
	}
	worktree := strings.TrimSpace(br.WorktreePath)
	if worktree == "" {
		res.FailureReason = "分支没有真实隔离工作区"
		return res
	}
	if _, err := os.Stat(worktree); err != nil {
		res.FailureReason = "隔离工作区不存在：" + err.Error()
		return res
	}
	timeout := runTimeoutForTier(TierSanity, proj.Hardware)
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	tmpDir, err := os.MkdirTemp("", "readx-lab-sanity-*")
	if err != nil {
		res.FailureReason = err.Error()
		return res
	}
	defer os.RemoveAll(tmpDir)
	metricsOut := filepath.Join(tmpDir, "metrics.json")
	env := experimentEnv(proj, "sanity", metricsOut, 16, 1, 42)
	started := time.Now()
	execRes := executeShellCommand(runCtx, worktree, command, env)
	res.RuntimeSec = math.Round(time.Since(started).Seconds()*1000) / 1000
	res.ExitCode = execRes.exitCode
	res.StdoutTail = tailText(execRes.stdout, 2000)
	res.StderrTail = tailText(execRes.stderr, 2000)
	if ctx.Err() != nil {
		res.FailureReason = "自检已取消"
		return res
	}
	if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
		res.FailureReason = fmt.Sprintf("训练命令执行超时（%s）：%s", timeout.Round(time.Second), tailText(firstNonEmptyText(execRes.stderr, execRes.stdout), 500))
		return res
	}
	if execRes.err != nil {
		res.FailureReason = fmt.Sprintf("训练命令退出码 %d：%s", execRes.exitCode, tailText(firstNonEmptyText(execRes.stderr, execRes.stdout), 700))
		return res
	}
	res.Passed = true
	return res
}

// RunnerScheduler 是零 Token 的本地算力管家：
// 负责 Frozen Zone SHA-256 校验、真实执行配置的训练/评测命令与 SQLite 锁死记账。
type RunnerScheduler struct {
	db       *sql.DB
	dataRoot string
}

func NewRunnerScheduler(db *sql.DB, dataRoot string) *RunnerScheduler {
	return &RunnerScheduler{db: db, dataRoot: dataRoot}
}

// ExecuteBranchRun 在隔离 worktree 中真实执行训练命令与评测命令，解析 READX_METRICS_OUT 产物并写入 SQLite 账本。
func (r *RunnerScheduler) ExecuteBranchRun(
	ctx context.Context,
	proj LabProject,
	br LabBranch,
	tier RunTier,
	baselineVal float64,
) (LabRun, error) {
	if err := AssertBotCan(RoleRunner, ActionRunGPU); err != nil {
		return LabRun{}, err
	}
	if err := AssertBotCan(RoleRunner, ActionWriteLedger); err != nil {
		return LabRun{}, err
	}
	if strings.TrimSpace(proj.Intake.TrainCommand) == "" || strings.TrimSpace(proj.Intake.EvalCommand) == "" {
		return LabRun{}, errors.New("未配置真实训练/评测命令，禁止运行或伪造实测指标")
	}
	if strings.TrimSpace(br.WorktreePath) == "" {
		return LabRun{}, errors.New("分支没有真实隔离工作区，禁止伪造实测指标")
	}
	if _, err := os.Stat(br.WorktreePath); err != nil {
		return LabRun{}, fmt.Errorf("分支隔离工作区不存在：%w", err)
	}

	// 1. 强制校验 Frozen Zone SHA-256 指纹，防止任何评测篡改
	intact, actualFrozenSHA, err := VerifyFrozenZone(br.WorktreePath, proj.FrozenPaths, proj.FrozenSHA256)
	if err != nil {
		return LabRun{}, fmt.Errorf("Frozen Zone 校验失败：%w", err)
	}
	if !intact {
		return LabRun{}, fmt.Errorf("FROZEN_ZONE_TAMPERED: 评测区指纹不一致（期望 %s，实测 %s），Runner 拒绝执行并上报 Critic", shortHash(proj.FrozenSHA256), shortHash(actualFrozenSHA))
	}

	primaryName := primaryMetricForProject(proj)
	higherIsBetter := higherIsBetterForProject(proj)
	runID := newID("run")
	microBatch := 16
	gradAccum := 1
	oomDowngrades := 0
	timeout := runTimeoutForTier(tier, proj.Hardware)

	tmpDir, tmpErr := os.MkdirTemp("", "readx-lab-run-*")
	if tmpErr != nil {
		return LabRun{}, tmpErr
	}
	defer os.RemoveAll(tmpDir)
	metricsPath := filepath.Join(tmpDir, "metrics.json")

	started := time.Now()
	var trainRes, evalRes shellExecResult
	timedOut := false
	cancelled := false
	for {
		os.Remove(metricsPath)
		runCtx, cancel := context.WithTimeout(ctx, timeout)
		env := experimentEnv(proj, string(tier), metricsPath, microBatch, gradAccum, 42)
		trainRes = executeShellCommand(runCtx, br.WorktreePath, proj.Intake.TrainCommand, env)
		if ctx.Err() != nil {
			cancelled = true
			cancel()
			break
		}
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			timedOut = true
			cancel()
			break
		}
		if trainRes.err == nil {
			evalRes = executeShellCommand(runCtx, br.WorktreePath, proj.Intake.EvalCommand, env)
			if ctx.Err() != nil {
				cancelled = true
				cancel()
				break
			}
			if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
				timedOut = true
				cancel()
				break
			}
		}
		cancel()
		combinedOut := trainRes.stdout + "\n" + evalRes.stdout
		combinedErr := trainRes.stderr + "\n" + evalRes.stderr
		failed := trainRes.err != nil || evalRes.err != nil
		if failed && oomDowngrades < 2 && microBatch > 4 && looksLikeOOM(combinedOut, combinedErr) {
			oomDowngrades++
			microBatch = microBatch / 2
			gradAccum = gradAccum * 2
			continue
		}
		break
	}
	if cancelled || ctx.Err() != nil {
		return LabRun{}, ctx.Err()
	}
	runtimeSec := math.Round(time.Since(started).Seconds()*1000) / 1000
	if runtimeSec < 0.001 {
		runtimeSec = 0.001
	}

	// 执行结束再次校验 Frozen Zone：实验脚本若在运行期改写评测区，立即判定篡改
	intactAfter, actualAfter, err := VerifyFrozenZone(br.WorktreePath, proj.FrozenPaths, proj.FrozenSHA256)
	if err != nil {
		return LabRun{}, fmt.Errorf("Frozen Zone 复核失败：%w", err)
	}
	if !intactAfter {
		return LabRun{}, fmt.Errorf("FROZEN_ZONE_TAMPERED: 执行期间评测区被修改（期望 %s，实测 %s）", shortHash(proj.FrozenSHA256), shortHash(actualAfter))
	}

	combinedStdout := joinNonEmpty(trainRes.stdout, evalRes.stdout)
	combinedStderr := joinNonEmpty(trainRes.stderr, evalRes.stderr)
	metrics := map[string]float64{}
	artifactImages := []string{}
	status := RunCompleted
	earlyStopReason := ""
	var primaryVal float64
	var parsedOutput experimentOutput
	failureReason := ""
	if timedOut {
		status = RunFailed
		failureReason = fmt.Sprintf("训练/评测命令执行超时（%s）：%s", timeout.Round(time.Second), tailText(combinedStderr, 1200))
	} else if trainRes.err != nil {
		status = RunFailed
		failureReason = fmt.Sprintf("训练命令退出码 %d：%s", trainRes.exitCode, tailText(firstNonEmptyText(trainRes.stderr, trainRes.stdout), 1200))
	} else if evalRes.err != nil {
		status = RunFailed
		failureReason = fmt.Sprintf("评测命令退出码 %d：%s", evalRes.exitCode, tailText(firstNonEmptyText(evalRes.stderr, evalRes.stdout), 1200))
	} else {
		out, parseErr := readExperimentOutput(metricsPath, combinedStdout)
		if parseErr != nil {
			status = RunFailed
			failureReason = parseErr.Error()
		} else {
			parsedOutput = out
			val, ok := lookupExperimentMetric(out.Metrics, primaryName)
			if !ok {
				status = RunFailed
				failureReason = fmt.Sprintf("评测产物 metrics 缺少核心指标 %s（已有：%s）", primaryName, sortedMetricKeys(out.Metrics))
			} else if !isFinite(val) {
				status = RunFailed
				failureReason = fmt.Sprintf("核心指标 %s 不是有限数值：%v", primaryName, val)
			} else {
				primaryVal = val
				for name, v := range out.Metrics {
					if isFinite(v) {
						metrics[name] = v
					}
				}
				if out.EarlyStopped {
					status = RunEarlyStopped
					earlyStopReason = "训练/评测命令报告早停（early_stopped=true）"
				}
				artifactImages = r.collectArtifacts(proj.ID, runID, br.WorktreePath, out.Artifacts)
			}
		}
	}

	baseForRun := baselineVal
	delta := 0.0
	if status != RunFailed {
		if br.Name == "main" {
			baseForRun = primaryVal
			delta = 0
		} else {
			delta = math.Round((primaryVal-baseForRun)*10000) / 10000
		}
	}

	metricsBytes, _ := json.Marshal(metrics)
	sum := sha256.Sum256(append([]byte(runID+"|"+br.ID+"|"+actualFrozenSHA+"|"), metricsBytes...))
	metricsSHA := hex.EncodeToString(sum[:])

	hyperparams := map[string]any{
		"tier":             string(tier),
		"micro_batch":      microBatch,
		"grad_accum":       gradAccum,
		"seed":             42,
		"primary_metric":   primaryName,
		"higher_is_better": higherIsBetter,
		"train_command":    proj.Intake.TrainCommand,
		"eval_command":     proj.Intake.EvalCommand,
		"train_exit_code":  trainRes.exitCode,
		"eval_exit_code":   evalRes.exitCode,
	}
	if parsedOutput.PrimaryMetric != "" {
		hyperparams["reported_primary_metric"] = parsedOutput.PrimaryMetric
	}

	stdoutTail := tailText(combinedStdout, 2000)
	stderrTail := tailText(combinedStderr, 2000)
	if failureReason != "" {
		earlyStopReason = failureReason
	}

	rec := LabRun{
		RunID:             runID,
		ProjectID:         proj.ID,
		BranchID:          br.ID,
		BranchName:        br.Name,
		Tier:              tier,
		Status:            status,
		Hyperparams:       hyperparams,
		Metrics:           metrics,
		PrimaryMetricName: primaryName,
		PrimaryMetricVal:  primaryVal,
		BaselineVal:       baseForRun,
		Delta:             delta,
		HigherIsBetter:    higherIsBetter,
		ArtifactImages:    artifactImages,
		OOMDowngrades:     oomDowngrades,
		EarlyStopReason:   earlyStopReason,
		MetricsSHA256:     metricsSHA,
		FrozenSHA256:      actualFrozenSHA,
		RuntimeSec:        runtimeSec,
		StdoutTail:        stdoutTail,
		StderrTail:        stderrTail,
		CreatedAt:         nowISO(),
	}

	if err := r.insertRun(ctx, rec); err != nil {
		return LabRun{}, err
	}
	return rec, nil
}

func experimentEnv(proj LabProject, stage, metricsOut string, microBatch, gradAccum, seed int) []string {
	return []string{
		"READX_LAB_PROJECT=" + proj.ID,
		"READX_STAGE=" + stage,
		"READX_LAB_STAGE=" + stage,
		"READX_METRICS_OUT=" + metricsOut,
		"READX_MICRO_BATCH=" + strconv.Itoa(microBatch),
		"READX_GRAD_ACCUM=" + strconv.Itoa(gradAccum),
		"READX_SEED=" + strconv.Itoa(seed),
		"READX_PRIMARY_METRIC=" + primaryMetricForProject(proj),
		"PYTHONUNBUFFERED=1",
	}
}

type limitedBuffer struct {
	buf   bytes.Buffer
	limit int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if b.limit <= 0 {
		b.limit = 256 << 10
	}
	if b.buf.Len() < b.limit {
		remain := b.limit - b.buf.Len()
		if len(p) > remain {
			_, _ = b.buf.Write(p[:remain])
		} else {
			_, _ = b.buf.Write(p)
		}
	}
	return len(p), nil
}

func executeShellCommand(ctx context.Context, workDir, command string, extraEnv []string) shellExecResult {
	res := shellExecResult{}
	var cmd *exec.Cmd
	if runtime.GOOS == "windows" {
		cmd = exec.CommandContext(ctx, "cmd.exe", "/C", command)
	} else {
		cmd = exec.CommandContext(ctx, "/bin/sh", "-c", command)
	}
	cmd.Dir = workDir
	cmd.Env = append(os.Environ(), extraEnv...)
	proctree.Configure(cmd)
	stdout := &limitedBuffer{limit: 256 << 10}
	stderr := &limitedBuffer{limit: 256 << 10}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	err := cmd.Run()
	res.stdout = stdout.buf.String()
	res.stderr = stderr.buf.String()
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			res.exitCode = exitErr.ExitCode()
		} else {
			res.exitCode = -1
		}
		res.err = err
	}
	return res
}

func (r *RunnerScheduler) insertRun(ctx context.Context, rec LabRun) error {
	hpJSON, _ := json.Marshal(rec.Hyperparams)
	mJSON, _ := json.Marshal(rec.Metrics)
	imgJSON, _ := json.Marshal(rec.ArtifactImages)
	_, err := r.db.ExecContext(ctx, `
		INSERT INTO lab_runs (
			run_id, project_id, branch_id, tier, status, hyperparams_json, metrics_json,
			primary_metric_name, primary_metric_val, baseline_val, delta, higher_is_better,
			artifact_images_json, oom_downgrades, early_stop_reason, metrics_sha256, frozen_sha256,
			runtime_sec, stdout_tail, stderr_tail, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		rec.RunID, rec.ProjectID, rec.BranchID, string(rec.Tier), string(rec.Status),
		string(hpJSON), string(mJSON), rec.PrimaryMetricName, rec.PrimaryMetricVal,
		rec.BaselineVal, rec.Delta, boolToInt(rec.HigherIsBetter), string(imgJSON),
		rec.OOMDowngrades, rec.EarlyStopReason, rec.MetricsSHA256, rec.FrozenSHA256, rec.RuntimeSec,
		rec.StdoutTail, rec.StderrTail, rec.CreatedAt,
	)
	return err
}

// collectArtifacts 把评测命令声明的真实产物复制到项目 artifacts/<runID>/ 目录。
func (r *RunnerScheduler) collectArtifacts(projectID, runID, worktreePath string, files []string) []string {
	if len(files) == 0 {
		return []string{}
	}
	rootAbs, err := filepath.Abs(worktreePath)
	if err != nil {
		return []string{}
	}
	out := []string{}
	for _, rel := range files {
		clean := strings.TrimSpace(strings.ReplaceAll(rel, "\\", "/"))
		if clean == "" || strings.HasPrefix(clean, "/") || filepath.IsAbs(clean) {
			continue
		}
		clean = filepath.ToSlash(filepath.Clean(filepath.FromSlash(clean)))
		if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") {
			continue
		}
		src := filepath.Join(rootAbs, filepath.FromSlash(clean))
		if resolved, err := filepath.Rel(rootAbs, src); err != nil || resolved == ".." || strings.HasPrefix(resolved, ".."+string(filepath.Separator)) {
			continue
		}
		info, err := os.Stat(src)
		if err != nil || !info.Mode().IsRegular() || info.Size() > 20<<20 {
			continue
		}
		name := filepath.Base(clean)
		relDst := filepath.ToSlash(filepath.Join("artifacts", runID, name))
		dst := filepath.Join(r.dataRoot, "autoresearch", projectID, filepath.FromSlash(relDst))
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			continue
		}
		if err := copyFile(src, dst); err != nil {
			continue
		}
		out = append(out, relDst)
	}
	return out
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp := dst + ".tmp"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, dst)
}

func readExperimentOutput(metricsPath, stdout string) (experimentOutput, error) {
	var out experimentOutput
	if raw, err := os.ReadFile(metricsPath); err == nil {
		if err := json.Unmarshal(raw, &out); err != nil {
			return out, fmt.Errorf("评测产物 JSON 解析失败: %w", err)
		}
		if out.Metrics == nil {
			return out, errors.New("评测产物缺少 metrics 字段或为空")
		}
		return out, nil
	}
	// 兼容把结果 JSON 直接打印到 stdout 的实现
	lines := strings.Split(stdout, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if !strings.HasPrefix(line, "{") {
			continue
		}
		var candidate experimentOutput
		if json.Unmarshal([]byte(line), &candidate) == nil && len(candidate.Metrics) > 0 {
			return candidate, nil
		}
	}
	return out, errors.New("评测命令未生成 READX_METRICS_OUT 指定的指标 JSON（也不会使用任何合成指标兜底）")
}

func runTimeoutForTier(tier RunTier, hw HardwareProfile) time.Duration {
	if raw := strings.TrimSpace(os.Getenv("READX_LAB_RUN_TIMEOUT_SEC")); raw != "" {
		if sec, err := strconv.Atoi(raw); err == nil && sec > 0 {
			return time.Duration(sec) * time.Second
		}
	}
	switch tier {
	case TierSanity:
		return 5 * time.Minute
	case TierProxy:
		return 20 * time.Minute
	default:
		return 120 * time.Minute
	}
}

func looksLikeOOM(stdout, stderr string) bool {
	combined := strings.ToLower(stdout + "\n" + stderr)
	for _, token := range []string{"cuda out of memory", "outofmemoryerror", "out of memory", "memoryerror", "std::bad_alloc", "cannot allocate memory"} {
		if strings.Contains(combined, token) {
			return true
		}
	}
	return false
}

func isFinite(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0)
}

func lookupExperimentMetric(metrics map[string]float64, name string) (float64, bool) {
	if v, ok := metrics[name]; ok {
		return v, true
	}
	norm := func(s string) string {
		s = strings.ToLower(strings.TrimSpace(s))
		s = strings.ReplaceAll(s, "_", "")
		s = strings.ReplaceAll(s, "-", "")
		return s
	}
	target := norm(name)
	for k, v := range metrics {
		if norm(k) == target {
			return v, true
		}
	}
	alias := map[string]string{
		"psnr":      "psnrdb",
		"psnrdb":    "psnr",
		"macrof1":   "f1",
		"f1":        "macrof1",
		"valloss":   "loss",
		"loss":      "valloss",
		"accuracy":  "acc",
		"acc":       "accuracy",
		"validloss": "loss",
	}
	if alt, ok := alias[target]; ok {
		for k, v := range metrics {
			if norm(k) == alt {
				return v, true
			}
		}
	}
	return 0, false
}

func sortedMetricKeys(metrics map[string]float64) string {
	keys := make([]string, 0, len(metrics))
	for k := range metrics {
		keys = append(keys, k)
	}
	if len(keys) == 0 {
		return "无"
	}
	for i := 1; i < len(keys); i++ {
		for j := i; j > 0 && keys[j] < keys[j-1]; j-- {
			keys[j], keys[j-1] = keys[j-1], keys[j]
		}
	}
	return strings.Join(keys, ", ")
}

func joinNonEmpty(parts ...string) string {
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if strings.TrimSpace(p) != "" {
			out = append(out, p)
		}
	}
	return strings.Join(out, "\n")
}

func tailText(s string, max int) string {
	s = strings.TrimRight(s, "\r\n\t ")
	if len(s) <= max {
		return strings.ToValidUTF8(s, "")
	}
	start := len(s) - max
	for start > 0 && (s[start]&0xc0) == 0x80 {
		start--
	}
	return strings.ToValidUTF8(s[start:], "")
}

func firstNonEmptyText(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func truncateRunes(s string, max int) string {
	rs := []rune(strings.TrimSpace(s))
	if len(rs) <= max {
		return string(rs)
	}
	return string(rs[:max-1]) + "…"
}

func shortHash(h string) string {
	if len(h) <= 10 {
		return h
	}
	return h[:10]
}
