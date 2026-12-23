// The parts of the bridge that differ between macOS and Windows.
import * as posix from './posix.mjs';
import * as windows from './windows.mjs';
export const isWindows=process.platform==='win32';
export const host=isWindows?windows:posix;
