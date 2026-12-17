package httpapi

import (
	"cbctv2/server/internal/proctree"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"cbctv2/server/internal/ai"
	"cbctv2/server/internal/legacy"
	"cbctv2/server/internal/ocr"
	"cbctv2/server/internal/render"
)

func (s *Server) runLeeTranslationInBackground(ctx context.Context, jobKey, documentKey, name string, pages []ocr.Page, forceRetranslate bool) {
	resumePolicy := "reuse_completed"
	if forceRetranslate {
		resumePolicy = "strict"
	}
	s.runLeeTranslationWithPolicy(ctx, jobKey, documentKey, name, pages, forceRetranslate, resumePolicy)
}

func (s *Server) runLeeTranslationWithPolicy(ctx context.Context, jobKey, documentKey, name string, pages []ocr.Page, forceRetranslate bool, resumePolicy string) {
	jobRoot := filepath.Join(legacy.NewPaths(s.cfg.DataRoot).DataDir(), "retain", "jobs", jobKey)
	backupPath := filepath.Join(jobRoot, "retranslate-backup.json")
	_ = os.Remove(filepath.Join(jobRoot, ".cancel-requested"))

	var persistedSegments int
	fail := func(err error) {
		status, message := "failed", err.Error()
		if ctx.Err() != nil {
			status, message = "cancelled", "已取消"
		}
		stageKey := "translate"
		if job, ok := s.loadImportJob(context.Background(), jobKey); ok {
			if stage := job.stage("translate"); stage != nil && stage.Status == "done" {
				stageKey = "render"
			}
		}
		s.jobStage(jobKey, stageKey, status, message, -1, -1)
		// Only roll back to prior translation if zero new segments were produced;
		// once partial progress exists, keep it intact so the user can resume from breakpoint.
		if forceRetranslate && persistedSegments == 0 {
			if restoreErr := restoreRetranslateBackup(context.Background(), s, documentKey, backupPath); restoreErr != nil {
				log.Printf("restore prior translations after retranslation failure: %v", restoreErr)
			}
			if restoreErr := restoreRetranslatePDF(s, documentKey, filepath.Join(jobRoot, "previous-translated.pdf")); restoreErr != nil {
				log.Printf("restore prior translated PDF after retranslation failure: %v", restoreErr)
			}
		}
		s.finishImportJob(jobKey, status, message)
	}

	pageRenderDir := filepath.Join(jobRoot, "rendered", "pages")
	if forceRetranslate {
		_ = os.RemoveAll(pageRenderDir)
	}
	if err := os.MkdirAll(pageRenderDir, 0o755); err != nil {
		fail(fmt.Errorf("创建逐页排版目录失败: %w", err))
		return
	}
	renderer := render.New(s.cfg.DataRoot)
	sourcePDF := filepath.Join(jobRoot, "source", filepath.Base(name))
	if !existingFile(sourcePDF) {
		sourcePDF = filepath.Join(jobRoot, "source", "source.pdf")
	}
	sourcePDFBytes, sourceErr := os.ReadFile(sourcePDF)
	if sourceErr != nil {
		fail(fmt.Errorf("读取逐页排版原文失败: %w", sourceErr))
		return
	}
	config, err := s.workflowAIConfig(WorkflowTranslation)
	if err != nil || !config.Ready() {
		fail(errors.New("AI 模型配置不可用，原文已入库，可从文库重新翻译"))
		return
	}
	baseURL, apiKey := strings.TrimSpace(config.PublicBaseURL()), config.APIKey
	var bridge *leeAICompatBridge
	if config.IsCLI() || config.ProviderName() == "workbuddy" {
		bridge, err = newLeeAICompatBridge(ai.NewClient(config))
		if err != nil {
			fail(fmt.Errorf("连接 ReadX AI 助手失败: %w", err))
			return
		}
		defer bridge.Close()
		baseURL, apiKey = bridge.BaseURL, bridge.Token
	}
	if config.ProviderName() == ai.MagpieProvider && strings.TrimSpace(apiKey) == "" {
		apiKey = "magpie-local"
	}
	if baseURL == "" {
		fail(errors.New("AI 助手设置中缺少模型服务地址"))
		return
	}
	sourceJSON := filepath.Join(jobRoot, "ocr", "normalized", "document.v1.json")
	translatedDir := filepath.Join(jobRoot, "translated")
	translationProtocol := "openai"
	if config.ProviderName() == "anthropic" {
		translationProtocol = "anthropic"
	}
	if config.IsCLI() || config.ProviderName() == "workbuddy" {
		translationProtocol = "openai"
	}
	workers := config.RecommendedTranslationWorkers()
	batchSize := 4
	if workers >= 8 {
		batchSize = 1
	}
	if strings.TrimSpace(resumePolicy) == "" {
		resumePolicy = "reuse_completed"
	}
	translationSpec := map[string]any{
		"schema_version": "translate.stage.v1", "stage": "translate",
		"job":    map[string]any{"job_id": jobKey, "job_root": jobRoot, "workflow": "readx-library-background"},
		"inputs": map[string]any{"source_json": sourceJSON, "source_pdf": sourcePDF},
		"params": map[string]any{
			"start_page": 0, "end_page": -1, "batch_size": batchSize, "workers": workers,
			"mode": "sci", "math_mode": "direct_typst", "skip_title_translation": false,
			"classify_batch_size": 12, "rule_profile_name": "general_sci",
			"context_mode": "needed", "glossary_mode": "matched", "memory_mode": "matched",
			"model": config.ModelName(), "base_url": baseURL,
			"provider": config.ProviderName(), "credential_ref": "env:READX_RETAIN_TRANSLATION_API_KEY",
			"api_protocol": translationProtocol, "thinking": config.ReasoningEffort,
			"resume_policy": resumePolicy,
		},
	}
	translationSpecPath := filepath.Join(jobRoot, "translate.stage.json")
	if err := writeLeeSpec(translationSpecPath, translationSpec); err != nil {
		fail(err)
		return
	}
	translationUnits := countLeeTranslationUnits(pages)
	s.jobStage(jobKey, "translate", "running", "正在后台逐页翻译；已完成页面会立即显示在阅读器", 0, translationUnits)

	// Pre-mark already-rendered pages on resume so they are never re-rendered.
	var renderMu sync.Mutex
	renderedPages := map[int]bool{}
	queuedPages := map[int]bool{}
	if !forceRetranslate {
		for index := range pages {
			pageNumber := index + 1
			if existingFile(leeRenderedPagePath(pageRenderDir, pageNumber)) {
				renderedPages[pageNumber] = true
				queuedPages[pageNumber] = true
			}
		}
	}
	if len(renderedPages) > 0 {
		s.jobStage(jobKey, "render", "running", fmt.Sprintf("已复用 %d / %d 页排版结果，等待剩余页面翻译完成", len(renderedPages), len(pages)), len(renderedPages), len(pages))
	} else {
		s.jobStage(jobKey, "render", "running", "等待页面译文完成后逐页排版", 0, len(pages))
	}

	// Async concurrent per-page render pool running alongside translation.
	renderWorkers := runtime.NumCPU() / 2
	if renderWorkers < 2 {
		renderWorkers = 2
	}
	if renderWorkers > 4 {
		renderWorkers = 4
	}
	renderCh := make(chan int, max(len(pages), 16))
	var renderWG sync.WaitGroup
	var renderErrMu sync.Mutex
	var firstRenderErr error
	recordRenderErr := func(err error) {
		if err == nil {
			return
		}
		renderErrMu.Lock()
		if firstRenderErr == nil {
			firstRenderErr = err
		}
		renderErrMu.Unlock()
	}
	for worker := 0; worker < renderWorkers; worker++ {
		renderWG.Add(1)
		go func() {
			defer renderWG.Done()
			for pageNumber := range renderCh {
				if ctx.Err() != nil {
					return
				}
				index := pageNumber - 1
				if index < 0 || index >= len(pages) {
					continue
				}
				pagePath := leeRenderedPagePath(pageRenderDir, pageNumber)
				if !forceRetranslate && existingFile(pagePath) {
					renderMu.Lock()
					renderedPages[pageNumber] = true
					count := len(renderedPages)
					renderMu.Unlock()
					s.jobStage(jobKey, "render", "running", fmt.Sprintf("已逐页排版 %d / %d 页，完成页面可立即查看", count, len(pages)), count, len(pages))
					continue
				}
				before, after := neighbor(pages, index-1), neighbor(pages, index+1)
				_, data, err := s.renderTranslatedPage(ctx, documentKey, sourcePDFBytes, pageNumber, pages[index], before, after, false, renderer)
				if err != nil {
					if ctx.Err() == nil {
						log.Printf("第 %d 页后台逐页排版失败，将在收尾阶段重试: %v", pageNumber, err)
						recordRenderErr(err)
					}
					renderMu.Lock()
					delete(queuedPages, pageNumber)
					renderMu.Unlock()
					continue
				}
				if err := writeLeeRenderedPage(pagePath, data); err != nil {
					recordRenderErr(err)
					renderMu.Lock()
					delete(queuedPages, pageNumber)
					renderMu.Unlock()
					continue
				}
				renderMu.Lock()
				renderedPages[pageNumber] = true
				count := len(renderedPages)
				renderMu.Unlock()
				s.jobStage(jobKey, "render", "running", fmt.Sprintf("已逐页排版 %d / %d 页，完成页面可立即查看", count, len(pages)), count, len(pages))
			}
		}()
	}

	renderClosed := false
	closeRenderPool := func() {
		if !renderClosed {
			renderClosed = true
			close(renderCh)
		}
		renderWG.Wait()
	}
	defer closeRenderPool()

	enqueueReadyPages := func(candidatePages []int) {
		for _, pageIndex := range candidatePages {
			if pageIndex < 0 || pageIndex >= len(pages) {
				continue
			}
			pageNumber := pageIndex + 1
			renderMu.Lock()
			already := renderedPages[pageNumber] || queuedPages[pageNumber]
			renderMu.Unlock()
			if already {
				continue
			}
			items, _, _ := pageTranslationItems(pages[pageIndex], neighbor(pages, pageIndex-1), neighbor(pages, pageIndex+1))
			targets, err := s.translatePageItemsMode(ctx, documentKey, items, false, true)
			if err != nil {
				continue
			}
			ready := len(targets) == len(items)
			for _, target := range targets {
				if strings.TrimSpace(target) == "" {
					ready = false
					break
				}
			}
			if !ready {
				continue
			}
			renderMu.Lock()
			if !renderedPages[pageNumber] && !queuedPages[pageNumber] {
				queuedPages[pageNumber] = true
				renderMu.Unlock()
				select {
				case renderCh <- pageNumber:
				case <-ctx.Done():
					return
				}
			} else {
				renderMu.Unlock()
			}
		}
	}

	checkpointCh := make(chan []int, 64)
	commandDone := make(chan error, 1)
	go func() {
		unitCacheDir := ""
		if forceRetranslate {
			unitCacheDir = filepath.Join(jobRoot, "translation-unit-cache")
		}
		commandDone <- s.runLeeStageCommandWithHooks(
			ctx, jobKey, bridge, apiKey, "translate-only", translationSpecPath, unitCacheDir,
			func(committedPages []int) {
				select {
				case checkpointCh <- committedPages:
				default:
				}
			},
		)
	}()

	pageMtime := map[int]int64{}
	cachedByPage := map[int]int{}
	lastCount := -1

	syncPages := func(targetPages []int) error {
		dirty := targetPages
		if len(dirty) == 0 {
			dirty = scanChangedLeePages(translatedDir, pageMtime)
		} else {
			dirty = filterUniquePageIndices(dirty)
			// Refresh mtimes for event-notified pages so fallback scan skips them.
			for _, pageIdx := range dirty {
				if info, err := os.Stat(leeTranslatedPagePath(translatedDir, pageIdx)); err == nil {
					pageMtime[pageIdx] = info.ModTime().UnixNano()
				}
			}
		}
		if len(dirty) == 0 {
			return nil
		}
		translations, readErr := loadLeeTranslationsForPages(translatedDir, dirty)
		if readErr != nil {
			return readErr
		}
		if len(translations) == 0 {
			return nil
		}
		segments, counts := leeOutputSegmentsForPages(pages, translations, config, dirty)
		if len(segments) > 0 {
			if err := s.persistLeeTranslationSegments(ctx, documentKey, segments); err != nil {
				return err
			}
			for pageIdx, pageCount := range counts {
				cachedByPage[pageIdx] = pageCount
			}
			totalCached := 0
			for _, pageCount := range cachedByPage {
				totalCached += pageCount
			}
			persistedSegments = totalCached
			if totalCached != lastCount {
				s.updateImportJob(jobKey, func(job *DocumentJob) {
					if stage := job.stage("translate"); stage != nil {
						stage.Message = fmt.Sprintf("后台翻译中，已缓存 %d 段可阅读译文", totalCached)
						stage.ResultCount, stage.ResultUnit = totalCached, "段"
					}
				})
				lastCount = totalCached
			}
		}
		enqueueReadyPages(dirty)
		return nil
	}

	fallbackTicker := time.NewTicker(4 * time.Second)
	defer fallbackTicker.Stop()

	for {
		select {
		case committed := <-checkpointCh:
			// Drain any burst of queued checkpoint notifications into one batch.
			merged := append([]int(nil), committed...)
		drainLoop:
			for {
				select {
				case more := <-checkpointCh:
					merged = append(merged, more...)
				default:
					break drainLoop
				}
			}
			if syncErr := syncPages(merged); syncErr != nil {
				fail(syncErr)
				return
			}
		case <-fallbackTicker.C:
			if syncErr := syncPages(nil); syncErr != nil {
				fail(syncErr)
				return
			}
		case err := <-commandDone:
			if err != nil {
				// Best-effort flush of any pages written right before failure/cancel.
				_ = syncPages(nil)
				fail(err)
				return
			}
			translations, err := loadLeeTranslations(translatedDir)
			if err != nil {
				fail(err)
				return
			}
			metadata := recognizedPaperMetadata{}
			if err := leeOutputToReadXMetadata(pages, translations, config, &metadata); err != nil {
				fail(err)
				return
			}
			if translationUnits > 0 && len(metadata.Translations) == 0 {
				fail(errors.New("未生成可用译文，原文已保留，可重新翻译"))
				return
			}
			if err := s.persistLeeTranslationSegments(ctx, documentKey, metadata.Translations); err != nil {
				fail(err)
				return
			}
			persistedSegments = len(metadata.Translations)
			s.updateImportJob(jobKey, func(job *DocumentJob) {
				job.completeLeeTranslation(len(translations), len(metadata.Translations))
			})

			// Enqueue every remaining unrendered page into the concurrent pool.
			allPageIndices := make([]int, len(pages))
			for index := range pages {
				allPageIndices[index] = index
			}
			enqueueReadyPages(allPageIndices)
			closeRenderPool()

			renderMu.Lock()
			renderedCount := len(renderedPages)
			renderMu.Unlock()

			// Retry any pages that still lack a PDF on disk sequentially before fallback.
			if renderedCount < len(pages) {
				var missing []int
				for index := range pages {
					if !existingFile(leeRenderedPagePath(pageRenderDir, index+1)) {
						missing = append(missing, index+1)
					}
				}
				if len(missing) > 0 {
					s.jobStage(jobKey, "render", "running", fmt.Sprintf("正在补齐剩余 %d 页排版", len(missing)), renderedCount, len(pages))
					for _, pageNumber := range missing {
						if ctx.Err() != nil {
							fail(ctx.Err())
							return
						}
						idx := pageNumber - 1
						before, after := neighbor(pages, idx-1), neighbor(pages, idx+1)
						_, data, pageErr := s.renderTranslatedPage(ctx, documentKey, sourcePDFBytes, pageNumber, pages[idx], before, after, false, renderer)
						if pageErr != nil {
							log.Printf("补齐第 %d 页排版失败: %v", pageNumber, pageErr)
							continue
						}
						if writeErr := writeLeeRenderedPage(leeRenderedPagePath(pageRenderDir, pageNumber), data); writeErr == nil {
							renderedPages[pageNumber] = true
							renderedCount = len(renderedPages)
							s.jobStage(jobKey, "render", "running", fmt.Sprintf("已逐页排版 %d / %d 页，完成页面可立即查看", renderedCount, len(pages)), renderedCount, len(pages))
						}
					}
				}
			}

			if renderedCount == len(pages) {
				pagePaths := make([]string, len(pages))
				for index := range pages {
					pagePaths[index] = leeRenderedPagePath(pageRenderDir, index+1)
				}
				rendered := filepath.Join(jobRoot, "rendered", "readx-translated.pdf")
				s.jobStage(jobKey, "render", "running", "逐页排版已完成，正在合并译文 PDF", renderedCount, len(pages))
				if err := renderer.AssemblePages(ctx, sourcePDF, pagePaths, rendered); err != nil {
					log.Printf("逐页译文合并失败，改用完整排版: %v", err)
					if err := s.runLeeRenderStage(ctx, jobKey, config, bridge, apiKey, baseURL, sourcePDF, sourceJSON, translatedDir); err != nil {
						fail(err)
						return
					}
				}
			} else {
				s.jobStage(jobKey, "render", "running", "全文翻译完成，正在补齐未完成页面并合成译文 PDF", renderedCount, len(pages))
				if err := s.runLeeRenderStage(ctx, jobKey, config, bridge, apiKey, baseURL, sourcePDF, sourceJSON, translatedDir); err != nil {
					fail(err)
					return
				}
			}
			rendered := filepath.Join(jobRoot, "rendered", "readx-translated.pdf")
			if err := s.adoptLeeTranslatedPDF(jobKey, documentKey, rendered, len(pages)); err != nil {
				fail(err)
				return
			}
			s.finishImportJob(jobKey, "done", "")
			if forceRetranslate {
				_ = os.Remove(backupPath)
				_ = os.Remove(filepath.Join(jobRoot, "previous-translated.pdf"))
			}
			return
		case <-ctx.Done():
			fail(ctx.Err())
			return
		}
	}
}

// Lee output blocks and ReadX's matched paragraph cache have different counts.
// Final progress uses output blocks; cached paragraphs remain a separate result.
func (job *DocumentJob) completeLeeTranslation(blocks, cached int) {
	job.setStage("translate", "done", fmt.Sprintf("全文翻译完成，已生成 %d 块译文，缓存 %d 段", blocks, cached), blocks, blocks)
	if stage := job.stage("translate"); stage != nil {
		stage.Unit, stage.Substage = "块", ""
		stage.ResultCount, stage.ResultUnit = cached, "段"
	}
}

func leeRenderedPagePath(dir string, page int) string {
	return filepath.Join(dir, fmt.Sprintf("page-%05d.pdf", page))
}

func leeTranslatedPagePath(dir string, pageIdx int) string {
	return filepath.Join(dir, fmt.Sprintf("page-%03d.json", pageIdx+1))
}

func filterUniquePageIndices(pages []int) []int {
	if len(pages) == 0 {
		return nil
	}
	seen := make(map[int]bool, len(pages))
	out := make([]int, 0, len(pages))
	for _, pageIdx := range pages {
		if pageIdx < 0 || seen[pageIdx] {
			continue
		}
		seen[pageIdx] = true
		out = append(out, pageIdx)
	}
	sort.Ints(out)
	return out
}

func scanChangedLeePages(dir string, knownMtime map[int]int64) []int {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var changed []int
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasPrefix(name, "page-") || filepath.Ext(name) != ".json" {
			continue
		}
		numStr := strings.TrimSuffix(strings.TrimPrefix(name, "page-"), ".json")
		var pageNum int
		if _, err := fmt.Sscanf(numStr, "%d", &pageNum); err != nil || pageNum <= 0 {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		pageIdx := pageNum - 1
		mtime := info.ModTime().UnixNano()
		if knownMtime[pageIdx] != mtime {
			knownMtime[pageIdx] = mtime
			changed = append(changed, pageIdx)
		}
	}
	sort.Ints(changed)
	return changed
}

func loadLeeTranslationsForPages(dir string, pageIndices []int) ([]leePageTranslation, error) {
	var records []leePageTranslation
	for _, pageIdx := range pageIndices {
		path := leeTranslatedPagePath(dir, pageIdx)
		body, err := os.ReadFile(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		var page []struct {
			PageIndex int    `json:"page_idx"`
			Source    string `json:"source_text"`
			Target    string `json:"translated_text"`
		}
		if err := json.Unmarshal(body, &page); err != nil {
			// Skip transient partial reads while atomic rename settles.
			continue
		}
		for _, item := range page {
			if strings.TrimSpace(item.Source) != "" && strings.TrimSpace(item.Target) != "" {
				records = append(records, leePageTranslation{
					PageIndex: item.PageIndex,
					Source:    strings.TrimSpace(item.Source),
					Target:    strings.TrimSpace(item.Target),
				})
			}
		}
	}
	return records, nil
}

func leeOutputSegmentsForPages(pages []ocr.Page, translated []leePageTranslation, cfg ai.Config, dirtyPages []int) ([]translateSegment, map[int]int) {
	targets := map[string][]string{}
	for _, item := range translated {
		if strings.TrimSpace(item.Target) == "" {
			continue
		}
		key := fmt.Sprintf("%d\x00%s", item.PageIndex, item.Source)
		targets[key] = append(targets[key], item.Target)
	}
	var segments []translateSegment
	counts := make(map[int]int, len(dirtyPages))
	for _, pageIndex := range dirtyPages {
		if pageIndex < 0 || pageIndex >= len(pages) {
			continue
		}
		page := pages[pageIndex]
		var before, after *ocr.Page
		if pageIndex > 0 {
			before = &pages[pageIndex-1]
		}
		if pageIndex+1 < len(pages) {
			after = &pages[pageIndex+1]
		}
		items, owners, _ := pageTranslationItems(page, before, after)
		pageCount := 0
		for itemIndex, item := range items {
			if itemIndex >= len(owners) {
				continue
			}
			blockIndex := owners[itemIndex]
			if blockIndex < 0 || blockIndex >= len(page.Blocks) {
				continue
			}
			block := page.Blocks[blockIndex]
			key := fmt.Sprintf("%d\x00%s", page.Index, strings.TrimSpace(block.Text))
			matches := targets[key]
			if len(matches) == 0 {
				continue
			}
			target := matches[0]
			targets[key] = matches[1:]
			segments = append(segments, translateSegment{
				Hash:   translationCacheHash(item, &cfg),
				Source: item.Source,
				Target: target,
			})
			pageCount++
		}
		counts[pageIndex] = pageCount
	}
	return segments, counts
}

func (s *Server) renderAvailableLeePages(ctx context.Context, documentKey string, source []byte, pages []ocr.Page, pageDir string, renderer *render.Renderer, rendered map[int]bool, force bool, jobKey string) (int, error) {
	for index, page := range pages {
		pageNumber := index + 1
		if rendered[pageNumber] {
			continue
		}
		pagePath := leeRenderedPagePath(pageDir, pageNumber)
		if !force && existingFile(pagePath) {
			rendered[pageNumber] = true
			continue
		}
		items, _, _ := pageTranslationItems(page, neighbor(pages, index-1), neighbor(pages, index+1))
		targets, err := s.translatePageItemsMode(ctx, documentKey, items, false, true)
		if err != nil {
			return 0, fmt.Errorf("检查第 %d 页译文状态失败: %w", pageNumber, err)
		}
		ready := len(targets) == len(items)
		for _, target := range targets {
			if strings.TrimSpace(target) == "" {
				ready = false
				break
			}
		}
		if !ready {
			continue
		}
		before, after := neighbor(pages, index-1), neighbor(pages, index+1)
		_, data, err := s.renderTranslatedPage(ctx, documentKey, source, pageNumber, page, before, after, false, renderer)
		if err != nil {
			return 0, fmt.Errorf("第 %d 页译文排版失败: %w", pageNumber, err)
		}
		if err := writeLeeRenderedPage(pagePath, data); err != nil {
			return 0, err
		}
		rendered[pageNumber] = true
		count := len(rendered)
		s.jobStage(jobKey, "render", "running", fmt.Sprintf("已逐页排版 %d / %d 页，完成页面可立即查看", count, len(pages)), count, len(pages))
	}
	return len(rendered), nil
}

func writeLeeRenderedPage(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	temporary, err := os.CreateTemp(filepath.Dir(path), ".page-*.pdf")
	if err != nil {
		return err
	}
	tempPath := temporary.Name()
	defer os.Remove(tempPath)
	if _, err := temporary.Write(data); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	if err := os.Rename(tempPath, path); err != nil {
		return fmt.Errorf("保存逐页译文失败: %w", err)
	}
	return nil
}

func (s *Server) persistLeeTranslationSegments(ctx context.Context, documentKey string, segments []translateSegment) error {
	tx, err := s.handle.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	stamp := nowStamp()
	for _, segment := range segments {
		if strings.TrimSpace(segment.Source) == "" || strings.TrimSpace(segment.Target) == "" {
			continue
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO translations(document_id,para_hash,source,target,updated_at) VALUES(?,?,?,?,?)
			ON CONFLICT(document_id,para_hash) DO UPDATE SET source=excluded.source,target=excluded.target,updated_at=excluded.updated_at`,
			documentKey, segment.Hash, segment.Source, segment.Target, stamp); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Server) runLeeRenderStage(ctx context.Context, jobKey string, config ai.Config, bridge *leeAICompatBridge, apiKey, baseURL, sourcePDF, sourceJSON, translatedDir string) error {
	// sourceJSON is <job>/ocr/normalized/document.v1.json.
	jobRoot := filepath.Clean(filepath.Join(filepath.Dir(sourceJSON), "..", ".."))
	renderSpec := map[string]any{
		"schema_version": "render.stage.v1", "stage": "render",
		"job":    map[string]any{"job_id": jobKey, "job_root": jobRoot, "workflow": "readx-library-background"},
		"inputs": map[string]any{"source_pdf": sourcePDF, "source_json": sourceJSON, "translations_dir": translatedDir, "translation_manifest": filepath.Join(translatedDir, "translation-manifest.json")},
		"params": map[string]any{
			"start_page": 0, "end_page": -1, "render_mode": "auto", "compile_workers": 0,
			"translated_pdf_name": "readx-translated.pdf", "font_unify_mode": "role_min",
			"source_cleanup_strategy": "pikepdf_text_strip", "engine": "rpr_fit",
			"model": config.ModelName(), "base_url": baseURL, "credential_ref": "env:READX_RETAIN_TRANSLATION_API_KEY",
			"api_protocol": "openai", "thinking": config.ReasoningEffort,
		},
	}
	path := filepath.Join(jobRoot, "render.stage.json")
	if err := writeLeeSpec(path, renderSpec); err != nil {
		return err
	}
	return s.runLeeStageCommand(ctx, jobKey, bridge, apiKey, "render-only", path, "")
}

func (s *Server) runLeeStageCommand(ctx context.Context, jobKey string, bridge *leeAICompatBridge, apiKey, command, specPath, translationUnitCacheDir string) error {
	return s.runLeeStageCommandWithHooks(ctx, jobKey, bridge, apiKey, command, specPath, translationUnitCacheDir, nil)
}

func (s *Server) runLeeStageCommandWithHooks(ctx context.Context, jobKey string, bridge *leeAICompatBridge, apiKey, command, specPath, translationUnitCacheDir string, onCheckpoint func([]int)) error {
	py, prefix, sitePackages, err := leePipelinePython(s.cfg.DataRoot)
	if err != nil {
		return err
	}
	backendRoot := filepath.Join(leeWorkspaceRoot(s.cfg.DataRoot), "vendor", "retainpdf", "backend")
	if resources := strings.TrimSpace(os.Getenv("READX_RESOURCES_DIR")); resources != "" {
		candidate := filepath.Join(resources, "vendor", "retainpdf", "backend")
		if existingFile(filepath.Join(candidate, "pipeline", "retainpdf_pipeline", "entrypoints", "console.py")) {
			backendRoot = candidate
		}
	}
	if _, err := os.Stat(filepath.Join(backendRoot, "pipeline", "retainpdf_pipeline", "entrypoints", "console.py")); err != nil {
		if sourceRoot := leeSourceRoot(); sourceRoot != "" {
			backendRoot = filepath.Join(sourceRoot, "vendor", "retainpdf", "backend")
		}
	}
	if _, err := os.Stat(filepath.Join(backendRoot, "pipeline", "retainpdf_pipeline", "entrypoints", "console.py")); err != nil {
		return errors.New("没有找到随 ReadX 提供的 LeePDF pipeline")
	}
	if bridge != nil {
		apiKey = bridge.Token
	}
	env := os.Environ()
	pythonPaths := []string{filepath.Join(backendRoot, "pipeline"), filepath.Join(backendRoot, "translation"), filepath.Join(backendRoot, "base"), filepath.Join(backendRoot, "math")}
	if prior := os.Getenv("PYTHONPATH"); prior != "" {
		pythonPaths = append(pythonPaths, prior)
	}
	if sitePackages != "" {
		pythonPaths = append(pythonPaths, sitePackages)
	}
	env = setEnv(env, "PYTHONPATH", strings.Join(pythonPaths, string(os.PathListSeparator)))
	env = setEnv(env, "PYTHONUTF8", "1")
	env = setEnv(env, "PYTHONIOENCODING", "utf-8")
	env = setEnv(env, "READX_RETAIN_TRANSLATION_API_KEY", apiKey)
	if translationUnitCacheDir != "" {
		env = setEnv(env, "RETAIN_TRANSLATION_UNIT_CACHE_DIR", translationUnitCacheDir)
	}
	workspace := leeWorkspaceRoot(s.cfg.DataRoot)
	resourceRoot := filepath.Join(workspace, "resources")
	if resources := strings.TrimSpace(os.Getenv("READX_RESOURCES_DIR")); resources != "" {
		if _, e := os.Stat(filepath.Join(resources, "rendering-engine", "engine", "bin", "rpr-retain.js")); e == nil {
			resourceRoot = resources
		}
	}
	env = setEnv(env, "RETAIN_RPR_ENGINE_DIR", filepath.Join(resourceRoot, "rendering-engine"))
	if node := os.Getenv("CBCT_NODE_BIN"); node != "" {
		env = setEnv(env, "RETAINPDF_NODE_BIN", node)
		env = setEnv(env, "ELECTRON_RUN_AS_NODE", "1")
	}
	nodeModules := filepath.Join(workspace, "node_modules")
	if resources := strings.TrimSpace(os.Getenv("READX_RESOURCES_DIR")); resources != "" {
		if _, e := os.Stat(filepath.Join(resources, "node_modules")); e == nil {
			nodeModules = filepath.Join(resources, "node_modules")
		}
	}
	env = setEnv(env, "RETAIN_RPR_NODE_MODULES_DIR", nodeModules)
	env = setEnv(env, "RETAIN_PDF_FONTS_DIR", filepath.Join(resourceRoot, "fonts"))
	args := append(prefix, "-m", "retainpdf_pipeline.entrypoints.console", command, "--spec", specPath)

	// Give Python up to 2.5s after cancel to flush its checkpoint before hard-killing the process tree.
	killCtx, cancelKill := context.WithCancel(context.Background())
	defer cancelKill()
	cmd := exec.CommandContext(killCtx, py, args...)
	proctree.Configure(cmd)
	cmd.Dir = filepath.Dir(specPath)
	cmd.Env = env
	logPath := filepath.Join(filepath.Dir(specPath), "retain-import.log")
	logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return fmt.Errorf("创建 Lee 日志失败: %w", err)
	}
	defer logFile.Close()
	writer := &leeImportLogWriter{
		sink:         logFile,
		observe:      func(event leeStageObservation) { s.leeImportObservation(jobKey, event) },
		onCheckpoint: onCheckpoint,
	}
	cmd.Stdout, cmd.Stderr = writer, writer
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("启动 Lee %s 阶段失败: %w", command, err)
	}
	waitDone := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			marker := filepath.Join(filepath.Dir(specPath), ".cancel-requested")
			_ = os.WriteFile(marker, []byte("cancelled\n"), 0o600)
			if cmd.Process != nil {
				_ = cmd.Process.Signal(os.Interrupt)
			}
			select {
			case <-waitDone:
			case <-time.After(2500 * time.Millisecond):
				cancelKill()
			}
		case <-waitDone:
		}
	}()
	err = cmd.Wait()
	close(waitDone)
	writer.flush()
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		detail := writer.failure
		if detail == "" {
			detail = tailTextFile(logPath, 6000)
		}
		if detail == "" {
			detail = err.Error()
		}
		return fmt.Errorf("Lee %s 阶段失败: %s", command, detail)
	}
	return nil
}

func writeLeeSpec(path string, spec map[string]any) error {
	encoded, err := json.Marshal(spec)
	if err != nil {
		return err
	}
	if err := os.WriteFile(path, encoded, 0o600); err != nil {
		return fmt.Errorf("写入 Lee 阶段参数失败: %w", err)
	}
	return nil
}

func loadLeeTranslationsIfPresent(dir string) ([]leePageTranslation, error) {
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	hasPage := false
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasPrefix(entry.Name(), "page-") && filepath.Ext(entry.Name()) == ".json" {
			hasPage = true
			break
		}
	}
	if !hasPage {
		return nil, nil
	}
	translations, err := loadLeeTranslations(dir)
	if err == nil {
		return translations, nil
	}
	if errors.Is(err, os.ErrNotExist) || strings.Contains(err.Error(), "没有生成可用的段落译文") {
		return nil, nil
	}
	return nil, err
}
