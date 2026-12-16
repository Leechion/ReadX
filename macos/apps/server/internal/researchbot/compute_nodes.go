package researchbot

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"

	"cbctv2/server/internal/autoresearch"
)

func computeNodeSecretName(nodeID string) string {
	return "COMPUTE_NODE_" + strings.ToUpper(strings.TrimSpace(nodeID))
}

func computeNodeSecretAAD(nodeID string) string {
	return "node:" + strings.TrimSpace(nodeID)
}

func (s *Store) ListComputeNodes(ctx context.Context) ([]ComputeNode, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, name, kind, host, port, ssh_user, proxy_jump, auth_kind, auth_ref,
		       host_fingerprint, env_init_cmd, last_hardware_json, last_probed_at,
		       created_at, updated_at
		FROM researchbot_compute_nodes
		ORDER BY CASE WHEN id = 'local' THEN 0 ELSE 1 END, created_at ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]ComputeNode, 0)
	hasLocal := false
	for rows.Next() {
		var n ComputeNode
		var hwJSON string
		if err := rows.Scan(
			&n.ID, &n.Name, &n.Kind, &n.Host, &n.Port, &n.SSHUser, &n.ProxyJump,
			&n.AuthKind, &n.AuthRef, &n.HostFingerprint, &n.EnvInitCmd,
			&hwJSON, &n.LastProbedAt, &n.CreatedAt, &n.UpdatedAt,
		); err != nil {
			return nil, err
		}
		if n.ID == "local" {
			hasLocal = true
		}
		if hwJSON != "" && hwJSON != "{}" && hwJSON != "null" {
			var hw ComputeNodeHardware
			if json.Unmarshal([]byte(hwJSON), &hw) == nil && (hw.Tier != "" || hw.Accelerator != "" || len(hw.GPUs) > 0) {
				n.LastHardware = &hw
			}
		}
		if n.AuthKind == "secret_key" || n.AuthKind == "secret_password" {
			n.HasSecret = strings.TrimSpace(n.AuthRef) != ""
		}
		out = append(out, n)
	}
	if !hasLocal {
		out = append([]ComputeNode{{
			ID:       "local",
			Name:     "本机算力 (Local)",
			Kind:     "local",
			AuthKind: "local",
		}}, out...)
	}
	return out, rows.Err()
}

func (s *Store) GetComputeNode(ctx context.Context, id string) (*ComputeNode, error) {
	needle := strings.TrimSpace(id)
	if needle == "" {
		needle = "local"
	}
	list, err := s.ListComputeNodes(ctx)
	if err != nil {
		return nil, err
	}
	for i := range list {
		if list[i].ID == needle {
			return &list[i], nil
		}
	}
	return nil, nil
}

func (s *Store) SaveComputeNode(ctx context.Context, in ComputeNodeSaveInput) (*ComputeNode, error) {
	now := nowISO()
	id := strings.TrimSpace(in.ID)
	if id == "" {
		id = newID("node")
	}
	kind := strings.TrimSpace(in.Kind)
	if id == "local" {
		kind = "local"
	} else if kind != "local" {
		kind = "remote_ssh"
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		if kind == "local" {
			name = "本机算力 (Local)"
		} else {
			name = strings.TrimSpace(in.Host)
		}
	}
	if kind == "remote_ssh" && strings.TrimSpace(in.Host) == "" {
		return nil, fmt.Errorf("远程算力服务器 Host 不能为空")
	}
	if kind == "remote_ssh" && strings.TrimSpace(in.SSHUser) == "" {
		return nil, fmt.Errorf("远程算力服务器 SSH 用户名不能为空")
	}
	port := in.Port
	if kind == "remote_ssh" && port <= 0 {
		port = 22
	}
	authKind := strings.TrimSpace(in.AuthKind)
	if kind == "local" {
		authKind = "local"
	} else if authKind != "key_path" && authKind != "secret_key" && authKind != "secret_password" && authKind != "ssh_agent" {
		authKind = "key_path"
	}

	existing, _ := s.GetComputeNode(ctx, id)
	authRef := strings.TrimSpace(in.AuthRef)
	if authKind == "secret_key" || authKind == "secret_password" {
		secretName := computeNodeSecretName(id)
		if strings.TrimSpace(in.SecretValue) != "" {
			sealed, err := sealSecret(s.secretKey, computeNodeSecretAAD(id), in.SecretValue)
			if err != nil {
				return nil, fmt.Errorf("加密服务器凭据失败: %w", err)
			}
			_, err = s.db.ExecContext(ctx, `
				INSERT INTO researchbot_secrets (name, masked, value, delivery, created_at, updated_at)
				VALUES (?, ?, ?, 'file', ?, ?)
				ON CONFLICT(name) DO UPDATE SET
					masked = excluded.masked,
					value = excluded.value,
					delivery = 'file',
					updated_at = excluded.updated_at
			`, secretName, maskSecret(in.SecretValue), sealed, now, now)
			if err != nil {
				return nil, err
			}
			authRef = secretName
		} else if existing != nil && existing.AuthRef != "" {
			authRef = existing.AuthRef
		} else {
			return nil, fmt.Errorf("请填写 SSH 私钥或密码")
		}
	}

	fingerprint := strings.TrimSpace(in.HostFingerprint)
	if fingerprint == "" && existing != nil {
		fingerprint = existing.HostFingerprint
	}
	createdAt := now
	hwJSON := "{}"
	lastProbed := ""
	if existing != nil {
		if existing.CreatedAt != "" {
			createdAt = existing.CreatedAt
		}
		if existing.LastHardware != nil {
			hwJSON = marshalJSON(existing.LastHardware, "{}")
		}
		lastProbed = existing.LastProbedAt
	}

	_, err := s.db.ExecContext(ctx, `
		INSERT INTO researchbot_compute_nodes (
			id, name, kind, host, port, ssh_user, proxy_jump, auth_kind, auth_ref,
			host_fingerprint, env_init_cmd, last_hardware_json, last_probed_at,
			created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			name = excluded.name,
			kind = excluded.kind,
			host = excluded.host,
			port = excluded.port,
			ssh_user = excluded.ssh_user,
			proxy_jump = excluded.proxy_jump,
			auth_kind = excluded.auth_kind,
			auth_ref = excluded.auth_ref,
			host_fingerprint = excluded.host_fingerprint,
			env_init_cmd = excluded.env_init_cmd,
			updated_at = excluded.updated_at
	`,
		id, name, kind, strings.TrimSpace(in.Host), port, strings.TrimSpace(in.SSHUser),
		strings.TrimSpace(in.ProxyJump), authKind, authRef, fingerprint,
		strings.TrimSpace(in.EnvInitCmd), hwJSON, lastProbed, createdAt, now,
	)
	if err != nil {
		return nil, err
	}
	return s.GetComputeNode(ctx, id)
}

func (s *Store) UpdateComputeNodeProbe(ctx context.Context, id string, hw ComputeNodeHardware, fingerprint string) error {
	now := nowISO()
	id = strings.TrimSpace(id)
	if id == "" {
		id = "local"
	}
	hwJSON := marshalJSON(hw, "{}")
	if strings.TrimSpace(fingerprint) != "" {
		_, err := s.db.ExecContext(ctx, `
			UPDATE researchbot_compute_nodes
			SET last_hardware_json = ?, last_probed_at = ?, host_fingerprint = CASE WHEN host_fingerprint = '' THEN ? ELSE host_fingerprint END, updated_at = ?
			WHERE id = ?
		`, hwJSON, now, strings.TrimSpace(fingerprint), now, id)
		return err
	}
	_, err := s.db.ExecContext(ctx, `
		UPDATE researchbot_compute_nodes
		SET last_hardware_json = ?, last_probed_at = ?, updated_at = ?
		WHERE id = ?
	`, hwJSON, now, now, id)
	return err
}

func (s *Store) DeleteComputeNode(ctx context.Context, id string) error {
	id = strings.TrimSpace(id)
	if id == "" || id == "local" {
		return fmt.Errorf("不能删除本机算力节点")
	}
	_, _ = s.db.ExecContext(ctx, `DELETE FROM researchbot_secrets WHERE name = ? AND delivery = 'file'`, computeNodeSecretName(id))
	_, err := s.db.ExecContext(ctx, `DELETE FROM researchbot_compute_nodes WHERE id = ?`, id)
	return err
}

// ResolveComputeNodeConfig builds an in-memory RemoteNodeConfig with decrypted SSH credentials.
// Strictly for Go autoresearch execution layer; never exposed to LLM prompts or HTTP responses.
func (s *Store) ResolveComputeNodeConfig(ctx context.Context, id string) (*autoresearch.RemoteNodeConfig, error) {
	node, err := s.GetComputeNode(ctx, id)
	if err != nil {
		return nil, err
	}
	if node == nil || node.Kind == "local" {
		return &autoresearch.RemoteNodeConfig{
			ID:   "local",
			Name: "本机算力 (Local)",
			Kind: "local",
		}, nil
	}
	cfg := &autoresearch.RemoteNodeConfig{
		ID:              node.ID,
		Name:            node.Name,
		Kind:            node.Kind,
		Host:            node.Host,
		Port:            node.Port,
		SSHUser:         node.SSHUser,
		ProxyJump:       node.ProxyJump,
		AuthKind:        node.AuthKind,
		AuthRef:         node.AuthRef,
		HostFingerprint: node.HostFingerprint,
		EnvInitCmd:      node.EnvInitCmd,
	}
	if node.AuthKind == "secret_key" || node.AuthKind == "secret_password" {
		secretName := node.AuthRef
		if secretName == "" {
			secretName = computeNodeSecretName(node.ID)
		}
		var stored string
		err := s.db.QueryRowContext(ctx, `SELECT value FROM researchbot_secrets WHERE name = ?`, secretName).Scan(&stored)
		if err != nil {
			if err == sql.ErrNoRows {
				return nil, fmt.Errorf("服务器 %s 的加密凭据不存在，请重新配置", node.Name)
			}
			return nil, err
		}
		plain, decErr := openSecret(s.secretKey, computeNodeSecretAAD(node.ID), stored)
		if decErr != nil {
			return nil, fmt.Errorf("解密服务器 %s 凭据失败: %w", node.Name, decErr)
		}
		cfg.SecretPlain = plain
	}
	return cfg, nil
}
