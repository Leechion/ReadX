/**
 * ReadX 本机算力探测共享契约（供 ReadX Lab 硬件状态展示使用）。
 * 与 Go internal/autoresearch/types.go 的 HardwareProfile 保持一致。
 */
export interface AutoResearchHardwareProfile {
  tier: 'cuda-high' | 'cuda-mid' | 'apple-mps' | 'cpu-only' | string;
  gpuName?: string;
  vramGb?: number;
  cpuCores: number;
  ramGb: number;
  os: string;
  arch: string;
  accelerator: string;
  pythonPath?: string;
  dockerAvailable: boolean;
  recommendedScale: string;
  maxRecommendedMin: number;
  notes?: string;
}
