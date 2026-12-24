export type UiLocale = "en" | "zh-CN";

/** Opening an older profile always starts in English, whatever the OS or speech language. */
export function resolveUiLocale(language?: UiLocale | null): UiLocale {
  return language === "zh-CN" ? "zh-CN" : "en";
}

export interface OnboardingCopy {
  stepLabel: (step: "accessibility" | "screen" | "model" | "voice" | "ready") => string;
  stepProgress: (current: number, total: number, label: string) => string;
  back: string;
  notNow: string;
  start: string;
  close: string;
  continueBtn: string;
  saveAndContinue: string;
  saveAndVerify: string;
  retryConnection: (model: string) => string;
  uncheckedModel: (model: string) => string;
  useDemo: string;
  tryDemoFirst: string;
  setUpModel: string;
  finishPermissions: string;
  openSystemSettings: string;
  resetAndAskAgain: string;
  recommendedBadge: string;
  welcomeErrorTitle: string;
  accessibilityTitle: string;
  accessibilityBody: (helper: string) => string;
  screenTitle: string;
  screenBody: (helper: string) => string;
  waitingFor: (name: string) => string;
  doneCheck: string;
  dragHint: string;
  modelTitle: string;
  modelLeadMac: string;
  modelLeadOther: string;
  recommendedModelNote: string;
  demoHint: string;
  voiceTitle: string;
  voiceLeadNoStream: string;
  voiceLeadWithStream: string;
  voiceOptionalNote: string;
  dictationTitle: string;
  typingTitle: string;
  typingAbout: string;
  dictationAboutMac: string;
  dictationAboutOther: string;
  cloudVoiceTitle: string;
  cloudVoiceAbout: string;
  streamingTitle: string;
  streamingAbout: string;
  readyTitle: string;
  almostSetTitle: string;
  howItWorksTitle: string;
  missingNames: Record<"accessibility" | "screen" | "model", string>;
  missingJoiner: string;
  almostSetMac: (missing: string) => string;
  almostSetOther: (missing: string) => string;
  demoReadyPrefix: string;
  demoReadySuffix: string;
  pressShortcutPrefix: string;
  pressShortcutSuffix: (talks: boolean) => string;
  pauseTipOn: [beforeKey: string, afterKey: string];
  pauseTipOff: [beforeKey: string, afterKey: string];
  askAllTip: string;
  askRiskyTip: string;
  askOffTip: string;
  linuxVoiceNote: string;
  otherVoiceNote: string;
  trayKeyNote: string;
  savedLocally: (model: string) => string;
  savedNotInUse: (model: string, inUse: string, configuredName: string) => string;
  savedCheckPrompt: string;
  testConnection: string;
  testConnectionTarget: (model: string) => string;
  activeTaskModelDiffers: (activeLabel: string, savedModel: string) => string;
  checking: string;
  connectionVerified: string;
  connectionFailed: string;
  connectionNotTested: string;
  connectionVerifiedFor: (model: string) => string;
  connectionFailedFor: (model: string) => string;
  connectionNotTestedFor: (model: string) => string;
  localCheckOk: string;
  localCheckActionNeeded: string;
  localCheckWarn: string;
  // ModelPicker labels & validation
  providerLabel: string;
  addressLabel: string;
  modelLabel: string;
  apiKeyLabel: string;
  tryExample: string;
  keySetNote: (variable: string) => string;
  keyEnvNote: (variable: string) => string;
  keyKeychainNote: string;
  keyGetPrefix: string;
  keyStoreKeychain: (variable: string) => string;
  keyStoreKeychainShort: string;
  keyCheckError: string;
  keyOptionalPlaceholder: string;
  keyPastePlaceholder: (providerName: string) => string;
  keyUsingEnv: (variable: string) => string;
  enterModelId: string;
  enterServerAddress: string;
  invalidServerAddress: string;
  pasteProviderKey: (providerName: string) => string;
  keySaveFailed: (variable: string) => string;
  keyCheckRetry: string;
  // Panel onboarding & recovery
  starterLabel: string;
  starters: readonly [calculator: string, windows: string, summarize: string];
  demoStarter: string;
  screenPrivacyNote: string;
  demoSavedBanner: string;
  demoForcedBanner: string;
  switchRealModel: string;
  setupNeededModel: string;
  setupNeededPermissions: (names: string) => string;
  setupNeededBoth: (permissions: string) => string;
  quickTipsBase: string;
  quickTipsActPause: string;
  quickTipsBgPause: string;
  openModels: string;
  openVoice: string;
  openPermissions: string;
  openPrivacy: string;
  recoveryModelsHint: string;
  recoveryVoiceHint: string;
  recoveryPermissionsHint: string;
  recoveryPrivacyHint: string;
}

const EN: OnboardingCopy = {
  stepLabel: (step) => ({ accessibility: "Accessibility", screen: "Screen Recording", model: "Model", voice: "Voice", ready: "Ready" })[step],
  stepProgress: (current, total, label) => `Step ${current} of ${total} · ${label}`,
  back: "Back",
  notNow: "Not now",
  start: "Start",
  close: "Close",
  continueBtn: "Continue",
  saveAndContinue: "Save and continue",
  saveAndVerify: "Save and test",
  retryConnection: (model) => `${model} failed the connection check. Review the model and key, then test again.`,
  uncheckedModel: (model) => `${model} saved. Connection not tested.`,
  useDemo: "Use Demo",
  tryDemoFirst: "Try Demo first",
  setUpModel: "Set up model",
  finishPermissions: "Finish permissions",
  openSystemSettings: "Open System Settings",
  resetAndAskAgain: "Reset and ask again",
  recommendedBadge: "Recommended",
  welcomeErrorTitle: "Finish setting up",
  accessibilityTitle: "Let openSkydive use your apps",
  accessibilityBody: (helper) =>
    `Accessibility lets the agent click and type for you. In the list that opens, turn on ${helper}: it is the helper openSkydive works through.`,
  screenTitle: "Let openSkydive see your screen",
  screenBody: (helper) =>
    `Screen Recording lets the agent see what it is doing. Turn on ${helper} in the list, as before.`,
  waitingFor: (name) => `Waiting for ${name}…`,
  doneCheck: "✓ Done",
  dragHint: "Not in the list? Drag the app tile from the guide into it.",
  modelTitle: "Choose your model",
  modelLeadMac: "Use a cloud provider or a model on this computer. You can change the model later in Settings → Models.",
  modelLeadOther: "openSkydive looked for keys in your environment variables and the system keychain. You can change the model later in Settings → Models.",
  recommendedModelNote: "Recommended path: set up one task model with typing or dictation. Live cloud voice is optional and can be skipped.",
  demoHint: "No key? Demo plays a scripted task. No model runs, nothing is sent over the network, and nothing is clicked or typed.",
  voiceTitle: "Choose how you talk",
  voiceLeadNoStream: "You can change this later in Settings → Voice.",
  voiceLeadWithStream: "Change it later in Settings → Voice, or Streaming in Settings → Models.",
  voiceOptionalNote: "Live cloud voice is optional. Stick with the recommended option to start right away—extra keys and downloads only appear if you choose Cloud voice or Streaming.",
  dictationTitle: "Dictation",
  typingTitle: "Typing",
  typingAbout: "This computer has no dictation. Free.",
  dictationAboutMac: "Your speech becomes text on this Mac. Free.",
  dictationAboutOther: "The system's speech recognition may send your audio to its maker. Free.",
  cloudVoiceTitle: "Cloud voice (preview)",
  cloudVoiceAbout: "Change a task while it runs. The provider bills you.",
  streamingTitle: "Streaming (experimental)",
  streamingAbout: "One Gemini session hears you and acts. Faster, may get steps wrong.",
  readyTitle: "You're set",
  almostSetTitle: "Almost set",
  howItWorksTitle: "How it works",
  missingNames: { accessibility: "Accessibility", screen: "Screen Recording", model: "a model" },
  missingJoiner: " and ",
  almostSetMac: (missing) => `The agent can't act until it has ${missing}. Go back to finish now, or open this window again from the menu bar: Permissions and key…`,
  almostSetOther: (missing) => `The agent can't act until it has ${missing}. Go back, or open this window again from the tray icon: Setup and keys…`,
  demoReadyPrefix: "Demo is on: it plays a scripted task. No model runs, nothing is sent over the network, and nothing is clicked or typed. Press ",
  demoReadySuffix: ", then say or type anything to play it. Pick a real model in Settings → Models when you have a key.",
  pressShortcutPrefix: "Press ",
  pressShortcutSuffix: (talks) => `, then ${talks ? "say or type" : "type"} what to do.`,
  pauseTipOn: ["In Act mode, moving your mouse or typing pauses it (in Background mode, only during steps that take over input). Press ", " twice to stop it."],
  pauseTipOff: ["Press ", " twice to stop it. Pause on mouse or keyboard is off in Settings → Privacy and safety."],
  askAllTip: "Asks before every click or keystroke. Try Dry run or Guide to preview without clicking.",
  askRiskyTip: "Tries to ask before risky steps such as sending, deleting or paying (best effort). Try Dry run or Guide to preview without clicking.",
  askOffTip: "Risky-step confirmations are off in Settings → Privacy and safety. Try Dry run or Guide to preview without clicking.",
  linuxVoiceNote: "Cloud voice and Streaming are not available on Linux yet.",
  otherVoiceNote: "If Gemini is your voice, it listens whenever you open the bar, unless you turn it off. Other cloud voices do once you leave them on.",
  trayKeyNote: "To change a key, open Setup and keys… from the tray icon.",
  savedLocally: (model) => `Saved ${model}. It applies from the next task.`,
  savedNotInUse: (model, inUse, configuredName) => `Saved ${model}. It is not in use yet. ${inUse} To use the saved model, pick “${configuredName}” above.`,
  savedCheckPrompt: "Saved (connection not tested). Run a live connection test to verify your key and model ID.",
  testConnection: "Test connection",
  testConnectionTarget: (model) => `Tests ${model} with one fixed request (may incur charges). No audio, screenshots, or voice providers are contacted.`,
  activeTaskModelDiffers: (activeLabel, savedModel) =>
    `Note: tasks currently run on ${activeLabel}, not ${savedModel}. This test checks only ${savedModel}; change the task model in Settings → Models to use it.`,
  checking: "Checking…",
  connectionVerified: "Connection verified. Your task model replied.",
  connectionFailed: "Connection check failed. Edit your fields above and try again.",
  connectionNotTested: "Connection not tested. Fix any missing model or runtime item below and try again.",
  connectionVerifiedFor: (model) => `Connection verified. ${model} replied.`,
  connectionFailedFor: (model) => `Connection check failed for ${model}. Edit your fields above and try again.`,
  connectionNotTestedFor: (model) => `Connection not tested for ${model}. Fix any missing item below and try again.`,
  localCheckOk: "OK",
  localCheckActionNeeded: "Action needed",
  localCheckWarn: "Check",
  providerLabel: "Provider",
  addressLabel: "Address",
  modelLabel: "Model",
  apiKeyLabel: "API key",
  tryExample: "Try example:",
  keySetNote: (variable) => `${variable} is set. To replace it, paste a new key. A variable set in your shell wins.`,
  keyEnvNote: (variable) => `${variable} is set on this computer and wins over a saved key. To use another key, change it there, then choose Check again.`,
  keyKeychainNote: "Saved in the system keychain. To replace it, paste a new key.",
  keyGetPrefix: "Get one at ",
  keyStoreKeychain: (variable) => `Stored in the system keychain as ${variable}. A variable set in your shell wins.`,
  keyStoreKeychainShort: "It will be saved in the system keychain.",
  keyCheckError: "Could not check the API key.",
  keyOptionalPlaceholder: "Only if your server needs one",
  keyPastePlaceholder: (name) => `Paste your ${name} key`,
  keyUsingEnv: (variable) => `Using ${variable}`,
  enterModelId: "Enter a model ID.",
  enterServerAddress: "Enter the server address.",
  invalidServerAddress: "Enter an address that starts with http:// or https://, with no key in it.",
  pasteProviderKey: (name) => `Paste your ${name} key.`,
  keySaveFailed: (variable) => `Could not confirm that ${variable} was saved. Check your system keychain and try again.`,
  keyCheckRetry: "Could not check the API key. Try again.",
  starterLabel: "Try",
  starters: [
    "Open Calculator, calculate 12 × 7, and leave the result on screen",
    "List my open windows",
    "Summarize what is on my screen",
  ],
  demoStarter: "Play the 4-step demo",
  screenPrivacyNote: "Note: cloud models may receive screen content when summarizing or acting.",
  demoSavedBanner: "Demo mode · Plays a scripted walkthrough without clicking.",
  demoForcedBanner: "Demo mode (--demo) · Restart without --demo or unset OPENSKYDIVE_FAKE to run a real model.",
  switchRealModel: "Switch to real model",
  setupNeededModel: "Missing a task model or API key for real tasks.",
  setupNeededPermissions: (names) => `Missing macOS permission: ${names}.`,
  setupNeededBoth: (permissions) => `Missing a task model and macOS permission (${permissions}).`,
  quickTipsBase: "Enter to run · Esc Esc to stop",
  quickTipsActPause: "Move mouse or type to pause",
  quickTipsBgPause: "Input pauses during input steps",
  openModels: "Open Models",
  openVoice: "Open Voice",
  openPermissions: "Open Permissions",
  openPrivacy: "Open Privacy",
  recoveryModelsHint: "Check your provider, model ID, server address, or API key in Settings → Models.",
  recoveryVoiceHint: "Check your microphone access or voice setup in Settings → Voice.",
  recoveryPermissionsHint: "Grant Accessibility and Screen Recording in the setup wizard.",
  recoveryPrivacyHint: "Pick the app to share in Settings → Privacy and safety.",
};

const ZH: OnboardingCopy = {
  stepLabel: (step) => ({ accessibility: "辅助功能", screen: "录屏权限", model: "任务模型", voice: "语音方式", ready: "准备就绪" })[step],
  stepProgress: (current, total, label) => `第 ${current}/${total} 步 · ${label}`,
  back: "返回上一步",
  notNow: "暂时跳过",
  start: "开始使用",
  close: "关闭",
  continueBtn: "继续",
  saveAndContinue: "保存并继续",
  saveAndVerify: "保存并验证",
  retryConnection: (model) => `${model} 连接验证失败，请检查模型和密钥后重新测试。`,
  uncheckedModel: (model) => `${model} 已保存，尚未验证连接。`,
  useDemo: "先试 Demo",
  tryDemoFirst: "先试 Demo",
  setUpModel: "去配置模型",
  finishPermissions: "完成授权",
  openSystemSettings: "打开系统设置",
  resetAndAskAgain: "重置并重新请求",
  recommendedBadge: "推荐",
  welcomeErrorTitle: "完成初始化设置",
  accessibilityTitle: "允许 openSkydive 控制应用",
  accessibilityBody: (helper) =>
    `“辅助功能”权限让智能体替你点击和打字。请在打开的列表中开启 ${helper}（openSkydive 通过该助手执行操作）。`,
  screenTitle: "允许 openSkydive 查看屏幕",
  screenBody: (helper) =>
    `“录屏与系统录音”权限让智能体看到当前界面。请在列表中同样开启 ${helper}。`,
  waitingFor: (name) => `正在等待 ${name} 生效…`,
  doneCheck: "✓ 已授权",
  dragHint: "列表里没看到？把引导窗口里的应用图标拖进列表即可。",
  modelTitle: "配置你的任务模型",
  modelLeadMac: "选择一个云端服务商或本机模型即可开始。之后可在“设置 → 模型”中修改。",
  modelLeadOther: "openSkydive 已自动检查环境变量和系统钥匙串中的密钥。之后可在“设置 → 模型”中修改。",
  recommendedModelNote: "推荐配置：只需在下方配好一个任务模型，配合打字或系统听写即可上手；实时语音为可选项，可随时跳过。",
  demoHint: "暂时没有密钥？点“先试 Demo”可观看脚本演示：不调用模型、不联网、不会点击或打字。",
  voiceTitle: "选择交互方式",
  voiceLeadNoStream: "之后可在“设置 → 语音”中修改。",
  voiceLeadWithStream: "之后可在“设置 → 语音”中修改，或在“设置 → 模型”中切换边听边执行模式。",
  voiceOptionalNote: "实时云端语音是可选项。保持默认推荐即可直接开始——只有选择云端语音或 Streaming 时才需要额外密钥和下载。",
  dictationTitle: "系统听写 / 打字",
  typingTitle: "打字输入",
  typingAbout: "当前电脑无系统听写，使用打字输入。免费。",
  dictationAboutMac: "语音在本机 Mac 上转为文字，无需额外密钥。免费。",
  dictationAboutOther: "系统语音识别可能会将语音发送给系统厂商。免费。",
  cloudVoiceTitle: "云端实时语音（预览）",
  cloudVoiceAbout: "任务执行中可直接说话改令。由对应服务商计费。",
  streamingTitle: "端到端流式 Streaming（实验）",
  streamingAbout: "由单个 Gemini Live 会话直接听指令并操作。更快，但可能误判步骤。",
  readyTitle: "准备就绪",
  almostSetTitle: "还差一步即可运行",
  howItWorksTitle: "快速上手指南",
  missingNames: { accessibility: "辅助功能权限", screen: "录屏权限", model: "任务模型" },
  missingJoiner: "、",
  almostSetMac: (missing) => `当前还缺少${missing}，补齐后才能执行真实桌面任务。你可以点下方按钮直接补齐，或稍后从菜单栏打开“权限与密钥…”（Permissions and key…）。`,
  almostSetOther: (missing) => `当前还缺少${missing}，补齐后才能执行真实桌面任务。你可以点下方按钮直接补齐，或稍后从系统托盘打开“设置与密钥…”（Setup and keys…）。`,
  demoReadyPrefix: "Demo 模式已开启：只会播放固定演示，不调用模型、不联网、不操作桌面。按 ",
  demoReadySuffix: " 唤出面板，输入任意内容即可体验。准备好密钥后在 设置 → 模型 切换真实模型。",
  pressShortcutPrefix: "按 ",
  pressShortcutSuffix: (talks) => ` 唤出面板，然后${talks ? "说话或打字" : "打字"}下达任务。`,
  pauseTipOn: ["在 Act 模式下移动鼠标或打字会暂停任务（Background 模式仅在接管鼠键的步骤暂停）。连按两次 ", " 随时停止。"],
  pauseTipOff: ["连按两次 ", " 随时停止。触碰鼠键自动暂停已在 设置 → 隐私与安全 中关闭。"],
  askAllTip: "每次点击或按键前都会先询问。也可以先用 Dry run 或 Guide 预览步骤而不点击。",
  askRiskyTip: "发送、删除或付款等风险步骤前会尽量先询问（尽力检测）。也可先用 Dry run 或 Guide 安全预览。",
  askOffTip: "风险步骤确认已在 设置 → 隐私与安全 中关闭。建议先用 Dry run 或 Guide 预览步骤。",
  linuxVoiceNote: "Linux 暂不支持云端实时语音与 Streaming。",
  otherVoiceNote: "如选用 Gemini 语音，打开面板时会自动收音（可手动关闭）；其他云端语音在保持开启时生效。",
  trayKeyNote: "如需更换密钥，可从系统托盘打开“设置与密钥…”（Setup and keys…）。",
  savedLocally: (model) => `已保存 ${model}（本地配置检查通过，尚未联网测试）。将在下一个任务生效。`,
  savedNotInUse: (model, inUse, configuredName) => `已保存 ${model}，但当前未启用。${inUse} 如需使用该模型，请在上方选择“${configuredName}”。`,
  savedCheckPrompt: "已保存（尚未联网验证）。可点击“测试连接”确认密钥与模型 ID 可正常响应。",
  testConnection: "测试连接",
  testConnectionTarget: (model) => `将仅向 ${model} 发送一次固定短请求（可能产生少量费用），不发送音频或截图，也不会连接其他语音服务商。`,
  activeTaskModelDiffers: (activeLabel, savedModel) =>
    `提示：当前任务实际由 ${activeLabel} 执行，而非 ${savedModel}。此处仅测试 ${savedModel}；如需改用它执行任务，请到 设置 → 模型 切换任务模型。`,
  checking: "正在检查…",
  connectionVerified: "连接已验证：任务模型正常响应。",
  connectionFailed: "连接验证失败。已保留上方填写内容，可直接修改后重试。",
  connectionNotTested: "尚未完成联网验证。请先补齐下方缺少的模型或运行环境项，再重试测试。",
  connectionVerifiedFor: (model) => `连接已验证：${model} 正常响应。`,
  connectionFailedFor: (model) => `${model} 连接验证失败。已保留上方填写内容，可直接修改后重试。`,
  connectionNotTestedFor: (model) => `${model} 尚未完成联网验证，请先检查下方项目后重试。`,
  localCheckOk: "正常",
  localCheckActionNeeded: "需处理",
  localCheckWarn: "提示",
  providerLabel: "服务商",
  addressLabel: "服务器地址",
  modelLabel: "模型 ID",
  apiKeyLabel: "API 密钥",
  tryExample: "填入示例：",
  keySetNote: (variable) => `已检测到 ${variable}。如需更换，直接粘贴新密钥即可（终端环境变量优先级更高）。`,
  keyEnvNote: (variable) => `已从系统环境变量读取 ${variable}（优先级高于已保存密钥）。如需更换请修改环境变量后点 Check again。`,
  keyKeychainNote: "已保存在系统钥匙串中。如需更换，直接粘贴新密钥即可。",
  keyGetPrefix: "前往申请：",
  keyStoreKeychain: (variable) => `将安全存入系统钥匙串（${variable}），环境变量优先级更高。`,
  keyStoreKeychainShort: "将安全保存在系统钥匙串中。",
  keyCheckError: "无法检查 API 密钥状态。",
  keyOptionalPlaceholder: "仅在你的服务器需要密钥时填写",
  keyPastePlaceholder: (name) => `粘贴你的 ${name} API 密钥`,
  keyUsingEnv: (variable) => `正在使用 ${variable}`,
  enterModelId: "请填写模型 ID。",
  enterServerAddress: "请填写服务器地址。",
  invalidServerAddress: "请填写以 http:// 或 https:// 开头的地址，且不要把密钥写在地址里。",
  pasteProviderKey: (name) => `请粘贴你的 ${name} API 密钥。`,
  keySaveFailed: (variable) => `无法确认 ${variable} 已保存，请检查系统钥匙串后重试。`,
  keyCheckRetry: "无法检查 API 密钥，请重试。",
  starterLabel: "试试",
  starters: [
    "打开计算器，计算 12 × 7，把结果留在屏幕上",
    "列出当前打开的窗口",
    "总结当前屏幕内容",
  ],
  demoStarter: "播放 4 步导出演示",
  screenPrivacyNote: "提示：使用云端模型执行或总结屏幕时，屏幕内容可能会发送给模型服务商。",
  demoSavedBanner: "Demo 模式 · 仅播放脚本演示，不会点击或打字。",
  demoForcedBanner: "Demo 模式（--demo）· 请去掉 --demo 或取消 OPENSKYDIVE_FAKE 后重启以使用真实模型。",
  switchRealModel: "切换真实模型",
  setupNeededModel: "尚未完成任务模型或 API 密钥配置，暂时无法运行真实任务。",
  setupNeededPermissions: (names) => `尚缺少 macOS 权限：${names}。`,
  setupNeededBoth: (permissions) => `尚缺少任务模型与 macOS 权限（${permissions}）。`,
  quickTipsBase: "Enter 执行 · 连按两次 Esc 停止",
  quickTipsActPause: "移动鼠标或打字可暂停",
  quickTipsBgPause: "接管鼠键步骤中动鼠键可暂停",
  openModels: "打开模型设置",
  openVoice: "打开语音设置",
  openPermissions: "完成系统授权",
  openPrivacy: "打开隐私设置",
  recoveryModelsHint: "请到 设置 → 模型 检查服务商、模型 ID、服务器地址或 API 密钥。",
  recoveryVoiceHint: "请到 设置 → 语音 检查麦克风权限或语音配置。",
  recoveryPermissionsHint: "请打开引导向导完成辅助功能和录屏权限授权。",
  recoveryPrivacyHint: "请到 设置 → 隐私与安全 选择允许操作的应用。",
};

export const onboardingCopy = (locale: UiLocale): OnboardingCopy => (locale === "zh-CN" ? ZH : EN);
