package httpapi

import (
	"errors"
	"net/http"
	"sort"
	"strings"
	"unicode/utf8"

	"cbctv2/server/internal/appstate"
)

const graphOverridesKey = "knowledge-graph.overrides"

// graphOverrides 是用户整理层，独立于模型抽取结果保存，重抽论文不会覆盖它。
type graphOverrides struct {
	Renames map[string]string `json:"renames"`
	Merges  [][]string        `json:"merges"`
	Hidden  []string          `json:"hidden"`
}

func emptyGraphOverrides() graphOverrides {
	return graphOverrides{Renames: map[string]string{}, Merges: [][]string{}, Hidden: []string{}}
}

func normalizeGraphOverrides(value graphOverrides) graphOverrides {
	clean := emptyGraphOverrides()
	sources := make([]string, 0, len(value.Renames))
	for source := range value.Renames {
		sources = append(sources, source)
	}
	sort.Strings(sources)
	for _, source := range sources {
		target := value.Renames[source]
		source = strings.TrimSpace(source)
		target = strings.TrimSpace(target)
		if source != "" && target != "" && normalizeEntityID(source) != normalizeEntityID(target) {
			clean.Renames[source] = target
		}
	}
	for _, group := range value.Merges {
		seen := map[string]bool{}
		labels := make([]string, 0, len(group))
		for _, label := range group {
			label = strings.TrimSpace(label)
			key := normalizeEntityID(label)
			if label != "" && key != "" && !seen[key] {
				labels = append(labels, label)
				seen[key] = true
			}
		}
		if len(labels) >= 2 {
			clean.Merges = append(clean.Merges, labels)
		}
	}
	hidden := map[string]bool{}
	for _, label := range value.Hidden {
		label = strings.TrimSpace(label)
		key := normalizeEntityID(label)
		if label != "" && key != "" && !hidden[key] {
			clean.Hidden = append(clean.Hidden, label)
			hidden[key] = true
		}
	}
	sort.Strings(clean.Hidden)
	sort.Slice(clean.Merges, func(i, j int) bool {
		return strings.Join(clean.Merges[i], "\x00") < strings.Join(clean.Merges[j], "\x00")
	})
	return clean
}

func validateGraphOverrides(value graphOverrides) error {
	if len(value.Renames) > 100 || len(value.Merges) > 100 || len(value.Hidden) > 500 {
		return errors.New("图谱整理规则数量超出限制")
	}
	validateLabel := func(label string) bool {
		return utf8.RuneCountInString(strings.TrimSpace(label)) <= 160
	}
	for source, target := range value.Renames {
		if !validateLabel(source) || !validateLabel(target) || strings.TrimSpace(source) == "" || strings.TrimSpace(target) == "" {
			return errors.New("实体名称不能为空且不能超过 160 个字符")
		}
	}
	for _, group := range value.Merges {
		if len(group) < 2 || len(group) > 20 {
			return errors.New("每组手动合并须包含 2 到 20 个实体")
		}
		for _, label := range group {
			if !validateLabel(label) || strings.TrimSpace(label) == "" {
				return errors.New("实体名称不能为空且不能超过 160 个字符")
			}
		}
	}
	for _, label := range value.Hidden {
		if !validateLabel(label) || strings.TrimSpace(label) == "" {
			return errors.New("实体名称不能为空且不能超过 160 个字符")
		}
	}
	return nil
}

func (s *Server) handleGraphOverrides(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		value, _, err := appstate.Load[graphOverrides](r.Context(), s.appStateStore, graphOverridesKey)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "读取图谱整理规则失败: "+err.Error())
			return
		}
		writeJSON(w, http.StatusOK, normalizeGraphOverrides(value))
	case http.MethodPut:
		var value graphOverrides
		if err := decodeJSON(w, r, &value); err != nil {
			return
		}
		if err := validateGraphOverrides(value); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		value = normalizeGraphOverrides(value)
		if err := appstate.Save(r.Context(), s.appStateStore, graphOverridesKey, value); err != nil {
			writeError(w, http.StatusInternalServerError, "保存图谱整理规则失败: "+err.Error())
			return
		}
		writeJSON(w, http.StatusOK, value)
	default:
		writeError(w, http.StatusMethodNotAllowed, "不支持的图谱整理操作")
	}
}

// applyGraphOverrides 在合并完模型输出后应用用户整理。规则按 label/alias 精确归一化匹配，
// 不使用模糊匹配；合并仍遵守 conclusion 类型隔离。返回旧 ID 到新 ID 的映射以重写关系端点。
func applyGraphOverrides(nodes []graphNode, value graphOverrides) ([]graphNode, map[string]string) {
	value = normalizeGraphOverrides(value)
	current := make([]graphNode, len(nodes))
	copy(current, nodes)
	remap := map[string]string{}
	remember := func(oldID, newID string) {
		if oldID == newID {
			return
		}
		for key, value := range remap {
			if value == oldID {
				remap[key] = newID
			}
		}
		remap[oldID] = newID
	}
	find := func(label string) int {
		key := normalizeEntityID(label)
		if key == "" {
			return -1
		}
		found := -1
		for i, node := range current {
			if node.ID == "" {
				continue
			}
			matches := normalizeEntityID(node.Label) == key
			for _, alias := range node.Aliases {
				matches = matches || normalizeEntityID(alias) == key
			}
			if matches {
				if found >= 0 && found != i {
					return -1
				}
				found = i
			}
		}
		return found
	}
	sources := make([]string, 0, len(value.Renames))
	for source := range value.Renames {
		sources = append(sources, source)
	}
	sort.Strings(sources)
	seenLabels := make([]map[string]bool, len(current))
	for i := range current {
		seenLabels[i] = map[string]bool{normalizeEntityID(current[i].Label): true}
	}
	for pass := 0; pass < len(sources); pass++ {
		changed := false
		for _, source := range sources {
			target := value.Renames[source]
			index := find(source)
			if index < 0 || seenLabels[index][normalizeEntityID(target)] {
				continue
			}
			if targetIndex := find(target); targetIndex >= 0 && targetIndex != index {
				continue
			}
			node := &current[index]
			oldID := node.ID
			if !hasString(node.Aliases, node.Label) {
				node.Aliases = append(node.Aliases, node.Label)
			}
			node.Label = target
			node.ID = graphNodeID(node.Label, node.Kind)
			seenLabels[index][normalizeEntityID(target)] = true
			remember(oldID, node.ID)
			changed = true
		}
		if !changed {
			break
		}
	}
	for _, group := range value.Merges {
		indices := []int{}
		seen := map[int]bool{}
		for _, label := range group {
			index := find(label)
			if index >= 0 && !seen[index] {
				indices = append(indices, index)
				seen[index] = true
			}
		}
		if len(indices) < 2 {
			continue
		}
		primary := indices[0]
		compatible := true
		for _, index := range indices[1:] {
			if !graphKindsCanMerge(current[primary].Kind, current[index].Kind) {
				compatible = false
				break
			}
		}
		if !compatible {
			continue
		}
		keep := &current[primary]
		remove := map[int]bool{}
		for _, index := range indices[1:] {
			other := current[index]
			for _, key := range other.Docs {
				if !hasString(keep.Docs, key) {
					keep.Docs = append(keep.Docs, key)
				}
			}
			if !hasString(keep.Aliases, other.Label) && normalizeEntityID(other.Label) != normalizeEntityID(keep.Label) {
				keep.Aliases = append(keep.Aliases, other.Label)
			}
			for _, alias := range other.Aliases {
				if normalizeEntityID(alias) != normalizeEntityID(keep.Label) && !hasString(keep.Aliases, alias) {
					keep.Aliases = append(keep.Aliases, alias)
				}
			}
			remember(other.ID, keep.ID)
			remove[index] = true
		}
		next := make([]graphNode, 0, len(current)-len(remove))
		for index, node := range current {
			if !remove[index] {
				next = append(next, node)
			}
		}
		current = next
	}
	hidden := map[string]bool{}
	for _, label := range value.Hidden {
		hidden[normalizeEntityID(label)] = true
	}
	for index := range current {
		node := &current[index]
		node.Hidden = hidden[normalizeEntityID(node.Label)]
		for _, alias := range node.Aliases {
			if hidden[normalizeEntityID(alias)] {
				node.Hidden = true
				break
			}
		}
		sort.Strings(node.Docs)
		sort.Strings(node.Aliases)
	}
	return current, remap
}

func graphOverrideID(id string, remap map[string]string) string {
	seen := map[string]bool{}
	for remap[id] != "" && remap[id] != id && !seen[id] {
		seen[id] = true
		id = remap[id]
	}
	return id
}
