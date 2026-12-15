package autoresearch

import (
	"strings"
	"unicode"
)

// lowerIsBetterMetricTokens 列出「数值越低越好」的常见指标词元（按驼峰与分隔符切分后匹配）。
// 例如 MSE / RMSE / MAE / ValLoss / LPIPS / FID / Perplexity / WER / 延迟与显存等。
var lowerIsBetterMetricTokens = map[string]bool{
	"loss":       true,
	"mse":        true,
	"rmse":       true,
	"mae":        true,
	"mape":       true,
	"smape":      true,
	"medae":      true,
	"lpips":      true,
	"fid":        true,
	"kid":        true,
	"fvd":        true,
	"error":      true,
	"err":        true,
	"wer":        true,
	"cer":        true,
	"perplexity": true,
	"ppl":        true,
	"latency":    true,
	"runtime":    true,
	"time":       true,
	"duration":   true,
	"sec":        true,
	"seconds":    true,
	"ms":         true,
	"min":        true,
	"minutes":    true,
	"bpp":        true,
	"bits":       true,
	"bytes":      true,
	"flops":      true,
	"gflops":     true,
	"params":     true,
	"size":       true,
	"divergence": true,
	"kl":         true,
	"js":         true,
}

// InferHigherIsBetter 根据指标名自动判定方向：默认越高越好，命中损失/误差/距离类词元时越低越好。
func InferHigherIsBetter(metricName string) bool {
	for _, tok := range metricNameTokens(metricName) {
		if lowerIsBetterMetricTokens[tok] {
			return false
		}
	}
	return true
}

// metricNameTokens 将指标名按非字母数字与驼峰边界拆成小写词元。
// 例："ValLoss" -> ["val","loss"]；"RMSE" -> ["rmse"]；"Macro-F1" -> ["macro","f1"]。
func metricNameTokens(name string) []string {
	var tokens []string
	var buf []rune
	flush := func() {
		if len(buf) > 0 {
			tokens = append(tokens, strings.ToLower(string(buf)))
			buf = buf[:0]
		}
	}
	runes := []rune(strings.TrimSpace(name))
	for i, r := range runes {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			flush()
			continue
		}
		if unicode.IsUpper(r) && len(buf) > 0 {
			prev := runes[i-1]
			nextLower := i+1 < len(runes) && unicode.IsLower(runes[i+1])
			if unicode.IsLower(prev) || unicode.IsDigit(prev) || (unicode.IsUpper(prev) && nextLower) {
				flush()
			}
		}
		buf = append(buf, r)
	}
	flush()
	return tokens
}

// MetricGain 把原始差值（候选值 - 基线值）换算成「越大越好」的真实增益：
// 越高越好指标直接取 delta，越低越好指标取 -delta。
func MetricGain(delta float64, higherIsBetter bool) float64 {
	if higherIsBetter {
		return delta
	}
	return -delta
}

// IsMetricImprovement 判断给定原始差值在指标方向下是否构成为正增益。
func IsMetricImprovement(delta float64, higherIsBetter bool) bool {
	return MetricGain(delta, higherIsBetter) > 0
}

// RunGain 返回一次实验账本记录按指标方向换算后的真实增益。
func RunGain(r LabRun) float64 {
	return MetricGain(r.Delta, r.HigherIsBetter)
}

// RunImproved 判断一次实验账本记录相对基线是否真实改善。
func RunImproved(r LabRun) bool {
	return RunGain(r) > 0
}

// metricSim 描述模拟评测中某主指标的基线值与单位增益幅度。
type metricSim struct {
	base          float64
	spread        float64
	earlyStopUnit float64
}

func metricSimFor(metricName string) metricSim {
	switch strings.ToLower(strings.TrimSpace(metricName)) {
	case "psnr (db)":
		return metricSim{base: 31.42, spread: 1.35, earlyStopUnit: -0.26}
	case "macro-f1":
		return metricSim{base: 0.8120, spread: 0.045, earlyStopUnit: -0.33}
	case "lpips":
		return metricSim{base: 0.2140, spread: 0.020, earlyStopUnit: -0.3}
	case "fid":
		return metricSim{base: 18.60, spread: 2.40, earlyStopUnit: -0.3}
	case "rmse":
		return metricSim{base: 0.1790, spread: 0.012, earlyStopUnit: -0.3}
	case "mse":
		return metricSim{base: 0.0320, spread: 0.0022, earlyStopUnit: -0.3}
	case "mae":
		return metricSim{base: 0.1210, spread: 0.006, earlyStopUnit: -0.3}
	case "perplexity":
		return metricSim{base: 24.80, spread: 1.80, earlyStopUnit: -0.3}
	case "valloss":
		return metricSim{base: 0.3120, spread: 0.035, earlyStopUnit: -0.3}
	default:
		return metricSim{base: 1.0, spread: 0.1, earlyStopUnit: -0.3}
	}
}

var explicitLowerMetricNames = []struct{ token, name string }{
	{"lpips", "LPIPS"},
	{"fid", "FID"},
	{"rmse", "RMSE"},
	{"mse", "MSE"},
	{"mae", "MAE"},
	{"perplexity", "Perplexity"},
	{"loss", "ValLoss"},
}

// detectPrimaryMetricName 优先从课题目标/领域/标题中识别显式点名的主指标（含低值更优指标），
// 否则沿用 NLP/LLM -> Macro-F1、其余 -> PSNR (dB) 的默认规则。
func detectPrimaryMetricName(proj LabProject) string {
	text := strings.ToLower(strings.Join([]string{proj.Domain, proj.Goal, proj.Title}, " "))
	for _, m := range explicitLowerMetricNames {
		if containsASCIIWord(text, m.token) {
			return m.name
		}
	}
	if containsASCIIWord(text, "nlp") || containsASCIIWord(text, "llm") {
		return "Macro-F1"
	}
	return "PSNR (dB)"
}

// containsASCIIWord 在已转小写的文本中查找独立 ASCII 词（两侧不能紧邻 a-z），
// 因而也能识别中文与英文指标名相邻的写法（如「降低FID分数」）。
func containsASCIIWord(text, word string) bool {
	for idx := 0; idx < len(text); {
		pos := strings.Index(text[idx:], word)
		if pos < 0 {
			return false
		}
		start := idx + pos
		end := start + len(word)
		beforeOK := start == 0 || text[start-1] < 'a' || text[start-1] > 'z'
		afterOK := end >= len(text) || text[end] < 'a' || text[end] > 'z'
		if beforeOK && afterOK {
			return true
		}
		idx = start + 1
	}
	return false
}

func boolToInt(v bool) int {
	if v {
		return 1
	}
	return 0
}
