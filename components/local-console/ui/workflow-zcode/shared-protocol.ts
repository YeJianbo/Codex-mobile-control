// @zcode/shared/zcode-protocol-v4 的最小运行时子集，供 vendor timeline-holes 使用。
// 值与上游 .tmp/zcode-src/holes.ts、settings.ts 一致（Apache-2.0）。
export const WORKFLOW_HOLE_SITE_ID_PATTERN = /^hole#[0-9a-f]{8}$/u;

// workflowRunSettings.ts 的拒绝词表在当前挂载路径不会执行到（throttle 未被引用），
// 这里给一个最小桩，避免打包器解析失败。
export const WORKFLOW_RUN_SETTINGS_REJECTED_FAULT_PREFIX =
  'fault.command.workflowRunSettingsRejected.' as const;

export const workflowRunSettingsRejectionReasonSchema = {
  options: [
    'not_found',
    'not_configurable',
    'unchanged',
    'script_missing',
    'model_unavailable',
    'compile_failed',
    'missing_boundaries',
    'start_failed',
  ] as const,
};
