package httpapi

import (
	"context"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"cbctv2/server/internal/render"
)

// GET /v1/lee/runtime 报告翻译排版运行时（Python、typst、渲染引擎、字体、
// 脚本）是否就绪及其位置。桌面端用它区分「翻译引擎包未安装」和「安装损坏」，
// 也用于验证按需安装后的资源接线。
func (s *Server) handleLeeRuntime(w http.ResponseWriter, r *http.Request) {
	status := struct {
		Ready           bool                 `json:"ready"`
		ResourcesRoot   string               `json:"resourcesRoot,omitempty"`
		Python          string               `json:"python,omitempty"`
		PythonError     string               `json:"pythonError,omitempty"`
		PythonReady     bool                 `json:"pythonReady"`
		PythonProbe     string               `json:"pythonProbe,omitempty"`
		SitePackages    string               `json:"sitePackages,omitempty"`
		Typst           string               `json:"typst,omitempty"`
		TypstError      string               `json:"typstError,omitempty"`
		RenderingEngine string               `json:"renderingEngine,omitempty"`
		Fonts           string               `json:"fonts,omitempty"`
		RenderScript    string               `json:"renderScript,omitempty"`
		Render          render.RuntimeStatus `json:"render"`
	}{}

	status.ResourcesRoot = strings.TrimSpace(os.Getenv("READX_RESOURCES_DIR"))

	if py, _, sitePackages, err := leePipelinePython(s.cfg.DataRoot); err != nil {
		status.PythonError = err.Error()
	} else {
		status.Python = py
		status.SitePackages = sitePackages
		// 解释器存在 ≠ 管线可用：宿主 Python 兜底解析到没有 PyMuPDF 的环境时，
		// 这里要能暴露真实状态，而不是让首次导入才报错。
		status.PythonReady, status.PythonProbe = probeLeePython(py, sitePackages)
	}

	status.Typst, status.TypstError = resolveLeeTypst(status.ResourcesRoot)

	renderStatus := render.New(s.cfg.DataRoot).RuntimeStatus()
	status.Render = renderStatus
	status.RenderingEngine = renderStatus.EngineDir
	status.Fonts = renderStatus.FontDir
	status.RenderScript = renderStatus.Script

	status.Ready = status.PythonReady && status.Typst != "" && renderStatus.Ready
	writeJSON(w, http.StatusOK, status)
}

// probeLeePython 探测捆绑管线依赖是否可导入（PIL/fitz/pikepdf/requests）。
func probeLeePython(python, sitePackages string) (bool, string) {
	if python == "" {
		return false, ""
	}
	env := os.Environ()
	if sitePackages != "" {
		env = setEnv(env, "PYTHONPATH", sitePackages)
	}
	env = setEnv(env, "PYTHONUTF8", "1")
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	probe := exec.CommandContext(ctx, python, "-c", "import PIL, fitz, pikepdf, requests, urllib3; print('ok')")
	probe.Env = env
	if output, err := probe.Output(); err == nil && strings.TrimSpace(string(output)) == "ok" {
		return true, ""
	}
	return false, "管线依赖导入失败（PyMuPDF/pikepdf/Pillow 不可用，翻译引擎包未安装或损坏）"
}

// resolveLeeTypst 镜像 retainpdf_pipeline 的 resolve_typst_bin：
// 显式 TYPST_BIN 优先，其次 resourcesRoot/typst，最后 PATH。
func resolveLeeTypst(resourcesRoot string) (string, string) {
	if configured := strings.TrimSpace(os.Getenv("TYPST_BIN")); configured != "" {
		if _, err := os.Stat(configured); err == nil {
			return configured, ""
		}
		return "", "TYPST_BIN 指向的 typst 不存在: " + configured
	}
	if resourcesRoot != "" {
		name := "typst"
		if runtime.GOOS == "windows" {
			name = "typst.exe"
		}
		candidate := filepath.Join(resourcesRoot, "typst", name)
		if _, err := os.Stat(candidate); err == nil {
			return candidate, ""
		}
	}
	if path, err := exec.LookPath("typst"); err == nil {
		return path, ""
	}
	return "", "未找到 typst（请安装翻译排版引擎包，或设置 TYPST_BIN）"
}
