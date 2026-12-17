package autoresearch

// HardwareProfile 描述本机算力探测结果（CUDA / Apple MPS / CPU）。
type HardwareProfile struct {
	Tier              string `json:"tier"` // cuda-high | cuda-mid | apple-mps | cpu-only
	Accelerator       string `json:"accelerator"`
	GPUName           string `json:"gpuName,omitempty"`
	VRAMGB            int    `json:"vramGb,omitempty"`
	CPUCores          int    `json:"cpuCores"`
	RAMGB             int    `json:"ramGb"`
	OS                string `json:"os"`
	Arch              string `json:"arch"`
	PythonPath        string `json:"pythonPath,omitempty"`
	DockerAvailable   bool   `json:"dockerAvailable"`
	RecommendedScale  string `json:"recommendedScale"`
	MaxRecommendedMin int    `json:"maxRecommendedMin"`
	Notes             string `json:"notes,omitempty"`
}

// WorktreeBranch 描述一个 git worktree 实验分支的状态。
type WorktreeBranch struct {
	Name         string `json:"name"`
	Path         string `json:"path"`
	Head         string `json:"head,omitempty"`
	IsMain       bool   `json:"isMain"`
	Dirty        bool   `json:"dirty"`
	ChangedFiles int    `json:"changedFiles"`
}

// BranchFileChange 表示某个分支相对基线变更的单个文件。
type BranchFileChange struct {
	Path      string `json:"path"`
	Status    string `json:"status"` // modified | added | deleted | renamed | untracked
	Additions int    `json:"additions"`
	Deletions int    `json:"deletions"`
	Frozen    bool   `json:"frozen"`
}

// BranchCodeDiff 表示某个分支的真实代码差异与文件内容。
type BranchCodeDiff struct {
	BranchName   string             `json:"branchName"`
	BaseBranch   string             `json:"baseBranch"`
	WorktreePath string             `json:"worktreePath"`
	IsGit        bool               `json:"isGit"`
	Summary      string             `json:"summary"`
	Files        []BranchFileChange `json:"files"`
	DiffText     string             `json:"diffText"`
	SelectedFile string             `json:"selectedFile,omitempty"`
	FileContent  string             `json:"fileContent,omitempty"`
	Error        string             `json:"error,omitempty"`
}

// GpuDevice 描述单张物理 GPU 的实时显存与利用率。
type GpuDevice struct {
	Index          int    `json:"index"`
	Name           string `json:"name"`
	MemoryTotalMB  int    `json:"memoryTotalMb"`
	MemoryFreeMB   int    `json:"memoryFreeMb"`
	UtilizationPct int    `json:"utilizationPct"`
}

// RemoteNodeConfig 是建立 SSH/SFTP 连接所需的脱壳运行时配置（凭据仅在内存中存在）。
type RemoteNodeConfig struct {
	ID              string
	Name            string
	Kind            string // local | remote_ssh
	Host            string
	Port            int
	SSHUser         string
	ProxyJump       string
	AuthKind        string // local | key_path | secret_key | secret_password | ssh_agent
	AuthRef         string // key_path 时为本地私钥路径
	SecretPlain     string // 解密后的私钥 PEM 或密码（仅驻留内存）
	HostFingerprint string // 已锁定的 SHA-256 指纹（空字符串表示 TOFU 首次信任）
	EnvInitCmd      string // 如 conda activate torch24
}

// NodeHardwareReport 是本机或远端节点的统一硬件探测结果。
type NodeHardwareReport struct {
	Tier             string      `json:"tier"`
	Accelerator      string      `json:"accelerator"`
	GPUs             []GpuDevice `json:"gpus,omitempty"`
	CPUCores         int         `json:"cpuCores"`
	RAMGB            int         `json:"ramGb"`
	DiskFreeGB       int         `json:"diskFreeGb"`
	PythonPath       string      `json:"pythonPath,omitempty"`
	TorchCUDA        bool        `json:"torchCuda"`
	OS               string      `json:"os,omitempty"`
	Summary          string      `json:"summary,omitempty"`
	RecommendedScale string      `json:"recommendedScale,omitempty"`
	Notes            string      `json:"notes,omitempty"`
	HostFingerprint  string      `json:"hostFingerprint,omitempty"`
}

// RepoScanResult 描述从本机或远端代码仓自动推断出的训练/评测命令与冻结区。
type RepoScanResult struct {
	Exists               bool
	Readable             bool
	Writable             bool
	IsGitRepo            bool
	DiskFreeGB           int
	InferredTrainCmd     string
	InferredEvalCmd      string
	InferredFrozenPaths  []string
	FrozenBaselineSHA256 string
}

// RunRequest 描述一次零 Token 实验命令执行请求。
type RunRequest struct {
	WorkDir         string            // 实际执行目录（本机 worktree 路径或远端目录）
	Command         string            // 要执行的命令（如 train_cmd 或 eval_cmd）
	ArtifactDir     string            // 可选：将新生成的图片产物复制到该目录以便群聊展示
	ExtraEnv        []string          // 可选：额外环境变量
	MaxRetries      int               // OOM 自动降 batch 最大重试次数（默认 3）
	TimeoutSec      int               // 超时秒数（默认 1800）
	Node            *RemoteNodeConfig // nil 或 Kind=="local" 时在本机执行，否则走远端 SSH 执行
	PathMode        string            // local_only | remote_direct | local_sync_remote
	AssignedGPUIDs  string            // 如 "0" 或 "0,1"，远端强制注入 CUDA_VISIBLE_DEVICES
	RemoteWorkDir   string            // remote_direct 或 local_sync_remote 的远端运行目录
	RemoteDataMount string            // 可选软链映射（如 "data:/mnt/data/cbct"）
}

// RunResult 是零 Token Runner 的结构化执行输出（不再写入独立 lab_runs 账本）。
type RunResult struct {
	Command       string             `json:"command"`
	FinalCommand  string             `json:"finalCommand"`
	WorkDir       string             `json:"workDir"`
	Success       bool               `json:"success"`
	ExitCode      int                `json:"exitCode"`
	Metrics       map[string]float64 `json:"metrics"`
	ArtifactPaths []string           `json:"artifactPaths"`
	OOMDowngrades int                `json:"oomDowngrades"`
	RuntimeSec    float64            `json:"runtimeSec"`
	StdoutTail    string             `json:"stdoutTail"`
	StderrTail    string             `json:"stderrTail"`
	FailureReason string             `json:"failureReason,omitempty"`
	HardwareLabel string             `json:"hardwareLabel"`
}

// PaperCard 供 ReadX Lab 检索学术文献时使用的轻量结构。
type PaperCard struct {
	ID         string   `json:"id"`
	Title      string   `json:"title"`
	Authors    []string `json:"authors,omitempty"`
	Year       int      `json:"year,omitempty"`
	Venue      string   `json:"venue,omitempty"`
	DOI        string   `json:"doi,omitempty"`
	URL        string   `json:"url,omitempty"`
	Source     string   `json:"source,omitempty"`
	Summary    string   `json:"summary,omitempty"`
	Method     string   `json:"method,omitempty"`
	Limitation string   `json:"limitation,omitempty"`
}
