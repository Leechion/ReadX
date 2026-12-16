package researchbot

import (
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"cbctv2/server/internal/ai"
)

func decodeImageDataURL(dataURL string) (string, []byte, error) {
	if !strings.HasPrefix(dataURL, "data:") {
		return "", nil, fmt.Errorf("无效的图片数据")
	}
	comma := strings.IndexByte(dataURL, ',')
	if comma < 0 {
		return "", nil, fmt.Errorf("无效的图片数据")
	}
	meta := dataURL[len("data:"):comma]
	if !strings.Contains(meta, ";base64") {
		return "", nil, fmt.Errorf("图片必须使用 base64 编码")
	}
	mime := strings.ToLower(strings.TrimSpace(strings.Split(meta, ";")[0]))
	switch mime {
	case "image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif":
	default:
		return "", nil, fmt.Errorf("不支持的图片格式: %s", mime)
	}
	data, err := base64.StdEncoding.DecodeString(strings.TrimSpace(dataURL[comma+1:]))
	if err != nil {
		return "", nil, fmt.Errorf("图片解码失败")
	}
	if len(data) == 0 || len(data) > ai.MaxImageBytes {
		return "", nil, fmt.Errorf("图片为空或超过 8 MiB 上限")
	}
	if mime == "image/jpg" {
		mime = "image/jpeg"
	}
	return mime, data, nil
}

func imageExtension(mime string) string {
	switch mime {
	case "image/jpeg":
		return ".jpg"
	case "image/webp":
		return ".webp"
	case "image/gif":
		return ".gif"
	default:
		return ".png"
	}
}

// persistAttachments decodes uploaded image data URLs into files under the
// data root and replaces the payload with a local path for the agent turn.
func (e *Engine) persistAttachments(msgID string, attachments []MessageAttachment) ([]MessageAttachment, error) {
	out := make([]MessageAttachment, len(attachments))
	copy(out, attachments)
	imageCount := 0
	for i := range out {
		a := &out[i]
		if strings.EqualFold(a.Kind, "image") && strings.TrimSpace(a.DataURL) != "" {
			imageCount++
			if imageCount > 4 {
				return nil, fmt.Errorf("每条消息最多附带 4 张图片")
			}
			mime, data, err := decodeImageDataURL(a.DataURL)
			if err != nil {
				return nil, fmt.Errorf("图片 %s：%w", a.Name, err)
			}
			dir := filepath.Join(e.dataRoot, "app", "researchbot", "attachments")
			if err := os.MkdirAll(dir, 0o755); err != nil {
				return nil, fmt.Errorf("保存图片失败：%w", err)
			}
			target := filepath.Join(dir, fmt.Sprintf("%s-%d%s", msgID, i, imageExtension(mime)))
			if err := os.WriteFile(target, data, 0o600); err != nil {
				return nil, fmt.Errorf("保存图片失败：%w", err)
			}
			a.Path = target
			a.Mime = mime
			a.Size = len(data)
		}
		a.DataURL = ""
	}
	return out, nil
}

func attachmentImageMIME(a MessageAttachment) string {
	if mime := strings.TrimSpace(a.Mime); mime != "" {
		return ai.NormalizeImageMIME(mime)
	}
	switch strings.ToLower(filepath.Ext(a.Path)) {
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".webp":
		return "image/webp"
	case ".gif":
		return "image/gif"
	default:
		return "image/png"
	}
}

func loadAttachmentImages(attachments []MessageAttachment) []ai.ImageInput {
	var out []ai.ImageInput
	for _, a := range attachments {
		if !strings.EqualFold(a.Kind, "image") || strings.TrimSpace(a.Path) == "" {
			continue
		}
		if len(out) >= 4 {
			break
		}
		data, err := os.ReadFile(a.Path)
		if err != nil || len(data) == 0 || len(data) > ai.MaxImageBytes {
			continue
		}
		out = append(out, ai.ImageInput{Data: data, MIME: attachmentImageMIME(a)})
	}
	return out
}
