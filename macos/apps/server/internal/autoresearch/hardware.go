package autoresearch

import (
	"bytes"
	"context"
	"fmt"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// ProbeHardware 自动探测当前宿主（CUDA / Apple Silicon MPS / CPU）与 Python/Docker 环境，
// 并输出推荐的实验规模档位，防止在轻薄本或 CPU 环境下误跑百亿参数大模型。
func ProbeHardware(ctx context.Context) HardwareProfile {
	probeCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()

	profile := HardwareProfile{
		Tier:              "cpu-only",
		Accelerator:       "CPU",
		CPUCores:          runtime.NumCPU(),
		RAMGB:             detectRAMGB(probeCtx),
		OS:                runtime.GOOS,
		Arch:              runtime.GOARCH,
		PythonPath:        detectPython(),
		DockerAvailable:   detectDocker(probeCtx),
		RecommendedScale:  "轻量原型与合成/小规模基准（≤ 5 分钟）",
		MaxRecommendedMin: 5,
	}

	// 1. 优先检测 NVIDIA CUDA GPU
	if name, vramGB, ok := detectNvidiaGPU(probeCtx); ok {
		profile.GPUName = name
		profile.VRAMGB = vramGB
		profile.Accelerator = "NVIDIA CUDA"
		if vramGB >= 24 {
			profile.Tier = "cuda-high"
			profile.RecommendedScale = "中高规模真实训练与完整消融（24GB+ VRAM，≤ 45 分钟）"
			profile.MaxRecommendedMin = 45
		} else {
			profile.Tier = "cuda-mid"
			profile.RecommendedScale = "中等规模微调/小模型基准与对照实验（8–16GB VRAM，≤ 20 分钟）"
			profile.MaxRecommendedMin = 20
		}
		profile.Notes = fmt.Sprintf("检测到 %s (%d GB VRAM)，可运行 PyTorch CUDA 沙箱实验", name, vramGB)
		return profile
	}

	// 2. macOS Apple Silicon MPS 探测
	if runtime.GOOS == "darwin" && runtime.GOARCH == "arm64" {
		profile.Tier = "apple-mps"
		profile.Accelerator = "Apple Silicon MPS"
		profile.GPUName = detectMacGPU(probeCtx)
		if profile.RAMGB >= 24 {
			profile.RecommendedScale = "Apple MPS 统一内存加速实验（中小型模型与快速消融，≤ 15 分钟）"
			profile.MaxRecommendedMin = 15
		} else {
			profile.RecommendedScale = "Apple MPS 轻量实验（紧凑网络 / 表格 / 统计与小数据集，≤ 8 分钟）"
			profile.MaxRecommendedMin = 8
		}
		profile.Notes = fmt.Sprintf("检测到 %s（统一内存 %d GB），建议优先启用 MPS 或轻量对照实验", profile.GPUName, profile.RAMGB)
		return profile
	}

	profile.Notes = fmt.Sprintf("当前为纯 CPU 环境（%d 核 / %d GB RAM），自动限制在轻量基准与可复现算法原型", profile.CPUCores, profile.RAMGB)
	return profile
}

func detectNvidiaGPU(ctx context.Context) (string, int, bool) {
	bin, err := exec.LookPath("nvidia-smi")
	if err != nil {
		return "", 0, false
	}
	cmd := exec.CommandContext(ctx, bin, "--query-gpu=name,memory.total", "--format=csv,noheader,nounits")
	var out bytes.Buffer
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil {
		return "", 0, false
	}
	line := strings.TrimSpace(strings.Split(out.String(), "\n")[0])
	parts := strings.Split(line, ",")
	if len(parts) < 2 {
		return "", 0, false
	}
	name := strings.TrimSpace(parts[0])
	mb, err := strconv.Atoi(strings.TrimSpace(parts[1]))
	if err != nil {
		return name, 0, true
	}
	return name, (mb + 512) / 1024, true
}

func detectMacGPU(ctx context.Context) string {
	cmd := exec.CommandContext(ctx, "sysctl", "-n", "machdep.cpu.brand_string")
	var out bytes.Buffer
	cmd.Stdout = &out
	if err := cmd.Run(); err == nil {
		if s := strings.TrimSpace(out.String()); s != "" {
			return s
		}
	}
	return "Apple Silicon GPU"
}

func detectRAMGB(ctx context.Context) int {
	switch runtime.GOOS {
	case "darwin":
		cmd := exec.CommandContext(ctx, "sysctl", "-n", "hw.memsize")
		var out bytes.Buffer
		cmd.Stdout = &out
		if err := cmd.Run(); err == nil {
			if bytesVal, err := strconv.ParseUint(strings.TrimSpace(out.String()), 10, 64); err == nil && bytesVal > 0 {
				return int(bytesVal / (1024 * 1024 * 1024))
			}
		}
	case "linux":
		cmd := exec.CommandContext(ctx, "sh", "-c", "awk '/MemTotal/ {print int($2/1024/1024)}' /proc/meminfo")
		var out bytes.Buffer
		cmd.Stdout = &out
		if err := cmd.Run(); err == nil {
			if gb, err := strconv.Atoi(strings.TrimSpace(out.String())); err == nil && gb > 0 {
				return gb
			}
		}
	}
	return 16
}

func detectPython() string {
	for _, candidate := range []string{"python3", "python"} {
		if p, err := exec.LookPath(candidate); err == nil && p != "" {
			return p
		}
	}
	return ""
}

func detectDocker(ctx context.Context) bool {
	bin, err := exec.LookPath("docker")
	if err != nil {
		return false
	}
	cmd := exec.CommandContext(ctx, bin, "info", "--format", "{{.ServerVersion}}")
	return cmd.Run() == nil
}
