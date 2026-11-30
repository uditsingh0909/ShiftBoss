// What the terminal host asks Windows itself, through bun:ffi (kernel32, user32): whether the job object this process
// runs in ends its processes when it closes, and whether the computer's session is ending (sign-out, shutdown). The
// decisions are pure functions over small answers; the FFI calls are wrapped in `windowsApi()`, which tests replace.
// None of it runs anywhere but Windows (every call answers null elsewhere).

/** JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: closing the job's last handle ends every process in it. */
export const KILL_ON_JOB_CLOSE = 0x2000;
/** JobObjectExtendedLimitInformation, for QueryInformationJobObject. */
export const JOB_EXTENDED_LIMIT_INFO = 9;
/** sizeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION) on 64-bit Windows, and where BasicLimitInformation.LimitFlags is in it. */
export const JOB_INFO_SIZE = 144;
export const LIMIT_FLAGS_AT = 16;
/** GetSystemMetrics(SM_SHUTTINGDOWN): non-zero while the session is ending, sign-out included. */
export const SM_SHUTTINGDOWN = 0x2000;
/** STATUS_CONTROL_C_EXIT: how a console program ends on Ctrl+C or a console close or logoff event it did not handle. */
export const STATUS_CONTROL_C_EXIT = 0xc000013a;

/** The few answers Windows gives, each null when it could not be asked. */
export interface WindowsApi {
  /** IsProcessInJob(GetCurrentProcess(), NULL). */
  inJob(): boolean | null;
  /** QueryInformationJobObject(NULL, JobObjectExtendedLimitInformation): BasicLimitInformation.LimitFlags. */
  jobLimitFlags(): number | null;
  /** GetSystemMetrics(SM_SHUTTINGDOWN) !== 0. */
  shuttingDown(): boolean | null;
}

/**
 * Does the job this process is in end its processes when it closes (a terminal, an IDE or an app that puts what it
 * starts in a kill-on-close job)? Then a host started as an ordinary child dies with it, and every session with the
 * host. false: not in a job, or a job that lets its processes outlive it. null: Windows could not be asked.
 */
export function jobKillsOnClose(api: Pick<WindowsApi, 'inJob' | 'jobLimitFlags'>): boolean | null {
  const inJob = api.inJob();
  if (inJob === null) return null;
  if (!inJob) return false;
  const flags = api.jobLimitFlags();
  if (flags === null) return null;
  return (flags & KILL_ON_JOB_CLOSE) !== 0;
}

/** Did a pane's program end the way Windows ends a console program on Ctrl+C, a console close or a sign-out? */
export function interruptedExit(code: number | null | undefined): boolean {
  if (typeof code !== 'number' || !Number.isFinite(code)) return false;
  return (code >>> 0) === STATUS_CONTROL_C_EXIT;
}

/** How the host starts on Windows: through WMI first when the caller's job would end it, else the usual order. */
export function windowsStartOrder(killsOnClose: boolean | null): ('detached' | 'wmi')[] {
  return killsOnClose ? ['wmi'] : ['detached', 'wmi'];
}

let api: WindowsApi | null | undefined;

/** The real calls, loaded once; null off Windows or when bun:ffi cannot load them. */
export function windowsApi(): WindowsApi | null {
  if (api !== undefined) return api;
  api = null;
  if (process.platform !== 'win32') return api;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { dlopen, FFIType, ptr } = require('bun:ffi') as typeof import('bun:ffi');
    const k32 = dlopen('kernel32.dll', {
      IsProcessInJob: { args: [FFIType.i64, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      QueryInformationJobObject: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    });
    let u32: { symbols: { GetSystemMetrics: (n: number) => number } } | null = null;
    try { u32 = dlopen('user32.dll', { GetSystemMetrics: { args: [FFIType.i32], returns: FFIType.i32 } }) as any; } catch { u32 = null; }
    api = {
      inJob() {
        try {
          const out = new Int32Array(1);
          // GetCurrentProcess() is the pseudo handle -1.
          return k32.symbols.IsProcessInJob(-1n, null, ptr(out)) ? out[0] !== 0 : null;
        } catch { return null; }
      },
      jobLimitFlags() {
        try {
          const buf = new Uint8Array(JOB_INFO_SIZE);
          if (!k32.symbols.QueryInformationJobObject(null, JOB_EXTENDED_LIMIT_INFO, ptr(buf), JOB_INFO_SIZE, null)) return null;
          return new DataView(buf.buffer).getUint32(LIMIT_FLAGS_AT, true);
        } catch { return null; }
      },
      shuttingDown() {
        try { return u32 ? u32.symbols.GetSystemMetrics(SM_SHUTTINGDOWN) !== 0 : null; } catch { return null; }
      },
    };
  } catch { api = null; }
  return api;
}

/** Tests only: answer with this instead of Windows (null: as off Windows). */
export function setWindowsApiForTest(a: WindowsApi | null | undefined): void { api = a; }
