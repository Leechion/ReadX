import { useEffect, useRef } from 'react';
import type { SlashCommandItem, SlashTab } from './useSlashCommands';
import './deep-agent/DeepAgentComposer.css';

const TABS: Array<{ id: SlashTab; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'mcp', label: 'MCP' },
  { id: 'skill', label: 'Skill' },
];

export interface SlashCommandMenuProps {
  items: SlashCommandItem[];
  activeIndex: number;
  tab: SlashTab;
  onTabChange: (tab: SlashTab) => void;
  onSelect: (item: SlashCommandItem) => void;
  onHoverIndex?: (index: number) => void;
  inline?: boolean;
  compact?: boolean;
  className?: string;
}

export function SlashCommandMenu({
  items,
  activeIndex,
  tab,
  onTabChange,
  onSelect,
  onHoverIndex,
  inline = false,
  compact = false,
  className = '',
}: SlashCommandMenuProps) {
  const activeRowRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    activeRowRef.current?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, items.length]);

  return (
    <div
      className={`da-popover da-slash-pop${inline ? ' is-inline' : ''}${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`}
      role="listbox"
      aria-label="快捷命令"
    >
      <div className="da-slash-tabs" role="tablist" aria-label="命令分类">
        {TABS.map((t) => {
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={`da-slash-tab${active ? ' is-active' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                onTabChange(t.id);
              }}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      <div className="da-slash-list">
        {items.length === 0 ? (
          <div className="da-slash-empty">无匹配命令</div>
        ) : (
          items.map((item, idx) => {
            const isActive = idx === activeIndex;
            const badgeText =
              item.badge ??
              (item.kind === 'mcp' ? 'MCP' : item.kind === 'mcp-tool' ? 'TOOL' : 'SKILL');
            return (
              <button
                key={item.id}
                ref={isActive ? activeRowRef : null}
                type="button"
                role="option"
                aria-selected={isActive}
                className={`da-slash-row${isActive ? ' is-active' : ''}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  onSelect(item);
                }}
                onMouseEnter={() => onHoverIndex?.(idx)}
              >
                <div className="da-slash-row-main">
                  <span className={`da-slash-badge is-${item.kind}`}>{badgeText}</span>
                  <span className="da-slash-cmd" title={item.command}>
                    {item.command}
                  </span>
                </div>
                {item.description ? (
                  <span className="da-slash-desc" title={item.description}>
                    {item.description}
                  </span>
                ) : null}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

export default SlashCommandMenu;
