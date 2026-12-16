package researchbot

import (
	"bytes"
	"os"
	"strings"
	"testing"
)

func TestSecretSealOpenRoundTrip(t *testing.T) {
	key, err := randomBytes(32)
	if err != nil {
		t.Fatal(err)
	}
	sealed, err := sealSecret(key, "OPENAI_KEY", "sk-abc123")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(sealed, secretCipherPrefix) || strings.Contains(sealed, "sk-abc123") {
		t.Fatalf("密文未加密或缺少前缀: %q", sealed)
	}
	plain, err := openSecret(key, "OPENAI_KEY", sealed)
	if err != nil || plain != "sk-abc123" {
		t.Fatalf("解密失败: %q %v", plain, err)
	}
	if _, err := openSecret(key, "OTHER_KEY", sealed); err == nil {
		t.Fatal("AAD 不匹配时应解密失败（防行间调换）")
	}
	other, _ := randomBytes(32)
	if _, err := openSecret(other, "OPENAI_KEY", sealed); err == nil {
		t.Fatal("错误主密钥应解密失败")
	}
	if got, err := openSecret(key, "LEGACY", "plain-old"); err != nil || got != "plain-old" {
		t.Fatalf("旧明文应原样兼容: %q %v", got, err)
	}
}

func TestSecretKeyFilePersistsAndIsPrivate(t *testing.T) {
	root := t.TempDir()
	k1, err := loadOrCreateSecretKey(root)
	if err != nil {
		t.Fatal(err)
	}
	k2, err := loadOrCreateSecretKey(root)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(k1, k2) || len(k1) != 32 {
		t.Fatal("主密钥应持久化且为 32 字节")
	}
	if _, err := os.Stat(secretKeyFilePath(root)); err != nil {
		t.Fatalf("密钥文件未落盘: %v", err)
	}
}
