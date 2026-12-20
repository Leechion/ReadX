export type BotPermissionValue = 'ask' | 'auto' | 'full';

export const BOT_PERMISSION_OPTIONS: Array<{
  value: BotPermissionValue;
  preset: string;
  label: string;
  desc: string;
}> = [
  {
    value: 'ask',
    preset: 'workspace',
    label: '请求批准',
    desc: '改写/删除文件与执行命令前均需你弹窗批准',
  },
  {
    value: 'auto',
    preset: 'standard',
    label: '自动审查',
    desc: '工作区内改写文件自动放行；删除文件与执行命令需批准',
  },
  {
    value: 'full',
    preset: 'full',
    label: '完全访问',
    desc: '全部工具自动放行（适合科研流水线零打断运行）',
  },
];

export function permissionValueForPreset(preset?: string | null): BotPermissionValue {
  switch ((preset || '').trim().toLowerCase()) {
    case 'ask':
    case 'readonly':
    case 'workspace':
      return 'ask';
    case 'auto':
    case 'standard':
      return 'auto';
    case 'full':
    default:
      return 'full';
  }
}

export function permissionPresetForValue(value: BotPermissionValue): string {
  switch (value) {
    case 'ask':
      return 'workspace';
    case 'auto':
      return 'standard';
    case 'full':
    default:
      return 'full';
  }
}

export function permissionLabelForPreset(preset?: string | null): string {
  const value = permissionValueForPreset(preset);
  return BOT_PERMISSION_OPTIONS.find((opt) => opt.value === value)?.label ?? '完全访问';
}

export function permissionDescForPreset(preset?: string | null): string {
  const value = permissionValueForPreset(preset);
  return BOT_PERMISSION_OPTIONS.find((opt) => opt.value === value)?.desc ?? '';
}
