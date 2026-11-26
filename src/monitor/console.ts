import { execFileSync } from 'node:child_process';

/**
 * Asks Windows whether a process is a console program that runs without a console. Such a process was started with
 * `DETACHED_PROCESS` (Python's `creationflags`, Node's `detached: true`): every console program it starts (ssh, git, cmd, a
 * script) then gets a new console of its own, and each one opens a window on the person's desktop, every few seconds for a job
 * that polls. Started with `CREATE_NO_WINDOW` (or `Start-Process -WindowStyle Hidden`) it has a hidden console instead, which its
 * children share. GUI programs (a game, an editor) never have a console and are not reported; `pythonw` is, since it runs scripts.
 *
 * The probe reads the program's PE subsystem and tries `AttachConsole(pid)`: it fails with ERROR_INVALID_HANDLE (6) only when
 * the process has no console. About half a second.
 */
const PROBE = `
$ErrorActionPreference = 'Stop'
$k = Add-Type -Name C -Namespace AlbaConsoleProbe -PassThru -MemberDefinition '[DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint id); [DllImport("kernel32.dll")] public static extern bool FreeConsole();'
$p = Get-Process -Id $Id
$f = [IO.File]::OpenRead($p.Path); $b = New-Object byte[] 4096; [void]$f.Read($b, 0, 4096); $f.Close()
$sub = [BitConverter]::ToUInt16($b, [BitConverter]::ToInt32($b, 0x3C) + 0x5C)
[void]$k::FreeConsole()
$ok = $k::AttachConsole($Id); $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
[Console]::Out.WriteLine("$sub $ok $err $($p.ProcessName)")
`;

/** Reads the probe's answer `<subsystem> <attached> <error> <name>`: the program's file name when it runs without a console. */
export function parseConsoleProbe(text: string): string | undefined {
  const m = /^(\d+) (True|False) (\d+) (.+)$/.exec(text.trim());
  if (!m || m[2] !== 'False' || m[3] !== '6') return undefined;
  const name = m[4].trim();
  return m[1] === '3' || /^pythonw$/i.test(name) ? `${name}.exe` : undefined;
}

/** On Windows, the file name of `pid`'s program when it is a console program without a console; otherwise (or when it cannot tell) undefined. */
export function consolelessProgram(pid: number): string | undefined {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const script = Buffer.from(`$Id = ${pid}\n${PROBE}`, 'utf16le').toString('base64');
    return parseConsoleProbe(execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', script], { encoding: 'utf8', timeout: 30000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch { return undefined; }
}
