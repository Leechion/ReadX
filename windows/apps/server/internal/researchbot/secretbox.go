package researchbot

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// researchbot_secrets.value 静态加密：AES-256-GCM，密钥保存在 reader.db 之外的独立文件（0600），
// 单独导出/备份 reader.db 不会泄露明文密钥。AAD 绑定密钥名，防止密文在行之间被调换。
const secretCipherPrefix = "enc:v1:"

func secretKeyFilePath(dataRoot string) string {
	return filepath.Join(dataRoot, "app", "researchbot", "secrets.key")
}

// loadOrCreateSecretKey 读取或首次生成 32 字节主密钥；dataRoot 为空（单测）时使用进程内临时密钥。
func loadOrCreateSecretKey(dataRoot string) ([]byte, error) {
	if strings.TrimSpace(dataRoot) == "" {
		return randomBytes(32)
	}
	p := secretKeyFilePath(dataRoot)
	for attempt := 0; attempt < 2; attempt++ {
		raw, err := os.ReadFile(p)
		if err == nil {
			key, decErr := base64.StdEncoding.DecodeString(strings.TrimSpace(string(raw)))
			if decErr != nil || len(key) != 32 {
				return nil, fmt.Errorf("密钥文件损坏: %s", p)
			}
			return key, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		key, err := randomBytes(32)
		if err != nil {
			return nil, err
		}
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			return nil, err
		}
		f, err := os.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			if errors.Is(err, os.ErrExist) {
				continue // 并发创建：改读对方已写好的密钥
			}
			return nil, err
		}
		_, werr := f.WriteString(base64.StdEncoding.EncodeToString(key))
		if cerr := f.Close(); werr == nil {
			werr = cerr
		}
		if werr != nil {
			_ = os.Remove(p)
			return nil, werr
		}
		return key, nil
	}
	return nil, fmt.Errorf("无法初始化密钥文件: %s", p)
}

func randomBytes(n int) ([]byte, error) {
	b := make([]byte, n)
	if _, err := io.ReadFull(rand.Reader, b); err != nil {
		return nil, err
	}
	return b, nil
}

func newSecretAEAD(key []byte) (cipher.AEAD, error) {
	if len(key) != 32 {
		return nil, errors.New("密钥未初始化")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// sealSecret 加密密钥值；name 作为 AAD 绑定到具体行。
func sealSecret(key []byte, name, plain string) (string, error) {
	aead, err := newSecretAEAD(key)
	if err != nil {
		return "", err
	}
	nonce, err := randomBytes(aead.NonceSize())
	if err != nil {
		return "", err
	}
	out := aead.Seal(nonce, nonce, []byte(plain), []byte(name))
	return secretCipherPrefix + base64.StdEncoding.EncodeToString(out), nil
}

// openSecret 解密密钥值；无前缀的旧明文原样返回（迁移前兼容）。
func openSecret(key []byte, name, stored string) (string, error) {
	if !strings.HasPrefix(stored, secretCipherPrefix) {
		return stored, nil
	}
	aead, err := newSecretAEAD(key)
	if err != nil {
		return "", err
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(stored, secretCipherPrefix))
	if err != nil || len(raw) < aead.NonceSize() {
		return "", errors.New("密文格式无效")
	}
	ns := aead.NonceSize()
	plain, err := aead.Open(nil, raw[:ns], raw[ns:], []byte(name))
	if err != nil {
		return "", errors.New("密钥解密失败（密钥文件不匹配或数据被篡改）")
	}
	return string(plain), nil
}

// encryptLegacySecrets 把迁移前以明文落库的密钥原地加密，并尽力 VACUUM 清掉残留明文页。
func (s *Store) encryptLegacySecrets(ctx context.Context) error {
	rows, err := s.db.QueryContext(ctx, `SELECT name, value FROM researchbot_secrets WHERE value NOT LIKE ?`, secretCipherPrefix+"%")
	if err != nil {
		return err
	}
	type pending struct{ name, value string }
	var todo []pending
	for rows.Next() {
		var p pending
		if err := rows.Scan(&p.name, &p.value); err != nil {
			rows.Close()
			return err
		}
		todo = append(todo, p)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	for _, p := range todo {
		sealed, err := sealSecret(s.secretKey, p.name, p.value)
		if err != nil {
			return err
		}
		if _, err := s.db.ExecContext(ctx, `UPDATE researchbot_secrets SET value = ? WHERE name = ? AND value = ?`, sealed, p.name, p.value); err != nil {
			return err
		}
	}
	if len(todo) > 0 {
		_, _ = s.db.ExecContext(ctx, `VACUUM`)
	}
	return nil
}
