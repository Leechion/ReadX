package ai

import "testing"

func TestUnmarshalRelaxedJSONHandlesThinkLatexAndFences(t *testing.T) {
	type payload struct {
		Reply    string `json:"reply"`
		FilePath string `json:"filePath"`
		Content  string `json:"content"`
	}

	raw := `<think>{"ignore": true} checking \section</think>
Here is the fix:
` + "```json\n" + `{
  "reply": "已修复 \textbf{标题} 与公式",
  "filePath": "acl_latex.tex",
  "content": "\documentclass{article}
\begin{document}
\section{Intro}
Hello \cite{foo}
\end{document}",
}` + "\n```"

	var out payload
	if err := UnmarshalRelaxedJSON(raw, &out); err != nil {
		t.Fatalf("unexpected parse error: %v", err)
	}
	if out.FilePath != "acl_latex.tex" {
		t.Fatalf("unexpected filePath: %q", out.FilePath)
	}
	if out.Content == "" {
		t.Fatalf("expected repaired LaTeX content, got empty")
	}
}
