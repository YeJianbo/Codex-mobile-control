// Gateway tool-name spellings -> the canonical names the pinned DSH
// (0.3.0-rc.1) variant/title tables use. Pure string mapping: no bundle
// globals, so it can be unit-tested outside the client bundles.

/** Last dotted segment, lower-cased (`functions.exec_command` -> `exec_command`). */
export function toolTail(name) {
  const value = String(name ?? '').toLowerCase()
  return value.split('.').at(-1) ?? value
}

const SHARED_ALIASES = {
  exec_command: 'bash',
  run_command: 'bash',
  exec: 'bash',
  shell: 'bash',
  webfetch: 'web_fetch',
  websearch: 'web_search',
  view_image: 'read_image',
  imageview: 'read_image',
  read_file: 'read',
  read_text_file: 'read',
  view_file: 'read',
  write_file: 'write',
  create_file: 'write',
  write_to_file: 'write',
  edit_file: 'edit',
  replace_file_content: 'edit',
  multi_replace_file_content: 'edit',
  multi_edit: 'edit',
  multiedit: 'edit',
  sed_file: 'edit',
  search_replace: 'edit',
  notebook_edit: 'edit',
  grep_search: 'grep',
}

/**
 * Process-activity names (chat bundle): PowerShell reads as a shell there.
 * Unknown tails pass through lower-cased, matching the bundle's own map.
 */
export function activityName(name) {
  const tail = toolTail(name)
  if (tail === 'powershell') return 'bash'
  return SHARED_ALIASES[tail] ?? tail
}

/**
 * Tool variant/title lookup names (tool bundle): PowerShell is its own
 * `pwsh` variant and `applyPatch` is the patch card.
 */
export function canonicalToolName(name) {
  const tail = toolTail(name)
  if (tail === 'powershell') return 'pwsh'
  if (tail === 'applypatch') return 'apply_patch'
  return SHARED_ALIASES[tail] ?? tail
}
