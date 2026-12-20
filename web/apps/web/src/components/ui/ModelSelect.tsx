import type { ChangeEvent, CSSProperties } from 'react';
import { RxSelect } from './RxSelect';

export interface ModelSelectEntry {
  value: string;
  /** 模型真实代号，用于匹配品牌图标；默认同 value。 */
  modelId?: string;
  /** 展示名（已解析后的模型名称）。 */
  name: string;
  contextLabel?: string;
  badge?: string;
  /** 所属渠道/服务商名称，作为次要说明显示。 */
  provider?: string;
  disabled?: boolean;
  title?: string;
  /** 额外搜索关键词（例如原始模型代号）。 */
  keywords?: string;
}

export interface ModelSelectGroup {
  label: string;
  entries: ModelSelectEntry[];
}

export interface ModelSelectProps {
  value: string;
  onChange: (event: ChangeEvent<HTMLSelectElement>) => void;
  entries?: ModelSelectEntry[];
  groups?: ModelSelectGroup[];
  /** 提供一个空值选项（例如「选择目标模型…」「跟随默认」）。 */
  emptyLabel?: string;
  className?: string;
  disabled?: boolean;
  id?: string;
  title?: string;
  style?: CSSProperties;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
}

function renderModelOption(entry: ModelSelectEntry) {
  const optionProps = {
    'data-rx-model-id': entry.modelId ?? entry.value,
    'data-rx-model-name': entry.name,
    'data-rx-model-context': entry.contextLabel,
    'data-rx-model-provider': entry.provider,
    'data-rx-model-badge': entry.badge,
    'data-rx-model-keywords': entry.keywords ?? entry.modelId ?? entry.value,
  };
  return (
    <option
      key={entry.value}
      value={entry.value}
      disabled={entry.disabled}
      title={entry.title ?? entry.keywords ?? entry.modelId}
      {...optionProps}
    >
      {entry.name}
      {entry.provider ? ` · ${entry.provider}` : ''}
      {entry.contextLabel ? ` · ${entry.contextLabel}` : ''}
    </option>
  );
}

/**
 * 模型专用下拉：底层复用 RxSelect 的键盘/定位/动效，
 * 通过 data-rx-model-* 传递模型品牌图标、展示名、上下文长度与渠道说明。
 */
export function ModelSelect({
  value,
  onChange,
  entries,
  groups,
  emptyLabel,
  className,
  disabled,
  id,
  title,
  style,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
}: ModelSelectProps) {
  return (
    <RxSelect
      value={value}
      onChange={onChange}
      className={className}
      disabled={disabled}
      id={id}
      title={title}
      style={style}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      aria-describedby={ariaDescribedBy}
    >
      {emptyLabel !== undefined ? <option value="">{emptyLabel}</option> : null}
      {groups
        ? groups.map((group) => (
            <optgroup key={group.label} label={group.label}>
              {group.entries.map(renderModelOption)}
            </optgroup>
          ))
        : (entries ?? []).map(renderModelOption)}
    </RxSelect>
  );
}
