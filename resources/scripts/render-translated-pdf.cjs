#!/usr/bin/env node
/**
 * 生成保留排版的译文 PDF。
 *
 * 这是 ReadX 与 LeePDF 渲染引擎（lee-pdf-rendering，MIT）之间的桥：
 *   rpr_lee_input_v1 -> overlay.pdf（透明叠加层） -> 用 pdf-lib 叠回原 PDF。
 *
 * 由 Go server 以子进程调用；Electron 下用 ELECTRON_RUN_AS_NODE=1 复用自带 Node，
 * 不要求用户另装 Node。
 *
 * 用法：
 *   node render-translated-pdf.cjs --engine <dir> --input <json> --source <pdf>
 *        --output <pdf> --fonts <dir> --report <json>
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

class UsageError extends Error {}

function parseArgs(argv) {
  const options = { engine: "", input: "", source: "", output: "", fonts: "", report: "", page: "", extract: "", assemble: "", pagesManifest: "", typst: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (!name.startsWith("--")) throw new UsageError(`unknown argument ${name}`);
    const key = name.slice(2);
    if (!(key in options)) throw new UsageError(`unknown option --${key}`);
    if (index + 1 >= argv.length) throw new UsageError(`${name} needs a value`);
    const value = argv[++index];
    // --page 是页码（1 起），--extract 是开关，--typst 允许传命令名或路径：保留原值或按路径解析。
    options[key] = key === "page" || key === "extract" || key === "assemble"
      ? value
      : key === "typst"
        ? (value.includes("/") || value.includes("\\") ? path.resolve(value) : value)
        : path.resolve(value);
  }
  for (const [key, value] of Object.entries(options)) {
    if (["page", "extract", "assemble", "typst"].includes(key)) continue;
    if (key === "pagesManifest" && options.assemble !== "1") continue;
    if (options.assemble === "1" && ["engine", "input", "fonts", "report"].includes(key)) continue;
    if (!value) throw new UsageError(`missing --${key}`);
  }
  return options;
}

async function assemblePages(sourcePath, manifestPath, outputPath) {
  const { PDFDocument } = require("pdf-lib");
  const source = await PDFDocument.load(fs.readFileSync(sourcePath));
  const sourcePages = source.getPages();
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!Array.isArray(manifest.pages) || manifest.pages.length !== sourcePages.length) {
    throw new Error(`待组装页数 ${manifest.pages?.length ?? 0} 与原 PDF 页数 ${sourcePages.length} 不一致`);
  }
  const output = await PDFDocument.create();
  for (let index = 0; index < sourcePages.length; index += 1) {
    const renderedPath = manifest.pages[index];
    if (typeof renderedPath === "string" && renderedPath) {
      const rendered = await PDFDocument.load(fs.readFileSync(renderedPath));
      if (rendered.getPageCount() !== 1) throw new Error(`第 ${index + 1} 页渲染文件不是单页 PDF`);
      const [copied] = await output.copyPages(rendered, [0]);
      output.addPage(copied);
    } else {
      const [copied] = await output.copyPages(source, [index]);
      output.addPage(copied);
    }
  }
  fs.writeFileSync(outputPath, await output.save());
}

// 没有可翻译的正文（公式/表格/图片页）：原样抽出一页，不跑排版引擎。
async function copySinglePage(sourcePath, pageNumber, outputPath) {
  const { PDFDocument } = require("pdf-lib");
  const source = await PDFDocument.load(fs.readFileSync(sourcePath));
  const sourcePages = source.getPages();
  if (pageNumber < 1 || pageNumber > sourcePages.length) {
    throw new Error(`页码 ${pageNumber} 超出原 PDF 页数 ${sourcePages.length}`);
  }
  const output = await PDFDocument.create();
  const [copied] = await output.copyPages(source, [pageNumber - 1]);
  output.addPage(copied);
  fs.writeFileSync(outputPath, await output.save());
}

// --page 让阅读器能只重排一页：输入只有一页，输出也只含这一页。
// 不给 --page 时保持原行为（整份叠加层逐页合并回原 PDF）。
async function mergeOverlay(sourcePath, overlayPath, outputPath, pageNumber) {
  const { PDFDocument } = require("pdf-lib");
  const overlay = await PDFDocument.load(fs.readFileSync(overlayPath));
  const overlayPages = overlay.getPages();
  if (pageNumber > 0) {
    const source = await PDFDocument.load(fs.readFileSync(sourcePath));
    const sourcePages = source.getPages();
    if (pageNumber > sourcePages.length) {
      throw new Error(`页码 ${pageNumber} 超出原 PDF 页数 ${sourcePages.length}`);
    }
    if (overlayPages.length !== 1) {
      throw new Error(`单页渲染应只有 1 页叠加层，实际 ${overlayPages.length} 页`);
    }
    const output = await PDFDocument.create();
    const [copied] = await output.copyPages(source, [pageNumber - 1]);
    output.addPage(copied);
    const target = output.getPages()[0];
    const embedded = await output.embedPage(overlayPages[0]);
    target.drawPage(embedded, {
      x: 0,
      y: 0,
      width: target.getWidth(),
      height: target.getHeight(),
    });
    fs.writeFileSync(outputPath, await output.save());
    return;
  }
  const source = await PDFDocument.load(fs.readFileSync(sourcePath));
  const sourcePages = source.getPages();
  if (overlayPages.length !== sourcePages.length) {
    throw new Error(`叠加层页数 ${overlayPages.length} 与原 PDF 页数 ${sourcePages.length} 不一致`);
  }
  for (let index = 0; index < sourcePages.length; index += 1) {
    const target = sourcePages[index];
    const embedded = await source.embedPage(overlayPages[index]);
    target.drawPage(embedded, {
      x: 0,
      y: 0,
      width: target.getWidth(),
      height: target.getHeight(),
    });
  }
  const bytes = await source.save();
  fs.writeFileSync(outputPath, bytes);
}

function loadEngine(engineDir) {
  const root = path.join(engineDir, "engine");
  const entry = path.join(root, "src", "lee", "run.js");
  if (!fs.existsSync(entry)) throw new Error(`找不到渲染引擎入口 ${entry}`);
  const searchPaths = [
    engineDir,
    path.dirname(root),
    path.join(engineDir, "node_modules"),
    path.join(path.dirname(engineDir), "node_modules"),
    process.env.LEE_RPR_NODE_MODULES_DIR || "",
    ...(process.env.NODE_PATH ? process.env.NODE_PATH.split(path.delimiter) : []),
  ].filter(Boolean);
  // mathjax-full 在发布包里被裁剪过（components/ 被移除），包内 package.json 的
  // main 指向不存在的文件；引擎实际只加载 js/ 子路径，预检也必须按子路径解析。
  for (const dependency of ["fontkit", "mathjax-full/js/mathjax.js"]) {
    try {
      require.resolve(dependency, { paths: searchPaths });
    } catch {
      throw new Error(`渲染引擎缺少依赖 ${dependency}，请确认 resources/node_modules 完整或设置 LEE_RPR_NODE_MODULES_DIR / NODE_PATH`);
    }
  }
  return { root, runLee: require(entry).runLee };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.assemble === "1") {
    await assemblePages(options.source, options.pagesManifest, options.output);
    process.stdout.write(JSON.stringify({ ok: true, pages: JSON.parse(fs.readFileSync(options.pagesManifest, "utf8")).pages.length }) + "\n");
    return;
  }
  if (options.extract === "1") {
    // 没有正文可翻译：只抽出原页，报告按 0 块交付，调用方据此显示“保留原页”。
    await copySinglePage(options.source, Number(options.page || 0), options.output);
    const report = {
      engine: { name: "extract", version: "", commit: "" },
      pages: [],
      blocks: [],
      collisions: [],
      math: { failed: [] },
      timings: { totalMs: 0 },
      inputStats: { pages: 1, blocks: 0, extracted: true },
    };
    fs.writeFileSync(options.report, JSON.stringify(report, null, 2));
    process.stdout.write(JSON.stringify({ ok: true, pages: 0, blocks: 0, overflow: 0, collisions: 0, formulas_failed: 0, ms: 0, extracted: true }) + "\n");
    return;
  }
  const input = JSON.parse(fs.readFileSync(options.input, "utf8"));
  const { runLee } = loadEngine(options.engine);
  const workDir = fs.mkdtempSync(path.join(path.dirname(options.output), ".render-"));
  const typstBin = options.typst || process.env.TYPST_BIN || "";
  const preferTypst = Boolean(typstBin) && String(process.env.READX_RPR_OUTPUT || "").trim().toLowerCase() !== "pdf";
  try {
    const runPass = (payload, dir) => {
      if (preferTypst) {
        try {
          return runLee(payload, {
            outDir: dir,
            output: "typst",
            typst: { bin: typstBin, fontPaths: [options.fonts] },
          });
        } catch (typstErr) {
          process.stderr.write(
            JSON.stringify({ warn: `typst 编译失败，回退内置 PDF 输出: ${String(typstErr && typstErr.message ? typstErr.message : typstErr)}` }) + "\n",
          );
        }
      }
      return runLee(payload, {
        outDir: dir,
        output: "pdf",
        typst: { fontPaths: [options.fonts] },
      });
    };

    let bestPayload = input;
    let bestDir = path.join(workDir, "pass-0");
    let result = runPass(bestPayload, bestDir);

    // 碰撞兜底修复：当 runLee 报告文字与文字重叠时，温和收缩碰撞上方块的最大高度/字号并重排（最多 3 轮）
    const textCollisions = (rep) =>
      (rep.collisions || []).filter(
        (c) => c && c.kind === "text" && Number(c.overlap?.x || 0) > 0.5 && Number(c.overlap?.y || 0) > 0.3,
      );

    let bestCollisions = textCollisions(result.report).length;
    if (bestCollisions > 0) {
      let working = JSON.parse(JSON.stringify(bestPayload));
      for (let round = 1; round <= 3 && bestCollisions > 0; round += 1) {
        const hits = textCollisions(result.report);
        let mutated = false;
        const blockById = new Map();
        for (const pg of working.pages || []) {
          for (const blk of pg.blocks || []) blockById.set(String(blk.id), blk);
        }
        const touched = new Set();
        for (const hit of hits) {
          const ba = blockById.get(String(hit.a));
          const bb = blockById.get(String(hit.b));
          if (!ba || !bb) continue;
          const upper = ba.content_box[1] <= bb.content_box[1] ? ba : bb;
          const lower = upper === ba ? bb : ba;
          if (touched.has(upper.id)) continue;
          touched.add(upper.id);
          const overlapY = Math.max(0.5, Number(hit.overlap?.y || 0.5));
          const curMaxH = Number(upper.fit?.max_height_pt ?? (upper.content_box[3] - upper.content_box[1]));
          const nextMaxH = Math.max(6.0, curMaxH - overlapY - 0.6);
          if (upper.fit) {
            if (nextMaxH < curMaxH - 0.1) {
              upper.fit.max_height_pt = Math.round(nextMaxH * 1000) / 1000;
              mutated = true;
            }
            const curFont = Number(upper.font_size_pt || 9.0);
            if (curFont > 5.2) {
              const nextFont = Math.max(4.8, Math.round((curFont - Math.min(1.0, overlapY * 0.45 + 0.3)) * 100) / 100);
              if (nextFont < curFont) {
                upper.font_size_pt = nextFont;
                upper.fit.max_font_size_pt = nextFont;
                upper.fit.min_font_size_pt = Math.min(Number(upper.fit.min_font_size_pt || 4.8), Math.max(4.2, Math.round(nextFont * 0.65 * 100) / 100));
                mutated = true;
              }
            }
          }
          // 若上方块内容底边伸入下方块顶边，同步收紧上方 content_box 底边（cover_box 保持不变）
          if (upper.content_box[3] > lower.content_box[1] - 0.8 && lower.content_box[1] - upper.content_box[1] >= 7.0) {
            upper.content_box[3] = Math.round((lower.content_box[1] - 0.8) * 1000) / 1000;
            mutated = true;
          }
        }
        if (!mutated) break;
        const passDir = path.join(workDir, `pass-${round}`);
        const candidate = runPass(working, passDir);
        const candCollisions = textCollisions(candidate.report).length;
        if (candCollisions < bestCollisions) {
          result = candidate;
          bestCollisions = candCollisions;
          bestPayload = working;
        } else {
          break;
        }
      }
    }
    await mergeOverlay(options.source, result.overlayPdf, options.output, Number(options.page || 0));
    const report = {
      engine: result.report.engine,
      pages: result.report.pages,
      blocks: result.report.blocks,
      collisions: result.report.collisions,
      math: result.report.math,
      timings: result.report.timings,
      inputStats: {
        pages: input.pages.length,
        blocks: input.pages.reduce((total, page) => total + (page.blocks || []).length, 0),
      },
    };
    fs.writeFileSync(options.report, JSON.stringify(report, null, 2));
    process.stdout.write(
      JSON.stringify({
        ok: true,
        pages: report.pages.length,
        blocks: report.blocks.length,
        overflow: report.blocks.filter((block) => block.overflow).length,
        collisions: report.collisions.length,
        formulas_failed: report.math.failed.length,
        ms: report.timings.totalMs,
      }) + "\n",
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  const usage = error instanceof UsageError;
  process.stderr.write(
    JSON.stringify({ error: String(error && error.message ? error.message : error).split("\n").join(" | ") }) + "\n",
  );
  process.exitCode = usage ? 2 : 1;
});
