import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import { runZig } from './toolchain.js';

export type CompressionCodec = 'zstd' | 'brotli';

export type CompressAddonOptions = {
  zig: Parameters<typeof runZig>[0];
  cwd: string;
  temporaryDir: string;
  addonName: string;
  rawPath: string;
  outputPath: string;
  target?: string;
  includeDir: string;
  commonFlags: string[];
  windowsHostObject?: string;
  codec?: CompressionCodec;
};

function isWindowsTarget(target: string | undefined): boolean {
  if (target?.toLowerCase() === 'native') return process.platform === 'win32';
  return target ? target.includes('windows') : process.platform === 'win32';
}

function isMacosTarget(target: string | undefined): boolean {
  if (target?.toLowerCase() === 'native') return process.platform === 'darwin';
  return target ? target.includes('macos') || target.includes('darwin') : process.platform === 'darwin';
}

function escapeCString(input: string): string {
  return input
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
}

function buildExtractorJs(addonName: string, sha256: string, codec: CompressionCodec): string {
  // Runs via napi_run_script; receives (payloadUint8Array, dirIndex, forceRewrite).
  // Returns "<cachedPath>\0<usedDirIndex>\0<noCacheFlag>" or "" if no candidate cache dirs remain.
  const nameJson = JSON.stringify(addonName);
  const hashJson = JSON.stringify(sha256);
  const codecJson = JSON.stringify(codec);
  return `(function(payload, dirIndex, force) {
  const fs = process.getBuiltinModule('node:fs');
  const os = process.getBuiltinModule('node:os');
  const path = process.getBuiltinModule('node:path');
  const z = process.getBuiltinModule('node:zlib');
  const crypto = process.getBuiltinModule('node:crypto');
  const name = ${nameJson};
  const sha = ${hashJson};
  const codec = ${codecJson};
  const isUnix = process.platform !== 'win32';
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  const subdir = uid >= 0 ? 'marmotta-native-' + uid : 'marmotta-native';
  const envDir = process.env.MARMOTTA_NATIVE_CACHE;
  const noCache = envDir === '0' || envDir === 'false' || envDir === 'none';
  const candidates = [];
  if (envDir && !noCache && envDir !== 'tmpdir') {
    candidates.push(path.join(envDir, subdir));
  } else {
    if (envDir !== 'tmpdir') {
      if (process.platform === 'darwin' && process.env.HOME) {
        candidates.push(path.join(process.env.HOME, 'Library', 'Caches', subdir));
      } else if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
        candidates.push(path.join(process.env.LOCALAPPDATA, subdir));
      } else if (isUnix) {
        if (process.env.XDG_CACHE_HOME) candidates.push(path.join(process.env.XDG_CACHE_HOME, subdir));
        if (process.env.HOME) candidates.push(path.join(process.env.HOME, '.cache', subdir));
      }
    }
    candidates.push(path.join(os.tmpdir(), subdir));
  }
  const seen = new Set();
  const dirs = candidates.filter((d) => { if (seen.has(d)) return false; seen.add(d); return true; });
  for (let i = dirIndex; i < dirs.length; i++) {
    const dir = dirs[i];
    const fileName = noCache
      ? name + '-' + sha.slice(0, 16) + '-p' + process.pid + '-' + Math.random().toString(36).slice(2, 8) + '.node'
      : name + '-' + sha.slice(0, 16) + '.node';
    const target = path.join(dir, fileName);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const dirStat = fs.lstatSync(dir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
      if (isUnix && uid >= 0) {
        if (dirStat.uid !== uid) continue;
        if ((dirStat.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
      }
      if (!force && !noCache && fs.existsSync(target)) {
        const st = fs.lstatSync(target);
        const owned = !isUnix || uid < 0 || (st.uid === uid && (st.mode & 0o022) === 0);
        if (!st.isSymbolicLink() && st.isFile() && st.size > 0 && owned) {
          return target + '\\0' + i + '\\00';
        }
      }
      if (force) {
        try { fs.unlinkSync(target); } catch {}
      }
      const raw = codec === 'zstd' ? z.zstdDecompressSync(payload) : z.brotliDecompressSync(payload);
      const actual = crypto.createHash('sha256').update(raw).digest('hex');
      if (actual !== sha) throw new Error('marmotta: compressed addon sha256 mismatch');
      const tmp = path.join(dir, '.' + name + '-' + process.pid + '-' + Math.random().toString(36).slice(2) + '.tmp');
      const fd = fs.openSync(tmp, 'wx', 0o700);
      try {
        fs.writeFileSync(fd, raw);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      try {
        fs.renameSync(tmp, target);
      } catch (err) {
        try { fs.unlinkSync(tmp); } catch {}
        if (!fs.existsSync(target)) throw err;
      }
      return target + '\\0' + i + '\\0' + (noCache ? '1' : '0');
    } catch {
      continue;
    }
  }
  return '';
})`;
}

function buildPayloadAsm(payloadPath: string, macos: boolean, windows: boolean): string {
  // Always use forward slashes in .incbin so Windows paths don't trigger assembler escapes.
  const escapedPayload = escapeCString(payloadPath.replace(/\\/g, '/'));
  const asmSection = macos ? '.section __TEXT,__const' : '.section .rodata';
  const symPrefix = macos ? '_' : '';
  const gnuStack = !macos && !windows ? '\n.section .note.GNU-stack,"",@progbits\n' : '\n';
  return `${asmSection}
.balign 16
.global ${symPrefix}marmotta_payload_start
${symPrefix}marmotta_payload_start:
.incbin "${escapedPayload}"
.global ${symPrefix}marmotta_payload_end
${symPrefix}marmotta_payload_end:${gnuStack}`;
}

function buildStubC(extractorJs: string): string {
  const escapedJs = escapeCString(extractorJs);

  return `#include <node_api.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#include <windows.h>
#else
#include <dlfcn.h>
#include <pthread.h>
#include <unistd.h>
#endif

extern const uint8_t marmotta_payload_start[];
extern const uint8_t marmotta_payload_end[];

typedef napi_value (*marmotta_register_fn)(napi_env, napi_value);

#ifdef _WIN32
static SRWLOCK g_lock = SRWLOCK_INIT;
#else
static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
#endif
static marmotta_register_fn g_register_fn = NULL;

static void lock_stub(void) {
#ifdef _WIN32
  AcquireSRWLockExclusive(&g_lock);
#else
  pthread_mutex_lock(&g_lock);
#endif
}

static void unlock_stub(void) {
#ifdef _WIN32
  ReleaseSRWLockExclusive(&g_lock);
#else
  pthread_mutex_unlock(&g_lock);
#endif
}

static marmotta_register_fn load_register_fn(const char* path) {
#ifdef _WIN32
  int wlen = MultiByteToWideChar(CP_UTF8, 0, path, -1, NULL, 0);
  if (wlen <= 0) return NULL;
  wchar_t* wpath = (wchar_t*)malloc((size_t)wlen * sizeof(wchar_t));
  if (!wpath) return NULL;
  MultiByteToWideChar(CP_UTF8, 0, path, -1, wpath, wlen);
  HMODULE mod = LoadLibraryW(wpath);
  free(wpath);
  if (!mod) return NULL;
  return (marmotta_register_fn)GetProcAddress(mod, "napi_register_module_v1");
#else
  void* handle = dlopen(path, RTLD_LAZY | RTLD_LOCAL);
  if (!handle) return NULL;
  return (marmotta_register_fn)dlsym(handle, "napi_register_module_v1");
#endif
}

static char* run_extractor(
  napi_env env,
  napi_value fn,
  napi_value payload_arr,
  int dir_index,
  int force,
  int* out_dir_index,
  int* out_no_cache
) {
  napi_value argv[3];
  argv[0] = payload_arr;
  if (napi_create_int32(env, dir_index, &argv[1]) != napi_ok) return NULL;
  if (napi_get_boolean(env, force != 0, &argv[2]) != napi_ok) return NULL;
  napi_value global, result;
  if (napi_get_global(env, &global) != napi_ok) return NULL;
  if (napi_call_function(env, global, fn, 3, argv, &result) != napi_ok) return NULL;

  size_t len = 0;
  if (napi_get_value_string_utf8(env, result, NULL, 0, &len) != napi_ok || len == 0) return NULL;
  char* buf = (char*)malloc(len + 1);
  if (!buf) return NULL;
  if (napi_get_value_string_utf8(env, result, buf, len + 1, &len) != napi_ok) {
    free(buf);
    return NULL;
  }
  char* sep1 = (char*)memchr(buf, '\\0', len);
  if (sep1 && (size_t)(sep1 - buf + 1) < len) {
    *out_dir_index = atoi(sep1 + 1);
    size_t rem = len - (size_t)(sep1 - buf + 1);
    char* sep2 = (char*)memchr(sep1 + 1, '\\0', rem);
    if (sep2 && (size_t)(sep2 - buf + 1) < len) {
      *out_no_cache = atoi(sep2 + 1);
    }
  }
  return buf;
}

static napi_value make_payload_view(napi_env env) {
  size_t payload_len = (size_t)(marmotta_payload_end - marmotta_payload_start);
  napi_value arraybuf = NULL;
  // Prefer zero-copy external ArrayBuffer; fall back to copy on runtimes that forbid
  // external buffers (e.g. Electron / V8 sandbox).
  if (napi_create_external_arraybuffer(
        env, (void*)marmotta_payload_start, payload_len, NULL, NULL, &arraybuf) != napi_ok) {
    void* copy_data = NULL;
    if (napi_create_arraybuffer(env, payload_len, &copy_data, &arraybuf) != napi_ok) {
      return NULL;
    }
    memcpy(copy_data, marmotta_payload_start, payload_len);
  }
  napi_value payload_arr = NULL;
  if (napi_create_typedarray(env, napi_uint8_array, payload_len, arraybuf, 0, &payload_arr) != napi_ok) {
    return NULL;
  }
  return payload_arr;
}

NAPI_MODULE_INIT() {
  lock_stub();
  marmotta_register_fn cached_reg = g_register_fn;
  unlock_stub();
  if (cached_reg) {
    return cached_reg(env, exports);
  }

  static const char extractor_src[] = "${escapedJs}";
  napi_value script_str, fn;
  if (napi_create_string_utf8(env, extractor_src, sizeof(extractor_src) - 1, &script_str) != napi_ok) {
    napi_throw_error(env, NULL, "marmotta: failed to create extractor script");
    return NULL;
  }
  if (napi_run_script(env, script_str, &fn) != napi_ok) {
    return NULL;
  }

  napi_value payload_arr = make_payload_view(env);
  if (!payload_arr) {
    napi_throw_error(env, NULL, "marmotta: failed to create embedded payload view");
    return NULL;
  }

  int dir_index = 0;
  int force = 0;
  char* last_path = NULL;
  for (int attempt = 0; attempt < 8; attempt++) {
    int used_dir = dir_index;
    int no_cache = 0;
    char* cached_path = run_extractor(env, fn, payload_arr, dir_index, force, &used_dir, &no_cache);
    if (!cached_path) break;
    free(last_path);
    last_path = cached_path;
    marmotta_register_fn reg = load_register_fn(cached_path);
    if (reg) {
#ifndef _WIN32
      if (no_cache) unlink(cached_path);
#endif
      free(last_path);
      lock_stub();
      if (!g_register_fn) g_register_fn = reg;
      marmotta_register_fn final_reg = g_register_fn;
      unlock_stub();
      return final_reg(env, exports);
    }
    if (!force) {
      // First failure in this directory: self-heal by unlinking and re-extracting once.
      dir_index = used_dir;
      force = 1;
    } else {
      // Still failed (e.g. noexec mount): advance to the next candidate cache directory.
      dir_index = used_dir + 1;
      force = 0;
    }
  }

  char errbuf[512];
  if (last_path) {
    snprintf(errbuf, sizeof(errbuf), "marmotta: failed to load native addon (last cache path: %.380s)", last_path);
    free(last_path);
  } else {
    snprintf(errbuf, sizeof(errbuf), "marmotta: failed to decompress or load native addon from any cache directory");
  }
  napi_throw_error(env, NULL, errbuf);
  return NULL;
}
`;
}

export async function compressAddon(options: CompressAddonOptions): Promise<void> {
  const raw = await readFile(options.rawPath);
  const sha256 = createHash('sha256').update(raw).digest('hex');
  const envCodec = process.env.MARMOTTA_COMPRESS_CODEC;
  const requested = options.codec ?? (envCodec === 'brotli' || envCodec === 'zstd' ? envCodec : undefined);
  const hasZstd = typeof (zlib as { zstdCompressSync?: unknown }).zstdCompressSync === 'function';
  const codec: CompressionCodec = requested ?? (hasZstd ? 'zstd' : 'brotli');

  const compressed = codec === 'zstd' && hasZstd
    ? zlib.zstdCompressSync(raw, {
        params: {
          [zlib.constants.ZSTD_c_compressionLevel]: 19,
          [zlib.constants.ZSTD_c_checksumFlag]: 1,
        },
      })
    : zlib.brotliCompressSync(raw, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
        },
      });

  const payloadPath = join(options.temporaryDir, `${options.addonName}.payload`);
  const payloadAsm = join(options.temporaryDir, `${options.addonName}-payload.S`);
  const payloadObject = join(options.temporaryDir, `${options.addonName}-payload.o`);
  const stubSource = join(options.temporaryDir, `${options.addonName}-stub.c`);
  const stubObject = join(options.temporaryDir, `${options.addonName}-stub.o`);
  const macos = isMacosTarget(options.target);
  const windows = isWindowsTarget(options.target);

  await writeFile(payloadPath, compressed);
  await writeFile(payloadAsm, buildPayloadAsm(payloadPath, macos, windows));
  await writeFile(stubSource, buildStubC(buildExtractorJs(options.addonName, sha256, codec)));

  const asmArgs = ['cc', '-c', payloadAsm, '-o', payloadObject];
  if (options.target) asmArgs.push('-target', options.target);
  await runZig(options.zig, asmArgs, options.cwd);

  await runZig(
    options.zig,
    ['cc', '-c', stubSource, '-o', stubObject, `-I${options.includeDir}`, ...options.commonFlags],
    options.cwd,
  );

  const linkArgs = ['cc', '-shared'];
  if (macos) linkArgs.push('-undefined', 'dynamic_lookup');
  linkArgs.push(stubObject, payloadObject);
  if (windows && options.windowsHostObject) linkArgs.push(options.windowsHostObject);
  linkArgs.push('-o', options.outputPath);
  if (options.target) linkArgs.push('-target', options.target);
  if (!windows && !macos) linkArgs.push('-Xlinker', '--allow-shlib-undefined');

  await runZig(options.zig, linkArgs, options.cwd);
}
