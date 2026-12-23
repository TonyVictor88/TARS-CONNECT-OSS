/**
 * proc · 本地过程管理领域模块（TARS 拉起的子进程统一收口）
 *
 * 职责：
 *  - 模块级统一隐藏启动函数 spawnHidden：任何人起子进程都走它，不出现控制台窗口；
 *  - 窗口可见性判定 isVisibleConsole / listVisibleWindows / listNakedNodePids：
 *    Win32 EnumWindows 按 PID 归属（GetConsoleWindow 只能取本进程控制台，对外部 pid 无效，故不用）；
 *  - 按「端口归属 + 命令行关键字」双条件定位桥进程；先隐藏窗口再优雅停，失败才强杀；
 *  - 桥的隐藏重启（restartBridge）与只隐藏不杀（hideBridge）编排。
 *
 * 安全边界：
 *  - 出站只连本机回环；桥路径取 paths.ts 常量，不接受外部传入路径；
 *  - 传给 PowerShell 的 pid/port 一律先做整数校验再插值，命令行不拼用户文本；
 *  - 子进程 stdout/stderr 写日志文件，不依赖控制台、不落 token；
 *  - 本模块不碰 HTTP 鉴权（token 校验在核心路由层）。
 *
 * 已知坑（馆内 PT-511 / PT-446 / PT-457）：
 *  - Windows 上 `detached:true` 等于 DETACHED_PROCESS，与 CREATE_NO_WINDOW 存在互斥历史；
 *    这里按任务规格默认 detached:true，但留 opts.detached 覆盖位；窗口是否真隐藏以
 *    isVisibleConsole 实测为准，不靠「起了没闪窗」的主观判断。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { openSync, closeSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { probePort } from './bridge-client.ts';
import { readPorts, BRIDGE_DIR, BRIDGE_LOG } from './paths.ts';
import { NODE_EXE, TEMP_DIR, tempEnv } from './runtime-paths.ts';

/** 隐藏启动 VBS 落盘目录（runtime/tmp，临时生成件；与临时目录同一真源）。 */
const VBS_DIR = TEMP_DIR;
/** WSH 解释器绝对路径：GUI 子系统，Run(...,0,False) 全隐藏且脱离本进程会话。 */
const WSCRIPT_EXE = process.env.TARS_WSCRIPT || 'C:\\Windows\\System32\\wscript.exe';
/** 桥脚本绝对路径（与现状进程命令行一致）。 */
const BRIDGE_SCRIPT = join(BRIDGE_DIR, 'src', 'bridge.js');
/** 命令行归属关键字：双条件之一。 */
const BRIDGE_CMD_KEYWORD = 'bridge.js';

/**
 * PowerShell 解释器：优先 TARS_PWSH 覆盖；回退用绝对路径，避免父进程 PATH 被剥掉
 * System32 时裸名 `powershell.exe` spawn ENOENT（表现为端口归属解析静默返回 null）。
 */
const PS_DEFAULT =
  process.env.TARS_PWSH || 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
/** netstat.exe 绝对路径：端口归属主路径，不依赖任何 PowerShell cmdlet / PSModulePath。 */
const NETSTAT_EXE = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'netstat.exe');
/** 保底 PowerShell 子进程必须显式带上的模块路径（父进程 PSModulePath 被剥时 cmdlet 恒空）。 */
const PS_MODULE_PATH = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules';
/** WMI/CIM 与网络枚举首次预热可达 5s+，超时必须留足，否则子进程被误杀成 -1。 */
const PS_TIMEOUT_MS = 15_000;
const BRIDGE_UP_TIMEOUT_MS = 10_000;

/* ------------------------------------------------------------------ */
/* PowerShell 一次性执行封装（隐藏窗口，结果走 stdout 回传）              */
/* ------------------------------------------------------------------ */

type PsResult = { code: number; stdout: string; stderr: string };

/**
 * 跑一段 PowerShell 脚本：windowsHide 不弹窗；脚本以 UTF-16LE base64
 * （EncodedCommand）传入，免引号转义与控制台代码页乱码。超时杀掉子进程。
 */
function runPs(
  script: string,
  timeoutMs: number = PS_TIMEOUT_MS,
  env?: NodeJS.ProcessEnv,
): Promise<PsResult> {
  return new Promise((resolve) => {
    const b64 = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn(
      PS_DEFAULT,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64],
      { windowsHide: true, ...(env ? { env } : {}) },
    );
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      err += d.toString('utf8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: out, stderr: err });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: out, stderr: err });
    });
  });
}

function parseJsonSafe<T>(text: string): T | null {
  const t = text.trim();
  if (t === '') return null;
  try {
    return JSON.parse(t) as T;
  } catch {
    return null;
  }
}

/** 整数 pid/port 校验：非法返回 null，绝不插值进命令行。 */
function asPositiveInt(v: unknown): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 4_294_967_295 ? n : null;
}

/* ------------------------------------------------------------------ */
/* Win32 枚举（user32：EnumWindows / 归属 PID / 可见性 / 隐藏）          */
/* ------------------------------------------------------------------ */

/** 内嵌 C#：枚举顶层可见窗口并按 PID 归属；可按 PID 隐藏其窗口与 owner 窗口。 */
const WIN_ENUM_CS = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class WinEnum {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  const int SW_HIDE = 0;
  static List<IntPtr> Match(uint targetPid) {
    var hits = new List<IntPtr>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid == targetPid) hits.Add(h);
      return true;
    }, IntPtr.Zero);
    return hits;
  }
  public static List<Dictionary<string,object>> Collect() {
    var list = new List<Dictionary<string,object>>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (IsWindowVisible(h)) {
        int len = GetWindowTextLength(h);
        var sb = new StringBuilder(len + 1); GetWindowText(h, sb, sb.Capacity);
        IntPtr owner = GetWindow(h, 4);
        list.Add(new Dictionary<string,object>{
          {"pid", pid}, {"hwnd", h.ToInt64()}, {"title", sb.ToString()}, {"owner", owner.ToInt64()}
        });
      }
      return true;
    }, IntPtr.Zero);
    return list;
  }
  public static List<long> HidePid(uint targetPid) {
    var hidden = new List<long>();
    foreach (var h in Match(targetPid)) {
      ShowWindowAsync(h, SW_HIDE);
      hidden.Add(h.ToInt64());
      IntPtr owner = GetWindow(h, 4);
      if (owner != IntPtr.Zero) { ShowWindowAsync(owner, SW_HIDE); hidden.Add(owner.ToInt64()); }
    }
    return hidden;
  }
}
`;

/** 用 Add-Type 载入 WinEnum C#，再接尾部 PowerShell；统一 UTF-8 输出编码。 */
function psWithWinEnum(tail: string): string {
  return `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8\nAdd-Type @"\n${WIN_ENUM_CS}\n"@\n${tail}`;
}

export type WinInfo = { pid: number; hwnd: number; title: string; owner: number };

/** 全部可见、且带标题的顶层窗口（按归属 PID）。 */
export async function listVisibleWindows(): Promise<WinInfo[]> {
  const script = psWithWinEnum(`@([WinEnum]::Collect()) | ConvertTo-Json -Depth 6 -Compress`);
  const res = await runPs(script);
  const arr = parseJsonSafe<WinInfo | WinInfo[]>(res.stdout);
  if (arr === null) return [];
  const list = Array.isArray(arr) ? arr : [arr];
  return list
    .filter((w) => w && typeof w.pid === 'number' && typeof w.title === 'string' && w.title.trim() !== '')
    .map((w) => ({
      pid: w.pid,
      hwnd: w.hwnd ?? 0,
      title: w.title ?? '',
      owner: w.owner ?? 0,
    }));
}

/**
 * 判定某 pid 是否持有可见控制台/顶层窗口。
 * GetConsoleWindow 取不到外部进程，这里用 EnumWindows 按 PID 归属判定。
 */
export async function isVisibleConsole(pid: number): Promise<boolean> {
  const n = asPositiveInt(pid);
  if (n === null) return false;
  const wins = await listVisibleWindows();
  return wins.some((w) => w.pid === n);
}

/** 等价判据命令：`Get-Process node | Where MainWindowTitle -ne ''` 的 pid 清单。 */
export async function listNakedNodePids(): Promise<number[]> {
  const script = psWithWinEnum([
    '$nodeIds = @(Get-Process node -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)',
    '$wins = @([WinEnum]::Collect())',
    '@($wins | Where-Object { $nodeIds -contains [int]$_.pid -and $_.title -ne "" } | ForEach-Object { [int]$_.pid }) | ConvertTo-Json -Compress',
  ].join('\n'));
  const res = await runPs(script);
  const arr = parseJsonSafe<number | number[]>(res.stdout);
  if (arr === null) return [];
  const list = Array.isArray(arr) ? arr : [arr];
  return list.map((n) => asPositiveInt(n)).filter((n): n is number => n !== null);
}

/** 隐藏指定 pid 持有的窗口及其 owner 窗口；只隐藏，不杀进程。返回被隐藏的 hwnd。 */
export async function hidePidWindows(pid: number): Promise<number[]> {
  const n = asPositiveInt(pid);
  if (n === null) return [];
  const script = psWithWinEnum(`$target = ${n}\n@([WinEnum]::HidePid($target)) | ConvertTo-Json -Compress`);
  const res = await runPs(script);
  const arr = parseJsonSafe<number | number[]>(res.stdout);
  if (arr === null) return [];
  const list = Array.isArray(arr) ? arr : [arr];
  return list.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x !== 0);
}

/* ------------------------------------------------------------------ */
/* 进程定位与生命周期                                                   */
/* ------------------------------------------------------------------ */

/** 跑 netstat -ano；不依赖 cmdlet / PSModulePath。返回退出码与原始 stdout。 */
function runNetstat(timeoutMs = 10_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(NETSTAT_EXE, ['-ano'], { windowsHide: true });
    } catch {
      resolve({ code: -1, stdout: '', stderr: 'netstat spawn failed' });
      return;
    }
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      err += d.toString('utf8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: out, stderr: err });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: out, stderr: err });
    });
  });
}

/**
 * 解析 netstat -ano 文本：只认 TCP LISTENING 行，本地地址按 `:port` 精确尾部匹配
 * （`:3100 ` 不会误匹配 `:31000`）；同一端口多 PID 去重返回。
 */
function parseNetstatListeners(text: string, port: number): number[] {
  const pids = new Set<number>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 5) continue;
    if (cols[0].toUpperCase() !== 'TCP') continue;
    const local = cols[1];
    const state = cols[3].toUpperCase();
    if (state !== 'LISTENING') continue;
    if (!local.endsWith(`:${port}`)) continue;
    const pid = asPositiveInt(cols[cols.length - 1]);
    if (pid !== null) pids.add(pid);
  }
  return [...pids];
}

/**
 * 取某端口 LISTEN 状态的全部归属 PID（去重）。
 * 主路径 netstat.exe 直解析；netstat 不可用时才走 PowerShell 保底（显式 PSModulePath）；
 * 两条都不成返回空数组 —— 调用方须自行区分「端口空闲」与「解析不到 owner」，不得误报已停。
 */
export async function findListenerPids(port: number): Promise<number[]> {
  const n = asPositiveInt(port);
  if (n === null) return [];

  // 主路径：netstat.exe（无 cmdlet 依赖）。
  const net = await runNetstat();
  if (net.code === 0 && net.stdout.trim() !== '') {
    return parseNetstatListeners(net.stdout, n);
  }

  // 次路径：PowerShell 保底，显式注入 PSModulePath / SystemRoot / ComSpec。
  const fallbackEnv: NodeJS.ProcessEnv = {
    ...process.env,
    SystemRoot: process.env.SystemRoot || 'C:\\Windows',
    ComSpec: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe',
    PSModulePath: PS_MODULE_PATH,
  };
  const script =
    `$c = Get-NetTCPConnection -LocalPort ${n} -State Listen -ErrorAction SilentlyContinue | ` +
    `Select-Object -ExpandProperty OwningProcess\nif ($c) { Write-Output (($c | Select-Object -Unique) -join ',') }`;
  const res = await runPs(script, PS_TIMEOUT_MS, fallbackEnv);
  return res.stdout
    .split(/[,\s]+/)
    .map((s) => asPositiveInt(s))
    .filter((p): p is number => p !== null);
}

/** 取某端口 LISTEN 状态的首个归属 pid；没有返回 null。 */
export async function findListenerPid(port: number): Promise<number | null> {
  const pids = await findListenerPids(port);
  return pids[0] ?? null;
}

/** 取某 pid 的命令行（取不到返回空串）。 */
export async function getCmdline(pid: number): Promise<string> {
  const n = asPositiveInt(pid);
  if (n === null) return '';
  const script =
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${n}" -ErrorAction SilentlyContinue\n` +
    `if ($p) { Write-Output $p.CommandLine }`;
  const res = await runPs(script);
  return res.stdout.trim();
}

/**
 * 进程是否仍在（原生判活）：`process.kill(pid, 0)` 不抛即存活；`ESRCH` 视为已退出；
 * `EPERM/EACCES` 表示进程存在但无权访问，保守按存活处理，避免把活进程误判成死进程造成假绿。
 * 不再走 PowerShell `Get-Process`：树内 node 拉起的 PS 看不到其它进程，会把活进程报成死进程。
 */
export async function isProcessAlive(pid: number): Promise<boolean> {
  const n = asPositiveInt(pid);
  if (n === null) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') return false;
    return true;
  }
}

export type LocatedProcess = { pid: number; cmdline: string };

/**
 * 双条件定位桥进程：端口归属 **且** 命令行含 bridge.js；任一不满足返回 null，
 * 避免误杀同目录下的其它 node（mcp-*.js 等）。
 */
export async function findBridgeProcess(): Promise<LocatedProcess | null> {
  const port = readPorts().bridgeCtrl;
  const pid = await findListenerPid(port);
  if (pid === null) return null;
  const cmdline = await getCmdline(pid);
  if (!cmdline.toLowerCase().includes(BRIDGE_CMD_KEYWORD)) return null;
  return { pid, cmdline };
}

/**
 * 停进程：先隐藏窗口（SW_HIDE + owner，失败不阻断），再原生 `SIGKILL`
 * （Windows 上即 TerminateProcess，等价 -Force）；原生抛 `EPERM/EACCES` 才回退
 * PowerShell `Stop-Process -Force` 兜底；`ESRCH` 视为进程已不存在。
 * 返回是否最终退出、是否用过强杀。
 *
 * 口径变更（2026-11-20）：树内 node 拉起的 PowerShell 看不到/动不了其它进程
 * （实测 Stop-Process 报找不到进程、dummy 存活），终止改原生优先；PS 仅作跨权限兜底，
 * 不再作主路径判活。
 */
export async function stopPid(pid: number): Promise<{ stopped: boolean; forced: boolean }> {
  const n = asPositiveInt(pid);
  if (n === null) return { stopped: false, forced: false };

  try {
    await hidePidWindows(n);
  } catch {
    /* 隐藏失败不阻断停止流程 */
  }

  let forced = false;
  try {
    process.kill(n, 'SIGKILL');
    forced = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') {
      return { stopped: true, forced: false };
    }
    if (code === 'EPERM' || code === 'EACCES') {
      // 原生无权访问：回退 PowerShell -Force 兜底（E 盘 node / 其它机器不回归）。
      await runPs(`Stop-Process -Id ${n} -Force -ErrorAction SilentlyContinue`, 3000);
      await new Promise((r) => setTimeout(r, 500));
      forced = true;
    } else {
      return { stopped: false, forced: false };
    }
  }

  await new Promise((r) => setTimeout(r, 500));
  const alive = await isProcessAlive(n);
  return { stopped: !alive, forced };
}

/* ------------------------------------------------------------------ */
/* 统一隐藏启动                                                         */
/* ------------------------------------------------------------------ */

export type HiddenSpawnOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** stdout/stderr 追加到此日志文件；不给则全 ignore，不靠控制台。 */
  logFile?: string;
  /** 默认 true（任务 A 规格）；遇 PT-511 互斥坑时可传 false 覆盖。 */
  detached?: boolean;
  /** Spawn via WMI Win32_Process.Create to escape parent Windows Job Objects (falls back to WScript.Shell.Run). */
  breakawayFromJob?: boolean;
};

/**
 * 模块级统一隐藏启动：任何拉起子进程的入口都应走这里。
 *  - windowsHide:true；stdio 默认全 ignore，给 logFile 时 out/err 落到文件 fd；
 *  - detached 默认 true；启动后 child.unref()，不挂本服务退出钩子；
 *  - 子进程报错只记内部状态，不弹控制台、不把 stack 吐给前端。
 */
export function spawnHidden(
  cmd: string,
  args: string[],
  opts: HiddenSpawnOptions = {},
): ChildProcess {
  let fdOut: number | undefined;
  let fdErr: number | undefined;
  if (opts.logFile) {
    try {
      fdOut = openSync(opts.logFile, 'a');
      fdErr = fdOut;
    } catch {
      fdOut = undefined;
      fdErr = undefined;
    }
  }
  const stdio: Array<number | 'ignore'> = ['ignore', fdOut ?? 'ignore', fdErr ?? 'ignore'];

  const child = spawn(cmd, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    windowsHide: true,
    detached: opts.detached ?? true,
    stdio: stdio as unknown as ('ignore' | number)[],
  });
  child.unref();

  if (fdOut) {
    try {
      closeSync(fdOut);
    } catch {
      /* ignore */
    }
  }
  if (fdErr && fdErr !== fdOut) {
    try {
      closeSync(fdErr);
    } catch {
      /* ignore */
    }
  }
  child.on('error', () => {
    /* 启动失败由调用方探活判定，不在此弹窗 */
  });
  return child;
}

/** 命令段包双引号；内部双引号原样保留（服务路径/参数全部来自白名单常量，不取前端输入）。 */
export function quoteArg(s: string): string {
  return `"${s}"`;
}

export type HiddenWrapOptions = {
  /** 文件名标签（区分各服务，避免互相覆盖）。 */
  tag: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** stdout/stderr 追加到此日志文件；不给则 bat 内不做重定向。 */
  logFile?: string;
  detached?: boolean;
  /** Spawn via WMI Win32_Process.Create to escape parent Windows Job Objects (falls back to WScript.Shell.Run). */
  breakawayFromJob?: boolean;
};

/**
 * wscript VBS 内联 cmd 隐藏脱离启动（2026-11-17 业务复测定案）。
 *
 * 实测通道对照（_agent-tmp/hidden-spawn-261117/，探针极简常驻服务不能替代业务复测）：
 *  - 存活：VBS `Run "cmd /s /c \"<整条命令>\"", 0, False`（exe/script/args 按需加引号，
 *    命令行引号规则见下方 spawnHiddenWrap 注释，2026-11-18 实测更新）；
 *    显式 cmd 调用、stdout/stderr 落日志文件；业务 node 存活、端口 LISTEN，
 *    conhost 挂在隐藏 cmd 包装层，node 名下无 conhost 子进程。
 *  - 秒退/不拉起：① VBS 直接 Run .bat（本会话 .bat 关联解析失败，连标记文件都不生成）；
 *    ② VBS → `cmd /c <bat>` 同样不拉起；③ 内联 cmd 直起 node 但 stdout/stderr 继承
 *    隐藏控制台句柄时，重型应用在首条日志落盘前即退出。
 *
 * 约束：
 *  - `WshShell.Run cmd, 0, False`：SW_HIDE、不等待，子进程脱离本会话存活；
 *  - 环境由 Node 侧 env 块随 wscript 继承，不拼进命令行（`set X=…&&` 不进命令串）；
 *  - 禁用 `cmd /c start /b`（继承会话控制台，conhost 照样分配）与裸 `Start-Process`
 *    （随会话中断被带走）；VBS 也不直起 node（conhost 会挂在 node 自己名下）。
 */
export function spawnHiddenWrap(
  exe: string,
  script: string,
  args: string[],
  opts: HiddenWrapOptions,
): ChildProcess {
  mkdirSync(VBS_DIR, { recursive: true });
  const vbsPath = join(VBS_DIR, `wrap-${opts.tag}.vbs`);

  // 引号规则（2026-11-18 实测定案，探针见 artifacts/probe-space/）：
  //  - 旧坑（2026-11-17）：`cmd /c` 后直接给 exe/script 加双引号，cmd 剥掉首尾引号、命令行被破坏，
  //    node 2 秒内秒退；当时无引号能活，是因为旧 E 树路径不含空格。
  //  - 空格坑（2026-11-18 回归）：迁入 J 树后 script 路径含空格（<AI_WORKSPACE> cmd
  //    按空格切段，node 报 MODULE_NOT_FOUND 'J:\AI'。
  //  - 实测矩阵（wscript VBS 隐藏通道，dummy 常驻 30s）：裸路径、cmd /c 仅 token 加引号、
  //    双包裹不封口、整行单包裹、/s 只包程序段、/s 仅 token 加引号 —— 全部秒退且日志不落盘；
  //    唯一存活且 stdout/stderr 正常落日志的写法是 `cmd /s /c "<整条命令>"`：外层一对引号包住
  //    整条命令（/s 只剥最外层一对引号，内部 token 引号保留），exe/script/args 各自按需加引号。
  const quoteIfNeeded = (s: string): string => (/[\s"]/.test(s) ? `"${s}"` : s);
  const program = [
    quoteIfNeeded(exe),
    ...(script ? [quoteIfNeeded(script)] : []),
    ...args.map((a) => (/[\s]/.test(a) ? `"${a}"` : a)),
  ].join(' ');
  let inner = program;
  if (opts.logFile) {
    inner += ` >> "${opts.logFile.replace(/"/g, '""')}" 2>&1`;
  }
  const cmdLine = `cmd /s /c "${inner}"`;

  const escCmd = cmdLine.replace(/"/g, '""');
  const escCwd = opts.cwd ? opts.cwd.replace(/"/g, '""') : '';
  const vbsLines = [
    'Option Explicit',
    'Dim sh',
    'Set sh = CreateObject("WScript.Shell")',
  ];
  if (opts.cwd) vbsLines.push(`sh.CurrentDirectory = "${escCwd}"`);
  if (opts.breakawayFromJob) {
    vbsLines.push(
      'On Error Resume Next',
      'Dim wmi, si, wmiPid, wmiRc',
      'Set wmi = GetObject("winmgmts:\\\\.\\root\\cimv2:Win32_Process")',
      'Set si = GetObject("winmgmts:\\\\.\\root\\cimv2:Win32_ProcessStartup").SpawnInstance_',
      'si.ShowWindow = 0',
      `wmiRc = wmi.Create("${escCmd}", ${opts.cwd ? `"${escCwd}"` : 'Null'}, si, wmiPid)`,
      'If Err.Number <> 0 Or wmiRc <> 0 Then',
      '  Err.Clear',
      '  On Error GoTo 0',
      `  sh.Run "${escCmd}", 0, False`,
      'End If',
    );
  } else {
    vbsLines.push(`sh.Run "${escCmd}", 0, False`);
  }
  writeFileSync(vbsPath, vbsLines.join('\r\n') + '\r\n', 'utf8');

  return spawnHidden(WSCRIPT_EXE, ['//B', '//Nologo', vbsPath], {
    cwd: opts.cwd,
    env: opts.env,
    detached: opts.detached ?? true,
  });
}

/** 隐藏拉起桥进程，返回新 pid；拉起失败返回 null。 */
export function startBridge(): Promise<number | null> {
  return new Promise((resolve) => {
    let settled = false;
    const child = spawnHiddenWrap(NODE_EXE, BRIDGE_SCRIPT, [], {
      tag: 'bridge-legacy',
      cwd: BRIDGE_DIR,
      env: { ...process.env, ...tempEnv() },
      logFile: BRIDGE_LOG,
    });
    const pid = typeof child.pid === 'number' ? child.pid : null;
    child.on('error', () => {
      if (!settled) {
        settled = true;
        resolve(null);
      }
    });
    // 给一刻时间暴露「立即退出」类失败；pid 仍回传，最终以端口探活为准。
    setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(pid);
      }
    }, 300);
  });
}

/** 轮询端口直到 LISTEN；超时返回 false。 */
export async function waitPortUp(port: number, timeoutMs: number = BRIDGE_UP_TIMEOUT_MS): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probePort(port, 600)) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* 桥启停编排                                                           */
/* ------------------------------------------------------------------ */

export type BridgeRestartResult = {
  ok: boolean;
  pid: number | null;
  port: number;
  up: boolean;
  consoleHidden: boolean;
  /** 全流程耗时（定位旧进程 + 停止 + 启动 + 探活 + 可见性断言）。 */
  elapsedMs: number;
  /** 新进程启动到端口 LISTEN 的耗时；未起来为 null。 */
  portUpMs: number | null;
  before: { pid: number | null; visible: boolean | null };
  after: { pid: number | null; visible: boolean | null };
  reason?: string;
};

/**
 * 重启桥：双条件定位旧进程 → 隐藏窗口 → 优雅停（失败才强杀）→
 * 隐藏启动新进程 → 轮询 3100 LISTEN（≤10s）→ 断言新进程无可见控制台。
 * 任何阶段失败都回具体原因，不假装成功。
 */
export async function restartBridge(): Promise<BridgeRestartResult> {
  const port = readPorts().bridgeCtrl;
  const t0 = Date.now();
  const before = await findBridgeProcess();
  let beforeVisible: boolean | null = null;
  if (before) beforeVisible = await isVisibleConsole(before.pid);

  if (before) {
    const stopped = await stopPid(before.pid);
    if (!stopped.stopped) {
      return {
        ok: false,
        pid: before.pid,
        port,
        up: false,
        consoleHidden: false,
        elapsedMs: Date.now() - t0,
        portUpMs: null,
        before: { pid: before.pid, visible: beforeVisible },
        after: { pid: null, visible: null },
        reason: 'old_process_not_stopped',
      };
    }
  }

  const tSpawn = Date.now();
  const pid = await startBridge();
  if (pid === null) {
    return {
      ok: false,
      pid: null,
      port,
      up: false,
      consoleHidden: false,
      elapsedMs: Date.now() - t0,
      portUpMs: null,
      before: { pid: before?.pid ?? null, visible: beforeVisible },
      after: { pid: null, visible: null },
      reason: 'spawn_failed',
    };
  }

  const up = await waitPortUp(port, BRIDGE_UP_TIMEOUT_MS);
  const portUpMs = up ? Date.now() - tSpawn : null;
  let afterVisible: boolean | null = null;
  if (up) afterVisible = await isVisibleConsole(pid);
  const consoleHidden = up && afterVisible === false;

  return {
    ok: up && consoleHidden,
    pid,
    port,
    up,
    consoleHidden,
    elapsedMs: Date.now() - t0,
    portUpMs,
    before: { pid: before?.pid ?? null, visible: beforeVisible },
    after: { pid, visible: afterVisible },
    reason: up ? (consoleHidden ? undefined : 'console_visible') : 'port_not_up',
  };
}

export type BridgeHideResult = {
  ok: boolean;
  pid: number | null;
  hid: number[];
  stillAlive: boolean;
  reason?: string;
};

/* ------------------------------------------------------------------ */
/* 进程树（后代枚举 + 自底向上树杀；新增导出，不动既有 stopPid 签名）      */
/* ------------------------------------------------------------------ */

/**
 * 递归收集 rootPid 的全部后代 PID（BFS 按 ParentProcessId），不含 root 自身。
 * 注意 pid 复用：调用方在杀每个 PID 前都应再过一次 isProcessAlive，
 * 本函数只做当下快照，不持有进程句柄。
 */
export async function collectDescendantPids(rootPid: number): Promise<number[]> {
  const root = asPositiveInt(rootPid);
  if (root === null) return [];
  const script = [
    `$root = ${root}`,
    `$all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)`,
    `$byParent = @{}`,
    `foreach ($p in $all) {`,
    `  $par = [int]$p.ParentProcessId`,
    `  if (-not $byParent.ContainsKey($par)) { $byParent[$par] = @() }`,
    `  $byParent[$par] += [int]$p.ProcessId`,
    `}`,
    `$out = New-Object System.Collections.Generic.List[int]`,
    `$queue = New-Object System.Collections.Queue`,
    `$queue.Enqueue($root)`,
    `while ($queue.Count -gt 0) {`,
    `  $cur = [int]$queue.Dequeue()`,
    `  if ($byParent.ContainsKey($cur)) {`,
    `    foreach ($child in $byParent[$cur]) {`,
    `      if ($child -ne $root -and -not $out.Contains($child)) { $out.Add($child); $queue.Enqueue($child) }`,
    `    }`,
    `  }`,
    `}`,
    `$out | ConvertTo-Json -Compress`,
  ].join('\n');
  const res = await runPs(script);
  const arr = parseJsonSafe<number | number[]>(res.stdout);
  if (arr === null) return [];
  const list = Array.isArray(arr) ? arr : [arr];
  return list.map((n) => asPositiveInt(n)).filter((n): n is number => n !== null);
}

export type KillTreeResult = {
  /** 全部入口 + 后代都已消失（被命令行护栏跳过的不计入 remaining）。 */
  ok: boolean;
  /** 确认消失的 PID（含 root）。 */
  killed: number[];
  /** 超时仍存活的 PID。 */
  remaining: number[];
  /** 命令行未命中归属关键字而跳过、未动刀的 PID（pid 复用防护）。 */
  skipped: number[];
  /** 是否用过强杀。 */
  forced: boolean;
};

export type KillTreeOptions = {
  timeoutMs?: number;
  /**
   * 命令行归属关键字（小写子串，任一命中即放行）。不传 = 不做命令行校验（既有语义）。
   * 命中白名单端口但命令行对不上的 PID 视为复用/串号，跳过并记入 skipped，绝不强杀。
   */
  cmdlineKeywords?: string[];
};

/**
 * 树杀：先后代（自底向上）后入口，每步确认消失；超时回 remaining。
 * 终止/判活复用 stopPid / isProcessAlive 的原生优先口径；
 * 只接受调用方按白名单端口解析出的 PID，本函数不做任何名字/模糊匹配。
 * 已知限制：后代枚举仍走 WMI/PS（collectDescendantPids）；树内 node 拉起的 PS 枚举
 * 若失效会返回空数组，此时只杀 root、后代可能残留，记入 remaining/由调用方探活兜底。
 */
export async function killTree(
  pid: number,
  opts: KillTreeOptions = {},
): Promise<KillTreeResult> {
  const root = asPositiveInt(pid);
  if (root === null) {
    return { ok: false, killed: [], remaining: [pid], skipped: [], forced: false };
  }
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const keywords = (opts.cmdlineKeywords ?? []).map((k) => k.toLowerCase());
  const deadline = Date.now() + timeoutMs;
  const descendants = await collectDescendantPids(root);
  const killed: number[] = [];
  const remaining: number[] = [];
  const skipped: number[] = [];
  let forced = false;

  /** 命令行归属护栏：有关键字时，cmdline 必须命中至少一个，否则跳过不动刀。 */
  const matchesGuard = async (target: number): Promise<boolean> => {
    if (keywords.length === 0) return true;
    const cmd = (await getCmdline(target)).toLowerCase();
    return keywords.some((k) => cmd.includes(k));
  };

  const stopOne = async (target: number): Promise<void> => {
    if (!(await matchesGuard(target))) {
      skipped.push(target);
      return;
    }
    const r = await stopPid(target);
    forced = forced || r.forced;
    if (await isProcessAlive(target)) {
      remaining.push(target);
    } else {
      killed.push(target);
    }
  };

  // 后代逆序（BFS 自顶向下 → 自底向上），先杀叶子。
  for (const child of [...descendants].reverse()) {
    if (Date.now() > deadline) {
      remaining.push(child);
      continue;
    }
    if (!(await isProcessAlive(child))) continue;
    await stopOne(child);
  }

  if (await isProcessAlive(root)) {
    await stopOne(root);
  } else {
    killed.push(root);
  }

  return { ok: remaining.length === 0, killed, remaining, skipped, forced };
}

/** 只隐藏桥窗口，不杀进程。 */
export async function hideBridge(): Promise<BridgeHideResult> {
  const found = await findBridgeProcess();
  if (!found) {
    return { ok: false, pid: null, hid: [], stillAlive: false, reason: 'bridge_not_found' };
  }
  const hid = await hidePidWindows(found.pid);
  const stillAlive = await isProcessAlive(found.pid);
  return {
    ok: stillAlive,
    pid: found.pid,
    hid,
    stillAlive,
    reason: stillAlive ? undefined : 'process_exited',
  };
}
