import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

const source = await fs.readFile(path.join(import.meta.dirname, '..', '..', 'installer', 'Install.ps1'), 'utf8');

test('isolated installs never rewrite the user-level CODEX_CLI_PATH', () => {
  assert.match(
    source,
    /\$manageUserCliOverride=\$CodexHome -eq \$defaultCodexHome -and \$DataDirectory -eq \$defaultDataDirectory/,
  );
  assert.match(source, /if\(\$manageUserCliOverride\)\{Set-CodexCliOverride \$newShim\}/);
  assert.match(source, /else\{Write-Warning "隔离安装未改写用户级 CODEX_CLI_PATH/);
  assert.doesNotMatch(source, /^\s*Set-CodexCliOverride \$newShim\s*$/m);
});

test('rollback only restores the user override when this install managed it', () => {
  assert.match(source, /if\(\$manageUserCliOverride\)\{Set-CodexCliOverride \$overrideBeforeInstall\}/);
  assert.doesNotMatch(source, /^\s*Set-CodexCliOverride \$overrideBeforeInstall\s*$/m);
});

test('the desktop bridge install is not silently skipped in the default environment', () => {
  assert.match(source, /elseif\(\$ownedOverride -and \$manageUserCliOverride\)/);
  assert.match(source, /\$defaultCodexHome=\[IO\.Path\]::GetFullPath\(\(Join-Path \$env:USERPROFILE '\.codex'\)\)/);
  assert.match(source, /\$defaultDataDirectory=\[IO\.Path\]::GetFullPath\(\(Join-Path \$env:USERPROFILE '\.codex-mobile-control'\)\)/);
});
