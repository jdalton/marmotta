import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { build } from '../dist/build.js';

const require = createRequire(import.meta.url);

test('build --compress creates a self-extracting addon that loads and self-heals a truncated cache', async () => {
  const work = await mkdtemp(join(tmpdir(), 'marmotta-compress-test-'));
  const cacheDir = join(work, 'cache');
  const prevCache = process.env.MARMOTTA_NATIVE_CACHE;
  process.env.MARMOTTA_NATIVE_CACHE = cacheDir;

  try {
    await writeFile(
      join(work, 'package.json'),
      JSON.stringify({ name: 'hello', marmotta: { sources: ['hello.c'] } }),
    );
    await writeFile(
      join(work, 'hello.c'),
      `#include <node_api.h>
static napi_value greet(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value out;
  napi_create_string_utf8(env, "hello-compressed", NAPI_AUTO_LENGTH, &out);
  return out;
}
NAPI_MODULE_INIT() {
  napi_value fn;
  napi_create_function(env, "greet", NAPI_AUTO_LENGTH, greet, NULL, &fn);
  napi_set_named_property(env, exports, "greet", fn);
  return exports;
}
`,
    );

    await build({ directory: work, outputDir: join(work, 'build'), compress: true });
    const addonPath = join(work, 'build', 'hello.node');
    const addon = require(addonPath);
    assert.equal(addon.greet(), 'hello-compressed');

    // Verify package dir was not mutated and cache file exists in cacheDir.
    const subdirs = await readdir(cacheDir);
    assert.equal(subdirs.length, 1);
    const subdirPath = join(cacheDir, subdirs[0]);
    const cachedFiles = (await readdir(subdirPath)).filter((f) => f.endsWith('.node'));
    assert.equal(cachedFiles.length, 1);

    // Truncate the cached .node file and reload via a fresh require cache entry:
    // the stub must self-heal by unlinking and re-extracting.
    const cachedPath = join(subdirPath, cachedFiles[0]);
    await writeFile(cachedPath, Buffer.alloc(0));
    delete require.cache[require.resolve(addonPath)];
    const reloaded = require(addonPath);
    assert.equal(reloaded.greet(), 'hello-compressed');
  } finally {
    if (prevCache === undefined) delete process.env.MARMOTTA_NATIVE_CACHE;
    else process.env.MARMOTTA_NATIVE_CACHE = prevCache;
    await rm(work, { recursive: true, force: true });
  }
});
