/**
 * 运行时路径真源（Node 解释器 / 临时目录 / runtime 目录）。
 *
 * 唯一真源：同一语义只在本模块定义一次，其它模块一律从这里引入，不在各自文件写死盘符。
 *  - NODE_EXE：默认取树内便携 node（runtime/node/node.exe），TARS_NODE_EXE 可覆盖，树内缺失再回退 process.execPath；
 *  - PORTABLE_NODE_EXE：树内便携 node（runtime/node/node.exe），仅供启动方式引用与自检；
 *  - TEMP_DIR：常驻服务临时目录（runtime/tmp），TARS_TEMP_DIR 可覆盖；
 *    进程完整性级别随启动目录标签走：在带 Low 标签的目录启动会把服务钉在 Low(4096)，写 C:\Temp 等受限位置被拒；
 *    统一落树内 runtime/tmp 并显式传子进程 TEMP/TMP，避免继承父进程环境。
 *
 * 完整性级别事实（2026-11-20 实测）：进程完整性级别由启动目录的完整性标签决定 ——
 * 从带 Low 标签的目录启动会被钉在 Low(4096)，从带 Medium 标签的目录启动会被钉在
 * Medium(8192)；与盘符、与文件字节无关。旧结论「安全软件按盘符降权」作废。
 */
import { mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根：server/data/local/runtime-paths.ts -> ../../../ => <repo>。 */
export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** 运行时目录（runtime/：node / tmp / logs / state 等活产物）。 */
export const RUNTIME_DIR = join(REPO_ROOT, 'runtime');

/** 便携运行时（树内 node.exe，随树走；换机 / 无系统 node 时用它启动）。 */
export const PORTABLE_NODE_EXE = join(RUNTIME_DIR, 'node', 'node.exe');

/**
 * 常驻服务解释器：TARS_NODE_EXE 优先级最高；默认取树内 PORTABLE_NODE_EXE，
 * 树内 node 不存在时回退拉起者自身的 process.execPath。
 */
export const NODE_EXE = process.env.TARS_NODE_EXE
  || (existsSync(PORTABLE_NODE_EXE) ? PORTABLE_NODE_EXE : process.execPath);

/**
 * Node 解释器所在目录（前置进子进程 PATH，提供 node/npm/npx 命令名解析）。
 * 跟随 NODE_EXE：解释器在哪个目录，PATH 首段即回该目录。
 */
export const NODE_PATH_DIR = dirname(NODE_EXE);

/** 常驻服务临时目录；TARS_TEMP_DIR 可覆盖。 */
export const TEMP_DIR = process.env.TARS_TEMP_DIR || join(RUNTIME_DIR, 'tmp');

/** 幂等确保临时目录存在；调用方在落盘 / 传 env 前先调。 */
export function ensureTempDir(): void {
  mkdirSync(TEMP_DIR, { recursive: true });
}

/**
 * 子进程临时目录 env：TEMP / TMP 都指向 TEMP_DIR。
 * 必须显式随 spawn env 块传入（PT-377：漏传 env 会继承父进程的 C 盘 TEMP）。
 */
export function tempEnv(): { TEMP: string; TMP: string } {
  return { TEMP: TEMP_DIR, TMP: TEMP_DIR };
}
