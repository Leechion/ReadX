package ai

import (
	"encoding/json"
	"regexp"
	"strings"
)

var (
	thinkBlockRE        = regexp.MustCompile(`(?is)<think>.*?</think>|<reasoning>.*?</reasoning>`)
	jsonFenceEdgeRE     = regexp.MustCompile("(?is)^```(?:json)?\\s*|\\s*```$")
	unquotedJSONKeyRE   = regexp.MustCompile(`([{,]\s*)([A-Za-z_][A-Za-z0-9_-]*)(\s*:)`)
	trailingJSONCommaRE = regexp.MustCompile(`,(\s*[}\]])`)
	unicodeEscapeHexRE  = regexp.MustCompile(`^[0-9a-fA-F]{4}$`)
)

// extractJSONObject 容忍模型在 JSON 外裹一层 ```json 围栏或前后解说。
// 导出给其它「模型只回 JSON」的调用方复用，避免到处复制一份查找逻辑。
func extractJSONObject(raw string) string {
	return ExtractJSONObject(raw)
}

// StripThinkingBlocks drops reasoning wrapper tags before JSON extraction.
func StripThinkingBlocks(raw string) string {
	return strings.TrimSpace(thinkBlockRE.ReplaceAllString(raw, ""))
}

// ExtractJSONObject 找出文本里第一个 { 到最后一个 } 之间的内容（先剥离思考标签与代码围栏）。
func ExtractJSONObject(raw string) string {
	text := StripThinkingBlocks(raw)
	text = strings.TrimSpace(jsonFenceEdgeRE.ReplaceAllString(text, ""))
	if start := strings.Index(text, "{"); start >= 0 {
		if end := strings.LastIndex(text, "}"); end > start {
			return text[start : end+1]
		}
	}
	return text
}

// escapeRawControlCharsInJSONStrings escapes raw newlines/tabs/CRs inside JSON
// string literals when a model emits unescaped multiline LaTeX content.
func escapeRawControlCharsInJSONStrings(text string) string {
	var out strings.Builder
	out.Grow(len(text) + 16)
	inString := false
	escaped := false
	for i := 0; i < len(text); i++ {
		ch := text[i]
		if !inString {
			if ch == '"' {
				inString = true
			}
			out.WriteByte(ch)
			continue
		}
		if escaped {
			escaped = false
			out.WriteByte(ch)
			continue
		}
		if ch == '\\' {
			escaped = true
			out.WriteByte(ch)
			continue
		}
		if ch == '"' {
			inString = false
			out.WriteByte(ch)
			continue
		}
		switch ch {
		case '\n':
			out.WriteString(`\n`)
		case '\r':
			out.WriteString(`\r`)
		case '\t':
			out.WriteString(`\t`)
		default:
			if ch < 0x20 {
				continue
			}
			out.WriteByte(ch)
		}
	}
	return out.String()
}

// EscapeLatexBackslashesInJSON fixes unescaped LaTeX backslashes inside JSON
// string literals while preserving standard JSON escapes (\n, \t, \", \\, \uXXXX).
func EscapeLatexBackslashesInJSON(text string) string {
	var out strings.Builder
	out.Grow(len(text) + 16)
	for index := 0; index < len(text); {
		if text[index] != '\\' || index+1 >= len(text) {
			out.WriteByte(text[index])
			index++
			continue
		}
		next := text[index+1]
		if next == '"' || next == '\\' || next == '/' {
			out.WriteString(text[index : index+2])
			index += 2
			continue
		}
		if next == 'u' && index+6 <= len(text) && unicodeEscapeHexRE.MatchString(text[index+2:index+6]) {
			out.WriteString(text[index : index+6])
			index += 6
			continue
		}
		if strings.ContainsRune("bfnrt", rune(next)) {
			after := byte(0)
			if index+2 < len(text) {
				after = text[index+2]
			}
			if after < 'a' || after > 'z' {
				out.WriteString(text[index : index+2])
				index += 2
				continue
			}
		}
		out.WriteString(`\\`)
		index++
	}
	return out.String()
}

// UnmarshalRelaxedJSON parses JSON returned by LLMs, tolerating thinking blocks,
// Markdown fences, trailing commas, unquoted keys, raw multiline strings, and
// unescaped LaTeX commands such as \section or \textbf.
func UnmarshalRelaxedJSON(raw string, target any) error {
	extracted := ExtractJSONObject(raw)
	if err := json.Unmarshal([]byte(extracted), target); err == nil {
		return nil
	}
	repaired := EscapeLatexBackslashesInJSON(extracted)
	repaired = escapeRawControlCharsInJSONStrings(repaired)
	repaired = unquotedJSONKeyRE.ReplaceAllString(repaired, `${1}"${2}"${3}`)
	repaired = trailingJSONCommaRE.ReplaceAllString(repaired, `${1}`)
	return json.Unmarshal([]byte(repaired), target)
}
