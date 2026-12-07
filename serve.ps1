# Launcher for the `webcode` scheduled task (see install-windows-service.ps1).
# Runs start.ts on a fixed port behind a static portless alias, logging to
# .logs\webcode.log, restarting it if it exits. `webcode service stop` ends the
# task; the job object below then kills the whole process tree.
#
# Why not `bun run dev` (portless run)? A portless route carries the owning
# PID, and the proxy drops routes whose PID it can't signal. The task runs in
# its own logon session, so a proxy started from your desktop gets EPERM for
# it and treats the route as dead (404). A static alias (pid 0) is always kept.

param(
  [string]$Bun = "bun",
  [int]$Port = 4390,
  [int]$TerminalWsPort = 3014,
  [string]$Base = "/webcode",
  [int]$TailscaleServe = 1,
  [switch]$CodexSandboxDesktop
)

# The task has no console, so record launcher failures somewhere visible.
trap {
  "$(Get-Date -Format o) launcher error: $_" |
    Out-File -Append -Encoding utf8 (Join-Path $PSScriptRoot ".logs\launcher-error.log")
  exit 1
}

$repo = $PSScriptRoot
$logDir = Join-Path $repo ".logs"
$log = Join-Path $logDir "webcode.log"
New-Item -ItemType Directory -Force $logDir | Out-Null

if ($CodexSandboxDesktop) {
  & (Join-Path $repo 'service\codex-sandbox-desktop.ps1') -BackupDirectory $logDir
}

# A just-stopped instance can hold the log open for a moment while its job
# tears down; wait for it rather than failing the start.
for ($i = 0; $i -lt 60; $i++) {
  try {
    [IO.File]::Open($log, "OpenOrCreate", "ReadWrite", "None").Dispose()
    break
  } catch {
    Start-Sleep -Milliseconds 500
  }
}

# Keep one previous log instead of growing forever.
function Rotate-Log {
  if ((Test-Path $log) -and (Get-Item $log).Length -gt 10MB) {
    Move-Item -Force $log "$log.1"
  }
}
Rotate-Log
Set-Content -Path (Join-Path $logDir "webcode.pid") -Value $PID -Encoding ascii

Set-Location $repo
$portless = Join-Path $repo "node_modules\.bin\portless.exe"
$portlessDir = Join-Path $env:USERPROFILE ".portless"

$env:PORT = "$Port"
$env:HOST = "127.0.0.1"
$env:PORTLESS_URL = "https://webcode.localhost"
$env:NODE_EXTRA_CA_CERTS = Join-Path $portlessDir "ca.pem"
$env:TERMINAL_WS_PORT = "$TerminalWsPort"
$env:WEBCODE_BASE_PATH = $Base
$env:TAILSCALE_SERVE = "$TailscaleServe"

# cmd's redirection writes the child's bytes as-is (PowerShell 5's `>>` would
# re-encode them as UTF-16).
function Log([string]$cmdline) {
  cmd.exe /d /c "$cmdline >> `"$log`" 2>&1"
}

# Supervisor trace, kept in its own file: webcode.log is held by cmd for the
# life of every child, so the supervisor must never depend on being able to
# write there (see the Out-File incident noted at the loop below).
function Mark([string]$message) {
  Add-Content -Path (Join-Path $logDir "supervise.log") -Value "$(Get-Date -Format o) $message" -ErrorAction SilentlyContinue
}

# Run the app and wait for THIS process only.
#
# Log() cannot be used for a supervised app: calling a native command makes
# PowerShell wait for the command's output pipes to close as well as for the
# process to exit, and start.ts's children (vite preview, wtx) inherit those
# pipes. When start.ts died while a child was orphaned, the pipe stayed open
# and the call never returned — measured 2026-09-30 22:19: the launcher sat
# inside Log() for four minutes while the orphaned vite kept serving 200, so
# the supervise loop below never got its turn.
#
# UseShellExecute=$false with no RedirectStandard* creates no pipes at all;
# cmd does the appending itself, exactly as Log() does, and WaitForExit()
# observes cmd alone.
function Start-App {
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = "cmd.exe"
  $psi.Arguments = "/d /c `"`"$Bun`" start.ts >> `"$log`" 2>&1`""
  $psi.WorkingDirectory = $repo
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $proc = [Diagnostics.Process]::Start($psi)
  $proc.WaitForExit()
  return $proc.ExitCode
}

# start.ts's children outlive it, and a restart cannot share a machine with
# them. Two distinct ways they break the next start, both measured 2026-09-30:
#   - vite preview and wtx keep $Port / $TerminalWsPort, and vite runs with
#     --strictPort, so the new instance cannot bind.
#   - every survivor also inherited cmd's handle to webcode.log, which cmd
#     opens without sharing writes. The next `>> webcode.log` then fails, and
#     because `2>&1` points at the file it could not open, cmd dies with exit 1
#     and NO message at all — six silent one-second restarts in a row, with
#     `code serve-web` (on :9999, so no port match) holding the handle.
# Clearing the job covers both, and covers survivors on ports we never listed.
# The port sweep stays as a backstop for anything outside the job — a manual
# `bun run dev` squatting the port the task is about to claim.
function Stop-Leftovers {
  foreach ($id in [WebcodeJob]::Others()) {
    Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
  }
  foreach ($p in @($Port, $TerminalWsPort)) {
    Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty OwningProcess -Unique |
      Where-Object { $_ -ne $PID } |
      ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }
  }
  # Handles close asynchronously after the owner dies; give the log a moment to
  # come free before cmd tries to append to it again.
  Start-Sleep -Milliseconds 500
}

# Deliberately NOT starting the portless proxy here: a proxy running in this
# task's session can't signal desktop-session apps either, so it would drop
# their routes (the same EPERM problem in reverse), and inside the job below
# it would die with every `webcode service stop`. The static alias works with
# whichever proxy your desktop runs; the Tailscale URL needs no proxy at all.

# Put this launcher in a kill-on-close job object. Every child (bun, vite,
# code serve-web, wtx, the shells it spawns) joins the job automatically, so
# when the task is ended (`schtasks /end`, i.e. `webcode service stop`) and this
# process dies, Windows kills the whole tree. Your desktop session can't
# taskkill them itself: the task runs in a separate logon session.
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WebcodeJob {
  [StructLayout(LayoutKind.Sequential)] struct BASIC { public long a, b; public uint LimitFlags; public UIntPtr c, d; public uint e; public UIntPtr f; public uint g, h; }
  [StructLayout(LayoutKind.Sequential)] struct IO { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct EXT { public BASIC Basic; public IO Io; public UIntPtr i, j, k, l; }
  [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr a, string n);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr j, int c, ref EXT i, uint l);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern bool QueryInformationJobObject(IntPtr j, int c, IntPtr i, uint l, IntPtr r);
  static IntPtr job;
  public static bool Enter() {
    job = CreateJobObject(IntPtr.Zero, null);
    var info = new EXT();
    info.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    return SetInformationJobObject(job, 9, ref info, (uint)Marshal.SizeOf(typeof(EXT)))
      && AssignProcessToJobObject(job, GetCurrentProcess());
  }
  // Every pid in the job except this launcher: the app and ALL of its
  // descendants, including ones already orphaned. JobObjectBasicProcessIdList
  // (class 3) is the only enumeration that still finds an orphan — walking
  // ParentProcessId cannot, because an orphan's recorded parent is a dead pid
  // and the chain back to the launcher is broken.
  public static int[] Others() {
    int capacity = 1024;
    int size = 8 + IntPtr.Size * capacity;
    IntPtr buffer = Marshal.AllocHGlobal(size);
    try {
      if (!QueryInformationJobObject(job, 3, buffer, (uint)size, IntPtr.Zero)) return new int[0];
      int count = Marshal.ReadInt32(buffer, 4);
      int me = System.Diagnostics.Process.GetCurrentProcess().Id;
      var list = new System.Collections.Generic.List<int>();
      for (int i = 0; i < count; i++) {
        int id = (int)Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size);
        if (id != me) list.Add(id);
      }
      return list.ToArray();
    } finally { Marshal.FreeHGlobal(buffer); }
  }
}
"@
$inJob = [WebcodeJob]::Enter()

# Route webcode.localhost to our fixed port.
Log "`"$portless`" alias webcode $Port --force"

# Supervise start.ts here rather than leaning on the task's RestartCount.
# Measured 2026-09-30: killing start.ts left the task LastTaskResult 0xFFFFFFFF
# and State=Ready — Task Scheduler did NOT restart it, and nothing ran again
# until the next logon. That is the same shape that left webcode down from
# 2026-09-27 21:28 (the log's last line is `exited: Ok(ExitStatus(1))`) until
# it was reinstalled. So the launcher is the daemon: the task's restart
# settings stay as a second line of defence, but recovery does not depend on
# them.
#
# Backoff grows by phi (1.618) per attempt, capped so a persistently
# broken app retries once a minute instead of spinning, and reset once an
# instance has stayed up long enough to count as healthy — otherwise a crash
# after hours of uptime would inherit the previous crash's long delay.
#
# The loop needs no stop condition: `webcode service stop` ends the task, which
# terminates this process, and the kill-on-close job object above takes the
# children with it — there is no moment where this loop can resurrect an app
# the user just stopped.
#
# Two things the loop must not do, both measured while building it:
#   - Write the log with `Out-File -Append`. The cmd redirection in Log() holds
#     the file for the life of each child, and PowerShell 5's Out-File opens it
#     without sharing writes; the collision threw, the trap at the top of this
#     file caught it, and the launcher exited 1 (2026-09-30 22:13:40 in
#     .logs\launcher-error.log). Every supervise line therefore goes through
#     Log(), i.e. the same cmd append as the app's own output.
#   - Inherit that trap. It is right for start-up (no console, so a failure has
#     to land somewhere visible) but wrong here: a supervisor that exits on a
#     logging hiccup is exactly the failure mode this loop exists to remove.
#     The iteration body is wrapped so only the app's exit drives the loop.
$phi = 1.618
$baseDelaySeconds = 2
$maxDelaySeconds = 60
$healthySeconds = 60
$attempt = 0
while ($true) {
  $startedAt = Get-Date
  try {
    Mark "iteration ${attempt}: clearing leftovers"
    Stop-Leftovers
    # Rotate only now, once the leftovers (and their handles on the log) are
    # gone; a failed rotation must not cost a restart.
    try { Rotate-Log } catch { Mark "iteration ${attempt}: log rotation failed: $_" }
    try {
      Log "echo === webcode start $(Get-Date -Format o) (pid $PID, port $Port, job $inJob, attempt $attempt) ==="
    } catch { }
    Mark "iteration ${attempt}: starting start.ts"
    $exitCode = Start-App
    Mark "iteration ${attempt}: start.ts returned $exitCode"
  } catch {
    $exitCode = "launch-error: $_"
    Mark "iteration ${attempt}: $exitCode"
  }
  $lived = [int]((Get-Date) - $startedAt).TotalSeconds
  if ($lived -ge $healthySeconds) { $attempt = 0 }
  $attempt++
  $delay = [Math]::Min($maxDelaySeconds, [int][Math]::Round($baseDelaySeconds * [Math]::Pow($phi, $attempt - 1)))
  Mark "start.ts exited $exitCode after ${lived}s - restart $attempt in ${delay}s"
  try {
    Log "echo [supervise] $(Get-Date -Format s) start.ts exited $exitCode after ${lived}s - restart $attempt in ${delay}s"
  } catch { }
  Start-Sleep -Seconds $delay
}
