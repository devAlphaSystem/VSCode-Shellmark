import { defineConfig } from '@vscode/test-cli';
import * as fs from 'node:fs';
import * as path from 'node:path';

const dataDir = path.resolve('.vscode-test', 'shellmark-data');
fs.rmSync(dataDir, { recursive: true, force: true });
// VS Code runs tasks only when a folder is open.
const workspaceFolder = path.resolve('.vscode-test', 'workspace');
fs.rmSync(workspaceFolder, { recursive: true, force: true });
fs.mkdirSync(workspaceFolder, { recursive: true });
const common = {
  files: 'out/integration/**/*.test.js',
  workspaceFolder,
  launchArgs: ['--disable-extensions'],
  env: { SHELLMARK_DATA_DIR: dataDir },
  mocha: { ui: 'tdd', timeout: 60000 },
};
export default defineConfig([
  { label: 'stable', ...common, version: 'stable' },
  { label: 'insiders', ...common, version: 'insiders' },
  ...(process.env.VSCODE_TEST_EXECUTABLE
    ? [{ label: 'local', ...common, useInstallation: { fromPath: process.env.VSCODE_TEST_EXECUTABLE } }]
    : []),
]);
