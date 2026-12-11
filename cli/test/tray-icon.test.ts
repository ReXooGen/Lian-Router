import { describe, expect, test } from "bun:test";

const windows = describe.skipIf(process.platform !== "win32");
const win32Url = new URL("../tray/win32.ts", import.meta.url).href;
const iconUrl = new URL("../tray/icon.ts", import.meta.url).href;

// Isolate native DLL calls from other test files: Bun can crash when these
// bindings share the test runner's process with the launcher imports.
function runNative(code: string): void {
  const result = Bun.spawnSync([process.execPath, "-e", `
    import assert from "node:assert/strict";
    import { dlopen, ptr } from "bun:ffi";
    import { createDibSection, deleteBitmap, destroyTrayIcon } from ${JSON.stringify(win32Url)};
    import { drawTrayIcon } from ${JSON.stringify(iconUrl)};
    ${code}
  `], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
}

windows("native tray bitmaps", () => {
  for (const bitsPerPixel of [32, 1] as const) {
    test(`${bitsPerPixel}-bit pixels write through to the Windows bitmap`, () => {
      runNative(`
        const gdi = dlopen("gdi32.dll", {
          GetBitmapBits: { args: ["u64", "i32", "ptr"], returns: "i32" },
        });
        const dib = createDibSection(17, 3, ${bitsPerPixel});
        try {
          // Both formats have DWORD-aligned rows, including the 1-bit mask.
          const byteLength = ${bitsPerPixel === 32 ? 204 : 12};
          const pixels = Buffer.alloc(byteLength, 0x5a);
          pixels.copy(dib.pixels);
          const readback = Buffer.alloc(byteLength);
          assert.equal(gdi.symbols.GetBitmapBits(dib.bitmap, byteLength, ptr(readback)), byteLength);
          assert.deepEqual(readback, pixels);
        } finally {
          deleteBitmap(dib.bitmap);
          gdi.close();
        }
      `);
    });
  }

  test("the drawn tray icon contains the rendered alpha glyph", () => {
    runNative(`
      const user = dlopen("user32.dll", {
        GetIconInfo: { args: ["u64", "ptr"], returns: "i32" },
      });
      const gdi = dlopen("gdi32.dll", {
        GetBitmapBits: { args: ["u64", "i32", "ptr"], returns: "i32" },
      });
      const info = Buffer.alloc(32);
      let icon;
      try {
        icon = drawTrayIcon();
        assert.notEqual(icon, undefined);
        assert.equal(user.symbols.GetIconInfo(icon, ptr(info)), 1);
        assert.equal(info.readInt32LE(0), 1);
        const pixels = Buffer.alloc(32 * 32 * 4);
        const bytes = gdi.symbols.GetBitmapBits(info.readBigUint64LE(24), pixels.length, ptr(pixels));
        assert.ok(bytes > 0);
        const alpha = pixels.subarray(0, bytes).filter((_, index) => index % 4 === 3);
        assert.ok(alpha.some((value) => value > 0));
        assert.ok(alpha.some((value) => value === 0));
      } finally {
        deleteBitmap(info.readBigUint64LE(16));
        deleteBitmap(info.readBigUint64LE(24));
        destroyTrayIcon(icon);
        gdi.close();
        user.close();
      }
    `);
  });
});
