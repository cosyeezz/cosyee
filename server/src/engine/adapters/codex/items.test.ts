import { describe, expect, it } from 'vitest';
import { unwrapShellCommand } from './items.js';

describe('unwrapShellCommand', () => {
  it('脱掉 Windows 带引号 PowerShell / pwsh 壳并还原双引号转义', () => {
    expect(
      unwrapShellCommand('"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -NonInteractive -Command "echo \\"hi\\" && echo \\$HOME"'),
    ).toEqual({
      name: 'PowerShell',
      command: 'echo "hi" && echo $HOME',
    });

    expect(unwrapShellCommand('powershell.exe -Command "Get-ChildItem C:\\\\tmp"')).toEqual({
      name: 'PowerShell',
      command: 'Get-ChildItem C:\\tmp',
    });
  });

  it('脱掉 cmd /c 及前置参数', () => {
    expect(unwrapShellCommand('C:\\Windows\\System32\\cmd.exe /d /s /c "dir /b"')).toEqual({
      name: 'Cmd',
      command: 'dir /b',
    });

    expect(unwrapShellCommand('cmd /c echo ok')).toEqual({
      name: 'Cmd',
      command: 'echo ok',
    });
  });

  it('脱掉 bash / sh / zsh 壳并还原单引号转义', () => {
    expect(unwrapShellCommand(`/bin/bash -lc 'echo '\\''hello'\\'' && pwd'`)).toEqual({
      name: 'Bash',
      command: `echo 'hello' && pwd`,
    });

    expect(unwrapShellCommand('/usr/bin/zsh -c "git status \\`date\\`"')).toEqual({
      name: 'Bash',
      command: 'git status `date`',
    });

    expect(unwrapShellCommand('sh -c ls -la')).toEqual({
      name: 'Bash',
      command: 'ls -la',
    });
  });

  it('无法识别的外壳或普通命令原样返回', () => {
    expect(unwrapShellCommand('node -e "console.log(1)"')).toEqual({
      name: 'Bash',
      command: 'node -e "console.log(1)"',
    });

    expect(unwrapShellCommand('git status')).toEqual({
      name: 'Bash',
      command: 'git status',
    });

    expect(unwrapShellCommand('"C:\\Program Files\\Git\\usr\\bin\\python.exe" -c "print(1)"')).toEqual({
      name: 'Bash',
      command: '"C:\\Program Files\\Git\\usr\\bin\\python.exe" -c "print(1)"',
    });
  });
});
